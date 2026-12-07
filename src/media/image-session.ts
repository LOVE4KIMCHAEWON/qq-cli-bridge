/**
 * Bridge-owned image interaction state.
 * Complements Bridge recent-actions (IMAGE_SENT) for pending / nudge phrases
 * like「发啊」after an acknowledged-but-not-yet-sent request.
 *
 * Scoped by QQ conversationId, and for groups further by requester (senderId)
 * so concurrent members do not overwrite each other's last/pending subject.
 */
import type { ImageProviderPreference, ImageProviderRoute } from "./provider-routing.js";
import type { ImageProviderId } from "./types.js";

export interface ImageSessionState {
  /** Session key (conversationId or group:…:user:…). */
  conversationId: string;
  /** Last successfully delivered search subject. */
  lastImageQuery?: string;
  lastImageSentAt?: number;
  /** Subject the Bridge intends to send / was asked to send but not confirmed. */
  pendingImageQuery?: string;
  pendingSetAt?: number;
  /** Prefer a different image when fulfilling pending / batch. */
  pendingPreferDifferent?: boolean;
  pendingCount?: number;
  /** How many images were already confirmed sent for the pending batch. */
  pendingDelivered?: number;
  pendingProviderRoute?: ImageProviderRoute;
  providerTopic?: {
    query: string;
    updatedAt: number;
    factual?: boolean;
    override?: ImageProviderPreference;
    currentSelection?: ImageProviderId;
    previousSelection?: ImageProviderId;
    lastConfirmedProvider?: ImageProviderId;
  };
}

const byConversation = new Map<string, ImageSessionState>();

const PENDING_TTL_MS = 15 * 60_000;
const LAST_TTL_MS = 24 * 60_000;

/**
 * Image follow-up state key.
 * - C2C: conversationId alone (already one user).
 * - Group: conversationId + senderId so "换一张" follows that user's last ask.
 */
export function imageSessionKey(
  conversationId: string,
  senderId?: string,
): string {
  const sid = senderId?.trim();
  if (!sid) return conversationId;
  if (conversationId.startsWith("group:")) {
    return `${conversationId}:user:${sid}`;
  }
  return conversationId;
}

function prune(state: ImageSessionState, now = Date.now()): ImageSessionState {
  if (state.providerTopic && now - state.providerTopic.updatedAt > LAST_TTL_MS) delete state.providerTopic;
  if (state.pendingSetAt && now - state.pendingSetAt > PENDING_TTL_MS) {
    state.pendingImageQuery = undefined;
    state.pendingSetAt = undefined;
    state.pendingPreferDifferent = undefined;
    state.pendingCount = undefined;
    state.pendingDelivered = undefined;
    delete state.pendingProviderRoute;
  }
  if (state.lastImageSentAt && now - state.lastImageSentAt > LAST_TTL_MS) {
    state.lastImageQuery = undefined;
    state.lastImageSentAt = undefined;
  }
  return state;
}

function getOrCreate(sessionKey: string): ImageSessionState {
  let s = byConversation.get(sessionKey);
  if (!s) {
    s = { conversationId: sessionKey };
    byConversation.set(sessionKey, s);
  }
  return prune(s);
}

export function getImageSession(sessionKey: string): ImageSessionState {
  return { ...getOrCreate(sessionKey) };
}

/**
 * Resolve effective last subject.
 * Prefer durable IMAGE_SENT (fromActions) when present so restart/reload and
 * tests that seed Bridge actions stay authoritative; session fills gaps.
 */
export function resolveLastImageQuery(
  sessionKey: string,
  fromActions?: string,
): string | undefined {
  const s = getOrCreate(sessionKey);
  return fromActions?.trim() || s.lastImageQuery?.trim() || undefined;
}

export function resolvePendingImageQuery(
  sessionKey: string,
): string | undefined {
  return getOrCreate(sessionKey).pendingImageQuery?.trim();
}

export function resolvePendingImageCount(
  sessionKey: string,
): number | undefined {
  const s = getOrCreate(sessionKey);
  if (!s.pendingImageQuery) return undefined;
  const need = s.pendingCount && s.pendingCount > 1 ? s.pendingCount : 1;
  const done = s.pendingDelivered ?? 0;
  const left = need - done;
  return left > 1 ? left : undefined;
}

export function setPendingImageRequest(
  sessionKey: string,
  query: string,
  opts: { preferDifferent?: boolean; count?: number; providerRoute?: ImageProviderRoute } = {},
): void {
  const q = query.trim().slice(0, 120);
  if (!q) return;
  const s = getOrCreate(sessionKey);
  s.pendingImageQuery = q;
  s.pendingSetAt = Date.now();
  s.pendingPreferDifferent = opts.preferDifferent || undefined;
  s.pendingCount = opts.count && opts.count > 1 ? opts.count : undefined;
  s.pendingDelivered = 0;
  if (opts.providerRoute) s.pendingProviderRoute = opts.providerRoute;
  else delete s.pendingProviderRoute;
}

export function setImageProviderTopic(key: string, topic?: ImageSessionState["providerTopic"]): void {
  const session = getOrCreate(key);
  if (topic) session.providerTopic = topic;
  else delete session.providerTopic;
}

export function clearImageProviderOverride(key: string): void {
  const session = getOrCreate(key);
  delete session.pendingProviderRoute;
  if (session.providerTopic) delete session.providerTopic.override;
}

export function clearPendingImageRequest(sessionKey: string): void {
  const s = getOrCreate(sessionKey);
  s.pendingImageQuery = undefined;
  s.pendingSetAt = undefined;
  s.pendingPreferDifferent = undefined;
  s.pendingCount = undefined;
  s.pendingDelivered = undefined;
  delete s.pendingProviderRoute;
}

/**
 * Record one confirmed QQ delivery. Clears pending only when the requested
 * batch count is satisfied (or count was 1).
 */
export function rememberImageDelivered(
  sessionKey: string,
  query: string,
  opts: { batchComplete?: boolean; provider?: ImageProviderId } = {},
): void {
  const q = query.trim().slice(0, 120);
  if (!q) return;
  const s = getOrCreate(sessionKey);
  s.lastImageQuery = q;
  s.lastImageSentAt = Date.now();
  if (opts.provider && s.providerTopic?.query === q) s.providerTopic.lastConfirmedProvider = opts.provider;
  const delivered = (s.pendingDelivered ?? 0) + 1;
  s.pendingDelivered = delivered;
  const need = s.pendingCount && s.pendingCount > 1 ? s.pendingCount : 1;
  if (opts.batchComplete || delivered >= need) {
    clearPendingImageRequest(sessionKey);
  }
}

export function clearImageSessionForTests(sessionKey?: string): void {
  if (sessionKey) byConversation.delete(sessionKey);
  else byConversation.clear();
}
