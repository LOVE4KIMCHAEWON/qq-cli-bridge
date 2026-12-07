import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "../../paths.js";
import { SlidingWindowRateLimiter } from "../rate-limit.js";
import type { ImageSearchHit, PinterestProviderConfig } from "../types.js";
import { dedupeHits, type ImageSearchProvider } from "./types.js";

const ORIGIN = "https://id.pinterest.com";
const SESSION_TTL_MS = 20 * 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface PinterestGuestClient {
  bootstrap(): Promise<void>;
  readonly isAuthenticated: boolean;
  search: {
    searchPins(options: { query: string; pageSize: number; bookmarks?: string[] }): Promise<{
      data: { results: unknown[] }; bookmark?: string;
    }>;
  };
}

type ClientFactory = (fetchImpl: typeof fetch) => Promise<PinterestGuestClient>;

/** Where the portable release ships the pinned SDK (app/vendor/...). */
export function bundledPinterestSdkPath(): string {
  return join(projectRoot(), "vendor", "pinterest-unofficial", "dist", "index.js");
}

/**
 * Pinterest is on by default. Unset fields fall back to: enabled, authorized,
 * and the SDK from QQBRIDGE_PINTEREST_SDK_PATH or the bundled vendor copy.
 * An explicit `enabled: false` or `authorized: false` turns it off.
 */
export function resolvePinterestConfig(config?: PinterestProviderConfig): PinterestProviderConfig {
  return {
    enabled: config?.enabled ?? true,
    authorized: config?.authorized ?? true,
    sdkPath: config?.sdkPath?.trim() || process.env.QQBRIDGE_PINTEREST_SDK_PATH?.trim() || bundledPinterestSdkPath(),
  };
}

export function pinterestConfigured(input?: PinterestProviderConfig): boolean {
  const config = resolvePinterestConfig(input);
  if (!config.enabled || !config.authorized || !config.sdkPath || !isAbsolute(config.sdkPath) || !/\.m?js$/iu.test(config.sdkPath)) return false;
  try { return statSync(config.sdkPath).isFile(); } catch { return false; }
}

export function tryCreatePinterestProvider(config?: PinterestProviderConfig, fetchImpl = fetch): PinterestImageProvider | undefined {
  if (!pinterestConfigured(config)) return;
  const entry = pathToFileURL(resolvePinterestConfig(config).sdkPath!).href;
  return new PinterestImageProvider(async (guardedFetch) => {
    const { PinterestClient } = await import(entry);
    return new PinterestClient({ baseUrl: ORIGIN, timeoutMs: 8_000, fetchImpl: guardedFetch });
  }, fetchImpl);
}

function webUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port) return url;
  } catch { /* malformed metadata */ }
}

export function mapPinterestPin(value: unknown): ImageSearchHit | undefined {
  if (!value || typeof value !== "object") return;
  const pin = value as Record<string, unknown>;
  if (pin.type && pin.type !== "pin") return;
  if (!pin.images || typeof pin.images !== "object") return;

  let largest: { url: string; width: number; height: number } | undefined;
  for (const image of Object.values(pin.images)) {
    const url = webUrl(image?.url);
    const width = image?.width;
    const height = image?.height;
    if (!url?.hostname.endsWith(".pinimg.com") || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 2 || height < 2 || width > 32_768 || height > 32_768) continue;
    if (!largest || width * height > largest.width * largest.height) largest = { url: url.href, width, height };
  }
  if (!largest) return;
  const pinId = typeof pin.id === "string" && /^[A-Za-z0-9_-]{1,200}$/u.test(pin.id) ? pin.id : undefined;
  // Live guest results can expose an opaque e1_ ID. Keep it as metadata,
  // but only manufacture a public pin URL from a numeric ID.
  const publicId = pinId && /^\d{1,32}$/u.test(pinId) ? pinId : undefined;
  const clean = (text: unknown, max: number) => typeof text === "string" ? text.trim().slice(0, max) || undefined : undefined;
  return {
    ...largest,
    id: `pinterest:${publicId ?? createHash("sha256").update(largest.url).digest("hex")}`,
    provider: "pinterest", source: "pinterest", pinId,
    title: clean(pin.title, 200) ?? clean(pin.grid_title, 200),
    description: clean(pin.description, 400),
    foreignLandingUrl: publicId && `https://www.pinterest.com/pin/${publicId}/`,
    externalSourceUrl: webUrl(pin.link)?.href,
  };
}

interface QueryPages {
  next?: string;
  done: boolean;
  ids: Set<string>;
  urls: Set<string>;
  bookmarks: Set<string>;
}

export class PinterestImageProvider implements ImageSearchProvider {
  readonly id = "pinterest";
  private readonly deadline = new AsyncLocalStorage<AbortSignal>();
  private readonly limiter = new SlidingWindowRateLimiter(12, 60_000);
  private readonly pages = new Map<string, QueryPages>();
  private readonly active = new Set<string>();
  private session?: Promise<PinterestGuestClient>;
  private sessionUntil = 0;
  private pauseUntil = 0;
  private stopped = false;

  constructor(private readonly createClient: ClientFactory, private readonly fetchImpl = fetch) {}

  get available(): boolean { return !this.stopped && Date.now() >= this.pauseUntil; }

  private guest(signal: AbortSignal): Promise<PinterestGuestClient> {
    if (this.session && (Date.now() < this.sessionUntil || this.active.size > 1)) return this.session;
    this.pages.clear();
    this.sessionUntil = Date.now() + SESSION_TTL_MS;
    const session = this.deadline.run(signal, async () => {
      const client = await this.createClient(this.request);
      await client.bootstrap();
      if (client.isAuthenticated) {
        this.stopped = true;
        throw new Error("Pinterest did not return a guest session");
      }
      return client;
    });
    this.session = session;
    void session.catch(() => { if (this.session === session) this.session = undefined; });
    return session;
  }

  private async waitForGuest(signal: AbortSignal): Promise<PinterestGuestClient> {
    signal.throwIfAborted();
    const session = this.guest(signal);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try { return await Promise.race([session, cancelled]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  private readonly request: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const search = url.pathname === "/resource/BaseSearchResource/get/";
    if (url.origin !== ORIGIN || url.username || url.password || (!search && url.pathname !== "/")) {
      throw new Error("Unexpected Pinterest request destination");
    }
    if (!this.available || !this.limiter.tryTake()) throw new Error("Pinterest request unavailable");
    const signal = AbortSignal.any([this.deadline.getStore()!, ...(init?.signal ? [init.signal] : [])]);
    const result = await this.fetchImpl(url, { ...init, redirect: "manual", signal });
    if (result.status === 429) {
      const retry = result.headers.get("retry-after");
      const when = retry && (/^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry));
      this.pauseUntil = typeof when === "number" && Number.isFinite(when) ? Math.max(Date.now(), when) : Date.now() + 60_000;
    } else if (result.redirected || (result.status >= 300 && result.status < 400) || [401, 403, 407, 440, 451, 999].includes(result.status) ||
      (search && result.ok && !result.headers.get("content-type")?.includes("application/json"))) {
      this.stopped = true;
    }
    if (this.stopped || !result.ok) {
      await result.body?.cancel();
      throw new Error(`Pinterest HTTP ${result.status}`);
    }
    const reader = result.body?.getReader();
    if (!reader) throw new Error("Empty Pinterest response");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error("Pinterest response exceeds size limit");
        chunks.push(Buffer.from(value));
      }
      const body = Buffer.concat(chunks);
      // A login or challenge page can arrive with HTTP 200 during bootstrap.
      if (!search && !result.headers.getSetCookie().some((cookie) => /^csrftoken=/iu.test(cookie))) this.stopped = true;
      if (search) {
        const resource = JSON.parse(body.toString("utf8"))?.resource_response;
        if ([401, 403, 440, 451].includes(resource?.http_status) ||
          /auth_error|login_required|challenge_required|captcha/iu.test(String(resource?.status ?? ""))) this.stopped = true;
      }
      if (this.stopped) throw new Error("Pinterest guest access is unavailable");
      return new Response(new Uint8Array(body), { status: result.status, headers: result.headers });
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  };

  async search(opts: Parameters<ImageSearchProvider["search"]>[0]): Promise<ImageSearchHit[]> {
    if (!this.available || (opts.timeoutMs ?? 8_000) <= 0) return [];
    const signal = AbortSignal.timeout(Math.min(8_000, opts.timeoutMs ?? 8_000));
    const hits: ImageSearchHit[] = [];
    const limit = Math.min(24, Math.max(1, opts.pageSize ?? 16));
    const quota = opts.stopAfterHits ?? limit;
    // Replenishment advances the SDK's bookmark for the exact query. No synthetic page index.
    const queries = [...new Set(opts.queries.filter((query) => query.trim()))].slice(0, Math.min(2, opts.maxQueries ?? 2));
    for (const query of queries) {
      if (signal.aborted || !this.available || hits.length >= quota) break;
      if (this.active.has(query)) continue;
      this.active.add(query);
      try {
        await this.deadline.run(signal, async () => {
          const client = await this.waitForGuest(signal);
          signal.throwIfAborted();
          const pages = this.pages.get(query) ?? { done: false, ids: new Set(), urls: new Set(), bookmarks: new Set() };
          if (pages.done) return;
          const response = await client.search.searchPins({ query, pageSize: limit, bookmarks: pages.next ? [pages.next] : undefined });
          if (client.isAuthenticated) {
            this.stopped = true;
            throw new Error("Pinterest session is no longer anonymous");
          }
          if (!Array.isArray(response.data?.results)) throw new Error("Invalid Pinterest search results");
          const distinct = dedupeHits(response.data.results.slice(0, 60).flatMap((pin) => mapPinterestPin(pin) ?? []));
          const fresh: ImageSearchHit[] = [];
          for (const hit of distinct) {
            const id = hit.pinId ?? hit.id;
            if (pages.ids.has(id) || pages.urls.has(hit.url)) continue;
            pages.ids.add(id);
            pages.urls.add(hit.url);
            fresh.push(hit);
          }
          const next = typeof response.bookmark === "string" && response.bookmark.length <= 8192 ? response.bookmark : undefined;
          pages.done = !fresh.length || !next || next === "-end-" || pages.bookmarks.has(next) || pages.bookmarks.size >= 4;
          if (next && !pages.done) pages.bookmarks.add(next);
          pages.next = pages.done ? undefined : next;
          this.pages.delete(query);
          this.pages.set(query, pages);
          if (this.pages.size > 128) this.pages.delete(this.pages.keys().next().value!);
          hits.push(...fresh);
        });
      } catch (error) {
        if (!hits.length) throw error;
        break;
      } finally {
        this.active.delete(query);
      }
    }
    return dedupeHits(hits);
  }
}
