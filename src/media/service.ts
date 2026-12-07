import { log } from "../util/logger.js";
import {
  formatDuitangLinkCaption,
  formatInternalImageAttribution,
} from "./attribution.js";
import { cacheKey, getCachedHits, setCachedHits } from "./cache.js";
import {
  assertNotLocalPath,
  downloadImageSafely,
  ImageDownloadError,
  isRetryableImageDownloadError,
} from "./download.js";
import { isDeadImage, rememberDeadImage } from "./dead-urls.js";
import { createDdgsSearchBudget, DdgsReplenishment, type DdgsSearchBudget } from "./ddgs-replenishment.js";
import { normalizeImageSearchQuery } from "./entities.js";
import { canDiscloseUnverifiedRecency } from "./image-qualifiers.js";
import { hashImageBytes, isImageBlacklisted } from "./image-blacklist.js";
import { DdgsImageProvider } from "./providers/ddgs.js";
import {
  buildDuitangQueries,
  buildImageProviderRegistry,
  enabledProviderIds,
  orderProvidersForSearch,
  searchAcrossProviders,
  type ImageSearchProvider,
} from "./providers/index.js";
import { SlidingWindowRateLimiter } from "./rate-limit.js";
import {
  normalizeSentImageUrl,
  recentlySentIds,
  recentlySentUrls,
  rememberSentImage,
} from "./recent-sent.js";
import { assessImageRelevance, listRelevantImages } from "./relevance.js";
import {
  DEFAULT_IMAGE_MEDIA_CONFIG,
  type DownloadedImage,
  type DuitangDeliveryMode,
  type ImageMediaConfig,
  type ImageProviderId,
  type ImageSearchHit,
} from "./types.js";
export interface ImageFindImageResult {
  ok: true;
  delivery: "image";
  hit: ImageSearchHit;
  downloaded: DownloadedImage;
  contentSha256: string;
  captureTimeUnverified?: boolean;
  /** Internal credit for Bridge actions / logs. */
  attribution: string;
}

export interface ImageFindLinkResult {
  ok: true;
  delivery: "link";
  hit: ImageSearchHit;
  caption: string;
  captureTimeUnverified?: boolean;
  attribution: string;
}

/** @deprecated Prefer ImageFindImageResult | ImageFindLinkResult */
export type ImageFindResult = ImageFindImageResult | ImageFindLinkResult;

export interface ImageFindFailure {
  ok: false;
  error: string;
}

export type ImageFindOutcome = ImageFindResult | ImageFindFailure;

/** Shared by searches and replacement attempts for one inbound QQ request. */
export interface ImageSearchContext {
  sessionKey?: string;
  requestId?: string;
  ddgsBudget?: DdgsSearchBudget;
  searchIndex?: number;
  deadline?: number;
  pinterestDeadline?: number;
  pinterestSearches?: number;
  pinterestAttempts?: number;
  pinterestTriedUrls?: Set<string>;
  switchedToDdgs?: boolean;
}

interface ImageFindOptions {
  preferDifferent?: boolean;
  provider?: ImageProviderId;
  /** Only a non-strict Pinterest selection may fall back to DDGS. */
  fallbackToDdgs?: boolean;
  context?: ImageSearchContext;
}

function prefersChineseFandom(normalized: {
  subject: string;
  entity?: { kind: string; aliases: string[] };
}): boolean {
  if (normalized.entity?.kind === "person") return true;
  if (/[\u4e00-\u9fff]/.test(normalized.subject)) return true;
  return false;
}

export class ImageMediaService {
  private readonly cfg: Required<
    Pick<
      ImageMediaConfig,
      | "enabled"
      | "provider"
      | "maxDownloadBytes"
      | "searchTimeoutMs"
      | "downloadTimeoutMs"
      | "maxDownloadAttempts"
      | "totalTimeoutMs"
      | "minWidth"
      | "minHeight"
      | "rateLimitPerMinute"
      | "maxImagesPerRequest"
    >
  > &
    Pick<
      ImageMediaConfig,
      | "openverseClientId"
      | "openverseClientSecret"
      | "pexelsApiKey"
      | "duitang"
      | "ddgs"
      | "searxng"
      | "pinterest"
      | "providerPriority"
      | "autoFallback"
    >;
  private readonly limiter: SlidingWindowRateLimiter;
  private readonly fetchImpl: typeof fetch;
  private readonly resolveHost?: (hostname: string) => Promise<void>;
  /** All backends available for explicit `--provider=` pins. */
  private readonly availableProviders: ImageSearchProvider[];
  /** Ordinary-search order (default: DDGS only). */
  private readonly providers: ImageSearchProvider[];
  private readonly ddgsReplenishment = new DdgsReplenishment();
  private forceProvider?: ImageProviderId;

  constructor(
    config: ImageMediaConfig = {},
    opts: {
      fetchImpl?: typeof fetch;
      /** Injected for tests — skip DNS when set. */
      resolveHost?: (hostname: string) => Promise<void>;
      providers?: ImageSearchProvider[];
    } = {},
  ) {
    this.cfg = { ...DEFAULT_IMAGE_MEDIA_CONFIG, ...config };
    this.limiter = new SlidingWindowRateLimiter(
      this.cfg.rateLimitPerMinute,
      60_000,
    );
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.resolveHost = opts.resolveHost;
    // Custom fetchImpl in unit tests → skip DDGS subprocess (Openverse mock path).
    const ddgsEnabled =
      this.cfg.ddgs?.enabled !== false && opts.fetchImpl === undefined;
    const buildOpts = {
      openverseClientId: this.cfg.openverseClientId,
      openverseClientSecret: this.cfg.openverseClientSecret,
      pexelsApiKey: this.cfg.pexelsApiKey,
      duitangEnabled: !!this.cfg.duitang?.enabled,
      ddgsEnabled,
      ddgsPythonPath: this.cfg.ddgs?.pythonPath,
      pinterest: this.cfg.pinterest,
      searxngBaseUrl:
        this.cfg.searxng?.enabled === false
          ? undefined
          : this.cfg.searxng?.baseUrl || process.env.SEARXNG_BASE_URL,
      priority: this.cfg.providerPriority,
      autoFallback: this.cfg.autoFallback === true,
      forceProvider: undefined as ImageProviderId | undefined,
    };
    if (opts.providers) {
      // Tests may inject fakes; still honor providerPriority for ordinary search.
      this.availableProviders = opts.providers;
      const byId = new Map(opts.providers.map((p) => [p.id, p]));
      this.providers = orderProvidersForSearch(byId, buildOpts);
    } else {
      const registry = buildImageProviderRegistry(buildOpts, this.fetchImpl);
      this.availableProviders = [...registry.values()];
      this.providers = orderProvidersForSearch(registry, buildOpts);
    }
  }

  /** Per-request provider pin (e.g. /image --provider=ddgs). */
  withForcedProvider(id: ImageProviderId | undefined): this {
    this.forceProvider = id;
    return this;
  }

  get enabled(): boolean {
    return this.cfg.enabled !== false;
  }

  hasProvider(id: string): boolean {
    return this.availableProviders.some((provider) => provider.id === id && provider.available !== false);
  }

  get pinterestRoutingEnabled(): boolean {
    return this.availableProviders.some((provider) => provider.id === "pinterest");
  }

  get legacyDefaultProvider(): ImageProviderId | undefined {
    return this.providers.find((provider) => provider.available !== false)?.id as ImageProviderId | undefined;
  }

  private duitangDeliveryMode(): DuitangDeliveryMode {
    return this.cfg.duitang?.deliveryMode === "image" ? "image" : "link";
  }

  async findAndDownloadMany(
    query: string,
    conversationId: string,
    opts: ImageFindOptions & { count?: number } = {},
  ): Promise<ImageFindOutcome[]> {
    const n = Math.min(
      Math.max(1, opts.count ?? 1),
      this.cfg.maxImagesPerRequest,
    );
    const out: ImageFindOutcome[] = [];
    const context = opts.context ?? {};
    for (let i = 0; i < n; i++) {
      const one = await this.findAndDownload(query, conversationId, {
        preferDifferent: opts.preferDifferent || i > 0,
        provider: opts.provider,
        fallbackToDdgs: opts.fallbackToDdgs,
        context,
      });
      out.push(one);
      if (!one.ok) break;
    }
    return out;
  }

  async findAndDownload(
    query: string,
    conversationId: string,
    opts: ImageFindOptions = {},
  ): Promise<ImageFindOutcome> {
    if (!this.enabled) {
      return { ok: false, error: "图片搜索未启用。" };
    }
    const normalized = normalizeImageSearchQuery(query);
    if (!normalized.subject || normalized.searchQueries.length === 0) {
      return { ok: false, error: "请告诉我要找什么图。" };
    }
    if (!this.limiter.tryTake()) {
      return { ok: false, error: "搜图太频繁了，稍后再试。" };
    }

    const context = opts.context ?? {};
    const started = Date.now();
    const deadline = context.deadline = Math.min(context.deadline ?? Infinity, started + this.cfg.totalTimeoutMs);
    const pin = opts.provider || this.forceProvider;
    const primary = pin ?? (this.hasProvider("pinterest") ? "pinterest" : undefined);
    const mayFallback = primary === "pinterest" && (!pin || opts.fallbackToDdgs === true) && this.hasProvider("ddgs");
    if (mayFallback && (context.switchedToDdgs || !this.hasProvider("pinterest"))) {
      context.switchedToDdgs = true;
      return this.findWithProvider(normalized, conversationId, opts, "ddgs", context, deadline);
    }
    if (pin && !this.hasProvider(pin)) return { ok: false, error: `图源 ${pin} 当前不可用。` };
    const primaryDeadline = mayFallback
      ? (context.pinterestDeadline ??= started + Math.min(this.cfg.searchTimeoutMs, Math.floor((deadline - started) / 2)))
      : deadline;
    const outcome = await this.findWithProvider(normalized, conversationId, opts, primary, context, primaryDeadline);
    if (outcome.ok || !mayFallback || Date.now() >= deadline) return outcome;
    context.switchedToDdgs = true;
    log.info("media:provider_fallback", { from: "pinterest", to: "ddgs", requestId: context.requestId, budgetLeftMs: deadline - Date.now() });
    return this.findWithProvider(normalized, conversationId, opts, "ddgs", context, deadline);
  }

  private async findWithProvider(
    normalized: ReturnType<typeof normalizeImageSearchQuery>,
    conversationId: string,
    opts: ImageFindOptions,
    pin: ImageProviderId | undefined,
    context: ImageSearchContext,
    deadline: number,
  ): Promise<ImageFindOutcome> {
    const captureTimeUnverified = canDiscloseUnverifiedRecency(normalized.qualifiers) || undefined;
    const started = Date.now();
    const remaining = () => Math.max(0, deadline - Date.now());
    const timedOut = () => Date.now() >= deadline;

    const exclude = recentlySentIds(conversationId);
    const excludeUrls = recentlySentUrls(conversationId);
    for (const url of context.pinterestTriedUrls ?? []) excludeUrls.add(url);
    // Only deepen the pool when the user asked for a different image — not merely
    // because this conversation previously sent unrelated subjects.
    const wantDifferent = !!opts.preferDifferent;
    const linkOnlyDuitang =
      !!this.cfg.duitang?.enabled && this.duitangDeliveryMode() === "link";
    const pinterest = pin === "pinterest";
    const canTryPinterestDownload = () => !pinterest || (context.pinterestAttempts ?? 0) < this.cfg.maxDownloadAttempts;
    const download = (hit: ImageSearchHit, timeoutMs: number) => {
      if (pinterest) {
        context.pinterestAttempts = (context.pinterestAttempts ?? 0) + 1;
        (context.pinterestTriedUrls ??= new Set()).add(normalizeSentImageUrl(hit.url));
      }
      return this.downloadCandidate(hit, timeoutMs);
    };
    const retrieve = (page: number, queryOffset?: number): Promise<ImageSearchHit[]> => {
      if (pinterest) {
        if ((context.pinterestSearches ?? 0) >= 3 || timedOut()) return Promise.resolve([]);
        context.pinterestSearches = (context.pinterestSearches ?? 0) + 1;
      }
      return this.searchHits(normalized, { page, queryOffset, provider: pin, timeoutMs: Math.min(this.cfg.searchTimeoutMs, remaining()) });
    };

    try {
      const requiredKey =
        normalized.requiredEntities?.map((e) => e.id).join("+") ||
        normalized.entity?.id ||
        "raw";
      const cacheId = cacheKey(
        pin || this.cfg.provider,
        `${requiredKey}:${normalized.photoType ?? "u"}:${normalized.searchQueries.join("|")}:dt${this.cfg.duitang?.enabled ? 1 : 0}:dd${this.cfg.ddgs?.enabled !== false ? 1 : 0}`,
      );
      const ddgs = pin === "ddgs" ? this.availableProviders.find((p) => p.id === "ddgs") :
        !pin && this.providers.length === 1 ? this.providers[0] : undefined;
      if (ddgs instanceof DdgsImageProvider) {
        const duo = normalized.photoType === "duo";
        context.ddgsBudget ??= createDdgsSearchBudget(
          deadline, duo, this.cfg.searchTimeoutMs, this.cfg.maxDownloadAttempts,
        );
        if (context.searchIndex === undefined && context.pinterestAttempts) {
          // Pinterest can consume ordinary attempts. Reserve the DDGS replenisher's
          // existing extra hash-check allowance for the fallback stage.
          context.ddgsBudget.downloadsLeft -= context.pinterestAttempts;
        }
        const searchIndex = context.searchIndex = (context.searchIndex ?? 0) + 1;
        const found = await this.ddgsReplenishment.find({
          provider: ddgs,
          cacheId,
          sessionId: context.sessionKey ?? conversationId,
          requestId: context.requestId,
          searchIndex,
          queries: normalized.searchQueries,
          relevance: { ...normalized, minWidth: this.cfg.minWidth, minHeight: this.cfg.minHeight },
          recentIds: exclude,
          recentUrls: excludeUrls,
          duo,
          budget: context.ddgsBudget,
          download: (hit, remainingMs) => this.downloadCandidate(hit, remainingMs),
        });
        if (found.result) {
          const { hit } = found.result;
          // Reserve the selected hit for this request's subsequent batch slots.
          rememberSentImage(conversationId, hit.id, hit.url);
          return {
            ...found.result, ok: true, delivery: "image", captureTimeUnverified,
            attribution: formatInternalImageAttribution(hit),
          };
        }
        if (found.blacklistSkips || found.metadataRelevant) return { ok: false, error: "这次没找到其他合适的图片。" };
        if (found.reason === "deadline" || found.reason === "provider_timeout") {
          return { ok: false, error: "搜图超时了，稍后再试。" };
        }
        const { setting, time } = normalized.qualifiers ?? {};
        if (setting && captureTimeUnverified) return {
          ok: false, error: `这次没找到来源信息足以支持「${setting}」的合适照片。`,
        };
        if (setting || time) return {
          ok: false,
          error: `暂时没找到来源信息足以支持「${[setting, time].filter(Boolean).join("、")}」的照片。${time ? "也无法核实拍摄时间。" : ""}`,
        };
        return { ok: false, error: "这次没找到其他合适的图片。" };
      }
      if (timedOut()) return { ok: false, error: "搜图超时了，稍后再试。" };
      let hits = getCachedHits(cacheId);
      const searchStarted = Date.now();
      if (!hits) {
        hits = await retrieve(1);
        if (timedOut()) {
          return {
            ok: false,
            error: "搜图超时了，稍后再试。",
          };
        }
        setCachedHits(cacheId, hits);
      }

      const pickBase = {
        ...normalized,
        minWidth: this.cfg.minWidth,
        minHeight: this.cfg.minHeight,
        excludeUrls,
        normalizeUrl: normalizeSentImageUrl,
      };

      const mergeHits = (extra: ImageSearchHit[]) => {
        const seenId = new Set(hits.map((h) => h.id));
        const seenUrl = new Set(
          hits.map((h) => normalizeSentImageUrl(h.url)).filter(Boolean),
        );
        for (const h of extra) {
          if (seenId.has(h.id)) continue;
          const uk = normalizeSentImageUrl(h.url);
          if (uk && seenUrl.has(uk)) continue;
          seenId.add(h.id);
          if (uk) seenUrl.add(uk);
          hits.push(h);
        }
      };

      // Deepen / refresh on “换一张” when the remaining valid pool is thin.
      if (wantDifferent && !timedOut()) {
        const usableNow = listRelevantImages(hits, {
          ...pickBase,
          excludeIds: exclude,
        }).filter((p) => {
          if (p.hit.provider === "duitang" && linkOnlyDuitang) return true;
          return !isDeadImage({ id: p.hit.id, url: p.hit.url });
        });
        if (usableNow.length < 3) {
          const more = await retrieve(2, Math.min(
              1 + (exclude.size % Math.max(1, normalized.searchQueries.length - 1)),
              Math.max(0, normalized.searchQueries.length - 1),
            ));
          mergeHits(more);
          if (hits.length) setCachedHits(cacheId, hits);
        }
      }

      const searchMs = Date.now() - searchStarted;
      const sourceCounts: Record<string, number> = {};
      for (const h of hits) {
        const s = (h.source || h.provider || "?").toLowerCase();
        sourceCounts[s] = (sourceCounts[s] ?? 0) + 1;
      }
      const selectedProviders = (
        pin
          ? [pin]
          : enabledProviderIds({
              pinterest: this.cfg.pinterest,
              pexelsApiKey: this.cfg.pexelsApiKey,
              duitang: this.cfg.duitang,
              ddgs: this.cfg.ddgs,
              searxng: this.cfg.searxng,
              providerPriority: this.cfg.providerPriority,
              autoFallback: this.cfg.autoFallback,
            })
      );
      log.info("media:search_results", {
        entityId: normalized.entity?.id ?? null,
        originalQuery: normalized.subject.slice(0, 40),
        hitCount: hits.length,
        queryCount: normalized.searchQueries.length,
        selectedProviders,
        autoFallback: this.cfg.autoFallback === true,
        sources: sourceCounts,
        preferDifferent: wantDifferent,
        excludedSent: exclude.size,
        searchMs,
        budgetLeftMs: remaining(),
        duitangDelivery: this.cfg.duitang?.enabled
          ? this.duitangDeliveryMode()
          : null,
      });

      const pickOpts = pickBase;

      const allRelevant = listRelevantImages(hits, pickOpts);
      let ranked = listRelevantImages(hits, {
        ...pickOpts,
        excludeIds: exclude,
      }).filter((p) => {
        if (p.hit.provider === "duitang" && linkOnlyDuitang) return true;
        return !isDeadImage({ id: p.hit.id, url: p.hit.url });
      });

      const canRefreshQueries =
        pinterest || normalized.searchQueries.length > 1 ||
        (normalized.requiredEntities?.length ?? 0) >= 2 ||
        (normalized.requiredNameParts?.length ?? 0) >= 2 ||
        normalized.photoType === "duo";

      const refreshAndRerank = async (queryOffset: number) => {
        if (timedOut() || !canRefreshQueries) return;
        const refreshed = await retrieve(1, queryOffset);
        mergeHits(refreshed);
        if (hits.length) setCachedHits(cacheId, hits);
        ranked = listRelevantImages(hits, {
          ...pickOpts,
          excludeIds: exclude,
        }).filter((p) => {
          if (p.hit.provider === "duitang" && linkOnlyDuitang) return true;
          return !isDeadImage({ id: p.hit.id, url: p.hit.url });
        });
        log.info("media:candidate_refresh", {
          requiredEntities:
            normalized.requiredEntities?.map((e) => e.id) ?? null,
          queryOffset,
          rawHits: hits.length,
          rankedAfterExclude: ranked.length,
          excludedSent: exclude.size,
        });
      };

      // One bounded refresh when follow-up still has nothing valid left.
      if (!ranked.length && (wantDifferent || pinterest)) {
        await refreshAndRerank(
          Math.min(1, Math.max(0, normalized.searchQueries.length - 1)),
        );
      }

      if (!pinterest && !ranked.length && exclude.size && !wantDifferent) {
        ranked = listRelevantImages(hits, pickOpts).filter((p) => {
          if (p.hit.provider === "duitang" && linkOnlyDuitang) return true;
          return !isDeadImage({ id: p.hit.id, url: p.hit.url });
        });
      }

      log.info("media:candidate_pipeline", {
        entityId: normalized.entity?.id ?? null,
        requiredEntities:
          normalized.requiredEntities?.map((e) => e.id) ?? null,
        photoType: normalized.photoType ?? null,
        rawHits: hits.length,
        relevant: allRelevant.length,
        rankedAfterExclude: ranked.length,
        excludedSent: exclude.size,
        preferDifferent: wantDifferent,
      });

      if (!ranked.length) {
        if (allRelevant.length > 0) {
          log.info("media:no_other_usable", {
            entityId: normalized.entity?.id ?? null,
            requiredEntities:
              normalized.requiredEntities?.map((e) => e.id) ?? null,
            relevant: allRelevant.length,
            excludedSent: exclude.size,
          });
          return {
            ok: false,
            error: wantDifferent || exclude.size > 0
              ? `暂时没有其他「${normalized.displayName}」相关结果了（可用链接有限）。`
              : `相关图的下载链接都失效了，这次发不出来。`,
          };
        }
        const rejectSamples = hits.slice(0, 8).map((h) => {
          const a = assessImageRelevance(h, normalized);
          return {
            provider: h.provider,
            strong: a.strong,
            topical: a.topical,
            reasons: a.reasons.slice(0, 6),
          };
        });
        log.info("media:relevance_reject", {
          entityId: normalized.entity?.id ?? null,
          requiredEntities:
            normalized.requiredEntities?.map((e) => e.id) ?? null,
          originalQuery: normalized.subject.slice(0, 40),
          expandedQuery: normalized.searchQueries[0]?.slice(0, 80) ?? null,
          requireStrong: normalized.requireStrongEvidence,
          candidateCount: hits.length,
          validationResult: "all_rejected",
          rejectionReason:
            normalized.qualifiers
              ? "insufficient_qualified_evidence"
              : (normalized.requiredEntities?.length ?? 0) >= 2
              ? "incomplete_duo_evidence"
              : normalized.requireStrongEvidence
                ? "no_strong_identity_evidence"
                : "no_topical_match",
          deliveryResult: "not_sent",
          rejectSamples,
        });
        if (normalized.qualifiers) {
          const { setting, time } = normalized.qualifiers;
          const requested = [setting, time].filter(Boolean).join("、");
          return {
            ok: false,
            error: `暂时没找到来源信息足以支持「${requested}」的照片。${time ? "也无法核实拍摄时间。" : ""}`,
          };
        }
        const tried = (
          pin
            ? [pin]
            : this.providers.map((p) => p.id)
        ).join("/");
        const duoHint =
          (normalized.requiredEntities?.length ?? 0) >= 2
            ? "（双人图需要标题/标签同时出现两人名字，单人照不会发；不做脸部识别。）"
            : "";
        return {
          ok: false,
          error: normalized.requireStrongEvidence
            ? `用 ${tried} 搜了，但没找到能确认是「${normalized.displayName}」的图${duoHint}这次不换成别的图源，也不随手发无关图。`
            : `用 ${tried} 搜了，没找到和「${normalized.displayName}」对得上的图，这次不发了（不会改用其他图源）。`,
        };
      }

      const maxAttempts = this.cfg.maxDownloadAttempts;
      const triedIds = new Set<string>();
      let lastError: unknown;
      let hardFails = 0;
      let blocked = 0;
      const downloadStarted = Date.now();

      for (let i = 0; i < ranked.length && i - blocked < maxAttempts && canTryPinterestDownload(); i++) {
        if (timedOut()) {
          log.warn("media:download_exhausted", {
            entityId: normalized.entity?.id ?? null,
            relevant: ranked.length,
            attempted: i,
            reason: "total_timeout",
            searchMs,
            downloadMs: Date.now() - downloadStarted,
            totalMs: Date.now() - started,
          });
          return {
            ok: false,
            error: blocked && !lastError
              ? "这次没找到其他合适的图片。"
              : wantDifferent
              ? `暂时没有其他「${normalized.displayName}」相关结果了（超时）。`
              : `搜图超时了，稍后再试。`,
          };
        }

        const picked = ranked[i]!;
        const hit = picked.hit;
        triedIds.add(hit.id);

        // Duitang link-only: no CDN byte fetch / QQ redistrib.
        if (hit.provider === "duitang" && linkOnlyDuitang) {
          rememberSentImage(conversationId, hit.id, hit.url);
          const caption = formatDuitangLinkCaption(hit);
          const attribution = formatInternalImageAttribution(hit);
          log.info("media:image_ready", {
            provider: hit.provider,
            id: hit.id,
            source: hit.source ?? null,
            delivery: "link",
            relevance: picked.assessment.score,
            reasons: picked.assessment.reasons.slice(0, 6),
            attempt: i + 1,
            searchMs,
            totalMs: Date.now() - started,
          });
          return { ok: true, delivery: "link", hit, caption, attribution, captureTimeUnverified };
        }

        try {
          const candidate = await download(hit, remaining());
          if (!candidate) {
            blocked += 1;
            continue;
          }
          const { downloaded, contentSha256 } = candidate;

          rememberSentImage(conversationId, hit.id, hit.url);
          const attribution = formatInternalImageAttribution(hit);

          log.info("media:image_ready", {
            provider: hit.provider,
            id: hit.id,
            source: hit.source ?? null,
            delivery: "image",
            deliveryResult: "downloaded",
            originalQuery: normalized.subject.slice(0, 40),
            expandedQuery: normalized.searchQueries[0]?.slice(0, 80) ?? null,
            entityId: normalized.entity?.id ?? null,
            validationResult: picked.assessment.strong
              ? "strong"
              : picked.assessment.topical
                ? "topical"
                : "weak",
            bytes: downloaded.byteLength,
            mime: downloaded.contentType,
            relevance: picked.assessment.score,
            reasons: picked.assessment.reasons.slice(0, 6),
            attempt: i + 1,
            searchMs,
            downloadMs: Date.now() - downloadStarted,
            totalMs: Date.now() - started,
          });

          return {
            ok: true,
            delivery: "image",
            hit,
            downloaded,
            contentSha256,
            captureTimeUnverified,
            attribution,
          };
        } catch (err) {
          lastError = err;
          const stage =
            err instanceof ImageDownloadError ? err.stage : "unknown";
          const httpStatus =
            err instanceof ImageDownloadError ? err.httpStatus : undefined;
          const retryable = isRetryableImageDownloadError(err);
          log.warn("media:download_attempt", {
            id: hit.id,
            attempt: i + 1,
            maxAttempts,
            stage,
            httpStatus: httpStatus ?? null,
            retryable,
            budgetLeftMs: remaining(),
          });

          if (
            err instanceof ImageDownloadError &&
            err.stage === "http" &&
            (err.httpStatus === 404 || err.httpStatus === 410)
          ) {
            rememberDeadImage({ id: hit.id, url: hit.url });
            hardFails += 1;
          }

        }
      }

      // Try unseen results after a follow-up or when blocked downloads depleted this pool.
      if ((wantDifferent || blocked > 0 || pinterest) && !timedOut() && canRefreshQueries && canTryPinterestDownload()) {
        await refreshAndRerank(
          Math.min(
            1 + (exclude.size % Math.max(1, normalized.searchQueries.length - 1)),
            Math.max(0, normalized.searchQueries.length - 1),
          ),
        );
        const retryPool = ranked.filter((p) => !triedIds.has(p.hit.id));
        let attempts = 0;
        for (const picked of retryPool) {
          if (timedOut() || attempts >= maxAttempts || !canTryPinterestDownload()) break;
          const hit = picked.hit;
          triedIds.add(hit.id);
          if (hit.provider === "duitang" && linkOnlyDuitang) {
            rememberSentImage(conversationId, hit.id, hit.url);
            const caption = formatDuitangLinkCaption(hit);
            const attribution = formatInternalImageAttribution(hit);
            return { ok: true, delivery: "link", hit, caption, attribution, captureTimeUnverified };
          }
          try {
            const candidate = await download(hit, remaining());
            if (!candidate) {
              blocked += 1;
              continue;
            }
            const { downloaded, contentSha256 } = candidate;
            rememberSentImage(conversationId, hit.id, hit.url);
            const attribution = formatInternalImageAttribution(hit);
            log.info("media:image_ready", {
              provider: hit.provider,
              id: hit.id,
              delivery: "image",
              deliveryResult: "downloaded_after_refresh",
              relevance: picked.assessment.score,
            });
            return {
              ok: true,
              delivery: "image",
              hit,
              downloaded,
              contentSha256,
              captureTimeUnverified,
              attribution,
            };
          } catch (err) {
            attempts += 1;
            lastError = err;
            if (
              err instanceof ImageDownloadError &&
              err.stage === "http" &&
              (err.httpStatus === 404 || err.httpStatus === 410)
            ) {
              rememberDeadImage({ id: hit.id, url: hit.url });
              hardFails += 1;
            }
          }
        }
      }

      log.warn("media:download_exhausted", {
        entityId: normalized.entity?.id ?? null,
        requiredEntities:
          normalized.requiredEntities?.map((e) => e.id) ?? null,
        relevant: ranked.length,
        attempted: triedIds.size,
        blocked,
        hardFails,
        searchMs,
        downloadMs: Date.now() - downloadStarted,
        totalMs: Date.now() - started,
        lastStage:
          lastError instanceof ImageDownloadError
            ? lastError.stage
            : "unknown",
        lastHttpStatus:
          lastError instanceof ImageDownloadError
            ? (lastError.httpStatus ?? null)
            : null,
      });

      return {
        ok: false,
        error: blocked > 0
          ? "这次没找到其他合适的图片。"
          : wantDifferent
          ? `暂时没有其他「${normalized.displayName}」相关结果了（链接失效或源站不可用）。`
          : `搜到相关图但下载失败（链接失效或源站不可用），这次发不出来。`,
      };
    } catch (err) {
      log.warn("media:image_failed", {
        message: (err as Error).message,
        totalMs: Date.now() - started,
      });
      return {
        ok: false,
        error: `搜图或下载失败：${(err as Error).message}`.slice(0, 200),
      };
    }
  }

  private async downloadCandidate(hit: ImageSearchHit, remainingMs: number) {
    assertNotLocalPath(hit.url);
    const downloaded = await downloadImageSafely(hit.url, {
      maxBytes: this.cfg.maxDownloadBytes,
      timeoutMs: Math.min(this.cfg.downloadTimeoutMs, remainingMs),
      fetchImpl: this.fetchImpl,
      resolveHost: this.resolveHost,
    });
    const contentSha256 = hashImageBytes(downloaded.buffer);
    if (isImageBlacklisted(contentSha256)) return undefined;
    return { downloaded, contentSha256 };
  }

  private async searchHits(
    normalized: ReturnType<typeof normalizeImageSearchQuery>,
    opts: {
      page: number;
      timeoutMs: number;
      provider?: ImageProviderId;
      /** Rotate which expanded query is tried first (follow-up replenishment). */
      queryOffset?: number;
    },
  ): Promise<ImageSearchHit[]> {
    if (opts.timeoutMs < 500) return [];
    const person = normalized.entity?.kind === "person";
    const duo =
      (normalized.requiredEntities?.length ?? 0) >= 2 ||
      (normalized.requiredNameParts?.length ?? 0) >= 2 ||
      normalized.photoType === "duo";
    const pin = opts.provider || this.forceProvider;
    // Ordinary search: only priority list (default DDGS). Never soft-prefer Duitang
    // unless autoFallback is on and Duitang is already in the search set.
    const autoFallback = this.cfg.autoFallback === true;
    const preferDuitang =
      autoFallback &&
      !!this.cfg.duitang?.enabled &&
      prefersChineseFandom(normalized) &&
      !pin &&
      this.providers.some((p) => p.id === "duitang");
    const duitangQueries =
      !normalized.qualifiers && this.cfg.duitang?.enabled &&
      (pin === "duitang" || this.providers.some((p) => p.id === "duitang"))
        ? buildDuitangQueries({
            subject: normalized.subject,
            aliases: normalized.entity?.aliases,
            englishQueries: person || duo ? normalized.searchQueries.slice(0, 2) : [],
          })
        : undefined;

    let providers: ImageSearchProvider[];
    if (pin) {
      // Explicit pin: only that backend — never fall back to the default chain.
      providers = this.availableProviders.filter((p) => p.id === pin);
      if (!providers.length) {
        log.info("media:provider_pin_missing", {
          provider: pin,
          available: this.availableProviders.map((p) => p.id),
        });
        return [];
      }
    } else {
      providers = this.providers.filter((provider) => provider.available !== false);
    }

    // Refreshes must keep the qualified queries ahead of identity-only variants.
    const offset = normalized.qualifiers || pin === "pinterest" ? 0 : Math.max(0, opts.queryOffset ?? 0);
    const rotated =
      offset > 0 && normalized.searchQueries.length > 1
        ? [
            ...normalized.searchQueries.slice(offset),
            ...normalized.searchQueries.slice(0, offset),
          ]
        : normalized.searchQueries;

    return searchAcrossProviders(providers, {
      queries: rotated,
      preferSources: person || duo ? ["wikimedia"] : undefined,
      personQuery: person || duo,
      preferDuitang,
      duitangQueries,
      // Use the same expanded list (incl. Hangul / duo cues) — do not re-expand
      // the English subject alone (that dropped ship query diversity).
      ddgsQueries: rotated,
      searxngQueries: rotated,
      pageSize: duo ? 16 : 12,
      page: opts.page,
      timeoutMs: opts.timeoutMs,
      stopAfterHits: duo ? 24 : person ? 12 : 10,
      maxQueries: duo ? 4 : person || normalized.qualifiers ? 2 : 1,
      // Pin → single id; ordinary → configured priority (default ["ddgs"]).
      priority: pin
        ? [pin]
        : this.cfg.providerPriority?.length
          ? this.cfg.providerPriority
          : undefined,
      originalQuery: normalized.subject,
      // Within the selected provider set only: raw hits do not satisfy quota.
      countTowardQuota: (hit) => {
        const a = assessImageRelevance(hit, normalized);
        return normalized.requireStrongEvidence
          ? a.strong
          : a.topical || a.strong;
      },
      onProviderResult: (info) => {
        log.info("media:provider_search", {
          provider: info.provider,
          originalQuery: info.originalQuery,
          expandedQuery: info.expandedQuery,
          candidateCount: info.candidateCount,
          validationAccepted: info.acceptedCount,
          quotaAccepted: info.quotaAccepted,
          fallbackReason: info.fallbackReason ?? null,
          deliveryPolicy: pin
            ? `pin:${pin}`
            : autoFallback
              ? "auto_fallback"
              : "priority_only",
          entityId: normalized.entity?.id ?? null,
          requiredEntities:
            normalized.requiredEntities?.map((e) => e.id) ?? null,
          requireStrong: normalized.requireStrongEvidence,
        });
      },
    });
  }
}

let singleton: ImageMediaService | undefined;

export function getImageMediaService(): ImageMediaService {
  if (!singleton) {
    singleton = new ImageMediaService({});
  }
  return singleton;
}

export function configureImageMediaService(config?: ImageMediaConfig): void {
  singleton = new ImageMediaService(config ?? {});
}

export function resetImageMediaServiceForTests(
  service?: ImageMediaService,
): void {
  singleton = service;
}
