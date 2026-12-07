import { createHash } from "node:crypto";
import { log } from "../util/logger.js";
import { getCachedHits, setCachedHits } from "./cache.js";
import { isDeadImage, rememberDeadImage } from "./dead-urls.js";
import { ImageDownloadError } from "./download.js";
import type { DdgsImageProvider } from "./providers/ddgs.js";
import { normalizeSentImageUrl } from "./recent-sent.js";
import { listRelevantImages } from "./relevance.js";
import type { DownloadedImage, ImageSearchHit } from "./types.js";

const CURSOR_TTL_MS = 30 * 60_000;
const MAX_CURSORS = 256;
const MAX_VARIANTS = 6;
const MAX_POOL = MAX_VARIANTS * 2 * 16;
const EXTRA_HASH_CHECKS = 8;
const BLOCKED_RECHECK_MS = 2 * 60_000;
const FAILED_RECHECK_MS = 30_000;

export interface DdgsSearchBudget {
  deadline: number;
  callsLeft: number;
  providerMsLeft: number;
  downloadsLeft: number;
  failuresLeft: number;
}

export function createDdgsSearchBudget(deadline: number, duo: boolean, providerMs: number, maxDownloads: number): DdgsSearchBudget {
  return { deadline, callsLeft: duo ? 4 : 2, providerMsLeft: providerMs,
    downloadsLeft: maxDownloads + EXTRA_HASH_CHECKS, failuresLeft: maxDownloads };
}

interface Cursor {
  next: number;
  pagingUnsupported: boolean;
  expiresAt: number;
  firstPages: Map<number, Set<string>>;
  rejected: Map<string, { blocked: boolean; until: number }>;
}

interface DdgsDownload {
  downloaded: DownloadedImage;
  contentSha256: string;
}

type StopReason = "candidate_ready" | "deadline" | "provider_timeout" | "query_budget" |
  "cursor_exhausted" | "pool_limit" | "download_budget" | "provider_error" | "provider_empty";

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function pageSteps(queries: string[]) {
  const firstPages = queries.map((query, variantIndex) => ({ query, variantIndex, page: 1 }));
  const secondPages = firstPages.map((step) => ({ ...step, page: 2 }));
  // Try real depth on the original subject after the two highest-priority
  // variants. Keep alternate first-page queries available if paging fails.
  return [...firstPages.slice(0, 2), ...secondPages.slice(0, 1),
    ...firstPages.slice(2), ...secondPages.slice(1)];
}

export class DdgsReplenishment {
  private readonly cursors = new Map<string, Cursor>();

  private cursorFor(key: string): Cursor {
    const now = Date.now();
    const existing = this.cursors.get(key);
    const cursor: Cursor = existing && existing.expiresAt > now ? existing : {
      next: 0, pagingUnsupported: false, expiresAt: now + CURSOR_TTL_MS, firstPages: new Map(), rejected: new Map(),
    };
    this.cursors.delete(key);
    this.cursors.set(key, cursor);
    if (this.cursors.size > MAX_CURSORS) this.cursors.delete(this.cursors.keys().next().value!);
    return cursor;
  }

  async find(opts: {
    provider: DdgsImageProvider;
    cacheId: string;
    sessionId: string;
    requestId?: string;
    searchIndex: number;
    queries: string[];
    relevance: Parameters<typeof listRelevantImages>[1];
    recentIds: Set<string>;
    recentUrls: Set<string>;
    duo: boolean;
    budget: DdgsSearchBudget;
    download: (hit: ImageSearchHit, remainingMs: number) => Promise<DdgsDownload | undefined>;
  }): Promise<{
    result?: DdgsDownload & { hit: ImageSearchHit };
    reason: StopReason;
    blacklistSkips: number;
    metadataRelevant: number;
  }> {
    const budget = opts.budget;
    const scope = {
      subjectKey: fingerprint(opts.cacheId),
      sessionKey: fingerprint(opts.sessionId),
      requestId: opts.requestId,
      searchIndex: opts.searchIndex,
    };
    const cursor = this.cursorFor(`${scope.sessionKey}:${opts.cacheId}`);
    const rememberRejected = (id: string, blocked: boolean) => {
      cursor.rejected.delete(id);
      cursor.rejected.set(id, { blocked, until: Date.now() + (blocked ? BLOCKED_RECHECK_MS : FAILED_RECHECK_MS) });
      if (cursor.rejected.size > MAX_POOL) cursor.rejected.delete(cursor.rejected.keys().next().value!);
    };
    const variants = [...new Set(opts.queries)].slice(0, MAX_VARIANTS);
    const steps = pageSteps(variants);
    const pool = new Map((getCachedHits(opts.cacheId) ?? []).slice(0, MAX_POOL).map((hit) => [hit.id, hit]));
    const cold = pool.size === 0;
    const blocked = new Set<string>();
    const failed = new Set<string>();
    let selected: string | undefined;
    let providerCalls = 0;
    let providerRows = 0;
    const fetchedUrls = new Set<string>();
    let mappedCandidateAppearances = 0;
    let addedCandidates = 0;
    let providerErrors = 0;
    let emptyPages = 0;
    let providerTimedOut = false;
    let downloadAttempts = 0;

    const snapshot = () => {
      const relevant = listRelevantImages([...pool.values()], opts.relevance);
      const eligible = [];
      const now = Date.now();
      let recentHistoryExclusions = 0;
      let deadImageExclusions = 0;
      let recentBlockedExclusions = 0;
      let recentFailureExclusions = 0;
      for (const pick of relevant) {
        const { id, url } = pick.hit;
        if (opts.recentIds.has(id) || opts.recentUrls.has(normalizeSentImageUrl(url))) {
          recentHistoryExclusions++;
          continue;
        }
        if (id === selected || blocked.has(id) || failed.has(id)) continue;
        if (isDeadImage({ id, url })) {
          deadImageExclusions++;
          continue;
        }
        const rejected = cursor.rejected.get(id);
        if (rejected && rejected.until > now) {
          if (rejected.blocked) recentBlockedExclusions++;
          else recentFailureExclusions++;
          continue;
        }
        eligible.push(pick);
      }
      return { relevant, eligible, recentHistoryExclusions, deadImageExclusions,
        recentBlockedExclusions, recentFailureExclusions };
    };

    const finish = (reason: StopReason, result?: DdgsDownload & { hit: ImageSearchHit }) => {
      const state = snapshot();
      log.info("media:ddgs_replenishment", {
        ...scope, providerCalls, providerRows, uniqueCandidateUrls: fetchedUrls.size,
        mappedCandidateAppearances, addedCandidates,
        cachedCandidates: pool.size,
        metadataRelevant: state.relevant.length,
        metadataExcluded: pool.size - state.relevant.length,
        recentHistoryExclusions: state.recentHistoryExclusions,
        deadImageExclusions: state.deadImageExclusions,
        recentBlockedExclusions: state.recentBlockedExclusions,
        recentFailureExclusions: state.recentFailureExclusions,
        blacklistSkips: blocked.size,
        downloadAttempts,
        downloadFailures: failed.size,
        selected: selected ? 1 : 0,
        remainingEligible: state.eligible.length,
        stopReason: reason,
      });
      return { result, reason, blacklistSkips: blocked.size, metadataRelevant: state.relevant.length };
    };

    const nextStep = () => {
      while (cursor.next < steps.length && cursor.pagingUnsupported && steps[cursor.next]!.page > 1) {
        cursor.next++;
      }
      return steps[cursor.next];
    };

    const fetchNext = async () => {
      const step = nextStep();
      const timeout = Math.min(budget.deadline - Date.now(), budget.providerMsLeft);
      if (!step || pool.size >= MAX_POOL || budget.callsLeft <= 0 || timeout <= 0) return false;
      // Reserve progress before awaiting. Failure and empty pages are still attempts.
      cursor.next++;
      budget.callsLeft--;
      providerCalls++;
      const started = Date.now();
      const page = await opts.provider.searchPage(step.query, step.page, opts.duo ? 16 : 12, timeout);
      budget.providerMsLeft -= page.status === "timeout" ? timeout : Date.now() - started;
      providerRows += page.providerRows;
      for (const hit of page.hits) fetchedUrls.add(hit.id);
      mappedCandidateAppearances += page.hits.length;
      providerErrors += page.status === "provider_error" ? 1 : 0;
      emptyPages += page.status === "empty" ? 1 : 0;
      providerTimedOut ||= page.status === "timeout";
      if (page.status === "pagination_unsupported") cursor.pagingUnsupported = true;
      if (step.page === 1 && page.hits.length) cursor.firstPages.set(step.variantIndex, new Set(page.hits.map((hit) => hit.id)));
      const original = cursor.firstPages.get(step.variantIndex);
      const repeatedPage = step.page > 1 && page.hits.length > 0 &&
        page.hits.every((hit) => original?.has(hit.id));
      let added = 0;
      let alreadyCached = 0;
      for (const hit of page.hits) {
        if (pool.has(hit.id)) alreadyCached++;
        else if (pool.size < MAX_POOL) {
          pool.set(hit.id, hit);
          added++;
        }
      }
      if (added) {
        // Another conversation may have replenished this subject during the call.
        const shared = new Map((getCachedHits(opts.cacheId) ?? []).map((hit) => [hit.id, hit]));
        for (const hit of pool.values()) if (!shared.has(hit.id) && shared.size < MAX_POOL) shared.set(hit.id, hit);
        setCachedHits(opts.cacheId, [...shared.values()]);
      }
      addedCandidates += added;
      const state = snapshot();
      log.info("media:ddgs_retrieval", {
        ...scope, variantIndex: step.variantIndex, page: step.page,
        strategy: cursor.pagingUnsupported ? "variant_only" : "paged_variants",
        status: repeatedPage ? "repeated_page" : page.status,
        providerRows: page.providerRows, uniqueCandidateUrls: page.hits.length,
        unmappedOrDuplicateRows: page.providerRows - page.hits.length,
        alreadyCached, addedCandidates: added, poolLimitExclusions: page.hits.length - alreadyCached - added,
        metadataRelevant: state.relevant.length,
        recentHistoryExclusions: state.recentHistoryExclusions,
        deadImageExclusions: state.deadImageExclusions,
        recentBlockedExclusions: state.recentBlockedExclusions,
        recentFailureExclusions: state.recentFailureExclusions,
        remainingEligible: state.eligible.length,
      });
      return true;
    };

    // Seed a small reserve on a cold lookup. A warm pool is tried immediately.
    while (cold && budget.downloadsLeft > 0 && budget.failuresLeft > 0 &&
      snapshot().eligible.length < (opts.duo ? 3 : 2) && await fetchNext()) { /* bounded by the cursor */ }

    while (Date.now() < budget.deadline && budget.downloadsLeft > 0 && budget.failuresLeft > 0) {
      const best = snapshot().eligible[0];
      if (!best) {
        if (!await fetchNext()) break;
        continue;
      }
      budget.downloadsLeft--;
      downloadAttempts++;
      try {
        const outcome = await opts.download(best.hit, Math.max(1, budget.deadline - Date.now()));
        if (!outcome) {
          blocked.add(best.hit.id);
          // A short, exact-URL cooldown lets the next turn get past a pool of
          // blocked bytes. Newly downloaded bytes still go through SQLite.
          rememberRejected(best.hit.id, true);
          continue;
        }
        if (Date.now() >= budget.deadline) return finish("deadline");
        selected = best.hit.id;
        return finish("candidate_ready", { hit: best.hit, ...outcome });
      } catch (error) {
        failed.add(best.hit.id);
        rememberRejected(best.hit.id, false);
        budget.failuresLeft--;
        const stage = error instanceof ImageDownloadError ? error.stage : "unknown";
        const httpStatus = error instanceof ImageDownloadError ? error.httpStatus : undefined;
        log.warn("media:download_attempt", { ...scope, id: best.hit.id, stage, httpStatus });
        if (error instanceof ImageDownloadError && error.stage === "http" &&
          (error.httpStatus === 404 || error.httpStatus === 410)) {
          rememberDeadImage({ id: best.hit.id, url: best.hit.url });
        }
      }
    }
    if (Date.now() >= budget.deadline) return finish("deadline");
    if (budget.downloadsLeft <= 0 || budget.failuresLeft <= 0) return finish("download_budget");
    if (budget.providerMsLeft <= 0 || providerTimedOut) return finish("provider_timeout");
    if (pool.size >= MAX_POOL) return finish("pool_limit");
    if (!pool.size && providerCalls && providerErrors === providerCalls) return finish("provider_error");
    if (!pool.size && providerCalls && emptyPages === providerCalls) return finish("provider_empty");
    return finish(nextStep() ? "query_budget" : "cursor_exhausted");
  }
}
