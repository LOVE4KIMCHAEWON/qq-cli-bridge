import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../../util/logger.js";
import { formatInternalImageAttribution } from "../attribution.js";
import type { ImageSearchHit } from "../types.js";
import type { ImageSearchProvider } from "./types.js";

export interface DdgsRawResult {
  title?: string;
  image?: string;
  thumbnail?: string;
  url?: string;
  width?: string | number;
  height?: string | number;
  source?: string;
}

export interface DdgsScriptResponse {
  ok: boolean;
  results?: DdgsRawResult[];
  error?: string;
  rowCount?: number;
  paginationUnsupported?: boolean;
}

export interface DdgsPage {
  status: "ok" | "empty" | "provider_error" | "timeout" | "pagination_unsupported";
  providerRows: number;
  hits: ImageSearchHit[];
}

export interface DdgsProviderOpts {
  /** Python executable (default: python / PYTHON env). */
  pythonPath?: string;
  /** Override path to scripts/ddgs_images.py */
  scriptPath?: string;
  /** Injected for tests. */
  runScript?: (
    query: string,
    max: number,
    timeoutMs: number,
    page: number,
  ) => Promise<DdgsScriptResponse>;
}

function defaultScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/media/providers → ../../../scripts ; src/media/providers → ../../../scripts
  const candidates = [
    path.resolve(here, "../../../scripts/ddgs_images.py"),
    path.resolve(here, "../../../../scripts/ddgs_images.py"),
    path.resolve(process.cwd(), "scripts/ddgs_images.py"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

/** Parse DDGS helper stdout; tolerate BOM / leading warnings. */
export function parseDdgsScriptOutput(
  stdout: string,
  stderr: string,
): DdgsScriptResponse {
  const raw = `${stdout}\n${stderr}`.replace(/^\uFEFF/, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return {
      ok: false,
      error: stdout.trim() || stderr.trim() || "ddgs empty output",
    };
  }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as DdgsScriptResponse;
    if (typeof parsed?.ok !== "boolean") {
      return { ok: false, error: "ddgs invalid JSON shape" };
    }
    return parsed;
  } catch {
    return { ok: false, error: "ddgs invalid JSON" };
  }
}

function toInt(v: string | number | undefined): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function mapDdgsResult(
  raw: DdgsRawResult,
  _index: number,
): ImageSearchHit | undefined {
  const image = readText(raw?.image);
  if (!image || !/^https:\/\//i.test(image)) return undefined;
  const landing = readText(raw.url);
  let identityUrl: URL;
  try {
    identityUrl = new URL(image);
  } catch {
    return undefined;
  }
  // URL canonicalizes scheme/host/default port. Fragments are not sent over
  // HTTP; retain path case and ALL query parameters to avoid asset collisions.
  identityUrl.hash = "";
  const digest = createHash("sha256").update(identityUrl.href).digest("hex");
  const hit: ImageSearchHit = {
    id: `ddgs:${digest}`,
    provider: "ddgs",
    title: readText(raw.title)?.slice(0, 120),
    // Retain the original URL for legacy recent-sent / dead-image URL lookups.
    // Old truncated IDs cannot be safely aliased because they may collide.
    url: image,
    thumbnailUrl: readText(raw.thumbnail),
    width: toInt(raw.width),
    height: toInt(raw.height),
    foreignLandingUrl: landing && /^https?:\/\//i.test(landing) ? landing : undefined,
    source: readText(raw.source) || "ddgs",
    description: readText(raw.title)?.slice(0, 200),
    // No verified redistribution license — do not invent a QQ-visible credit.
    // Unverified note lives only in formatInternalImageAttribution.
  };
  hit.attribution = formatInternalImageAttribution(hit);
  return hit;
}

async function runDdgsScript(
  pythonPath: string,
  scriptPath: string,
  query: string,
  max: number,
  timeoutMs: number,
  page: number,
): Promise<DdgsScriptResponse> {
  return new Promise((resolve) => {
    const child = spawn(
      pythonPath,
      [scriptPath, "--query", query, "--max", String(max), "--page", String(page)],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // Force UTF-8 pipes on Windows so Hangul/kana/emoji titles never crash
        // the helper with UnicodeEncodeError(gbk) → Bridge provider_empty.
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "ddgs timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.stderr?.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(parseDdgsScriptOutput(stdout, stderr));
    });
  });
}

export class DdgsImageProvider implements ImageSearchProvider {
  readonly id = "ddgs";
  private readonly pythonPath: string;
  private readonly scriptPath: string;
  private readonly runScript: DdgsProviderOpts["runScript"];

  constructor(opts: DdgsProviderOpts = {}) {
    this.pythonPath =
      opts.pythonPath?.trim() ||
      process.env.QQBRIDGE_DDGS_PYTHON?.trim() ||
      process.env.PYTHON?.trim() ||
      "python";
    this.scriptPath = opts.scriptPath?.trim() || defaultScriptPath();
    this.runScript = opts.runScript;
  }

  /** One helper invocation. The replenishment cursor owns retries and budgets. */
  async searchPage(query: string, page: number, limit: number, timeoutMs: number): Promise<DdgsPage> {
    let response: DdgsScriptResponse;
    try {
      response = await this.invoke(query, limit, timeoutMs, page);
    } catch {
      return { status: "provider_error", providerRows: 0, hits: [] };
    }
    const rows = Array.isArray(response.results) ? response.results : [];
    const providerRows = typeof response.rowCount === "number" && Number.isFinite(response.rowCount)
      ? Math.max(rows.length, Math.floor(response.rowCount)) : rows.length;
    if (!response.ok) {
      const status = response.paginationUnsupported ? "pagination_unsupported"
        : response.error === "ddgs timeout" ? "timeout" : "provider_error";
      return { status, providerRows, hits: [] };
    }
    const hits = new Map<string, ImageSearchHit>();
    for (const [index, row] of rows.slice(0, limit).entries()) {
      const hit = row && mapDdgsResult(row, index);
      if (hit && !hits.has(hit.id)) hits.set(hit.id, hit);
    }
    return { status: hits.size ? "ok" : "empty", providerRows, hits: [...hits.values()] };
  }

  async search(opts: {
    queries: string[];
    pageSize?: number;
    page?: number;
    timeoutMs?: number;
    stopAfterHits?: number;
    maxQueries?: number;
  }): Promise<ImageSearchHit[]> {
    const limit = Math.min(40, Math.max(1, opts.pageSize ?? 12));
    const stopAfter = opts.stopAfterHits ?? limit;
    // Duo / multi-person follow-ups need more query diversity (cap 5).
    const maxQueries = Math.min(opts.maxQueries ?? 2, 5);
    const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 12_000);
    const out: ImageSearchHit[] = [];
    const seen = new Set<string>();

    for (const query of opts.queries.slice(0, maxQueries)) {
      const q = query.trim();
      if (!q) continue;
      // One retry on empty/error — transient DDGS empties + prior Windows
      // encoding crashes used to surface as a permanent provider_empty.
      let attempt = 1;
      let raw = await this.invoke(q, limit, timeoutMs, opts.page ?? 1);
      if (raw.paginationUnsupported) break;
      if (!raw.ok || !Array.isArray(raw.results) || raw.results.length === 0) {
        log.info("media:ddgs_search", {
          queryLen: q.length,
          ok: raw.ok,
          resultCount: Array.isArray(raw.results) ? raw.results.length : 0,
          error: raw.error ?? null,
          attempt,
          retrying: true,
        });
        await new Promise((r) => setTimeout(r, 350));
        attempt = 2;
        raw = await this.invoke(q, limit, timeoutMs, opts.page ?? 1);
      }
      const resultCount = Array.isArray(raw.results) ? raw.results.length : 0;
      log.info("media:ddgs_search", {
        queryLen: q.length,
        ok: raw.ok,
        resultCount,
        error: raw.error ?? null,
        attempt,
        mappedSoFar: out.length,
      });
      if (!raw.ok || !Array.isArray(raw.results)) continue;
      for (let i = 0; i < raw.results.length; i++) {
        const hit = mapDdgsResult(raw.results[i]!, i);
        if (!hit || seen.has(hit.url)) continue;
        seen.add(hit.url);
        out.push(hit);
        if (out.length >= stopAfter) return out;
      }
      // Continue alternate queries until stopAfter — do not abort after 4 hits
      // or duo pools starve on the first (often solo-heavy) query.
      if (out.length >= stopAfter) break;
    }
    return out;
  }

  private async invoke(
    query: string,
    max: number,
    timeoutMs: number,
    page: number,
  ): Promise<DdgsScriptResponse> {
    if (!this.runScript) return runDdgsScript(this.pythonPath, this.scriptPath, query, max, timeoutMs, page);
    const run = this.runScript;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(query, max, timeoutMs, page),
        new Promise<DdgsScriptResponse>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, error: "ddgs timeout" }), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
