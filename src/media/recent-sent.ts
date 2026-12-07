/** Per-conversation recently sent image ids + URLs (duplicate avoidance). */

type RecentEntry = {
  ids: string[];
  urls: string[];
  expiresAt: number;
};

const recent = new Map<string, RecentEntry>();

const TTL_MS = 60 * 60_000;
const MAX_PER_CONV = 20;

/** Collapse CDN resize/query variants onto one exclusion key. */
export function normalizeSentImageUrl(url: string): string {
  const raw = url.trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(w|h|width|height|size|quality|q|fit|crop|format|fm)$/i.test(k)) {
        u.searchParams.delete(k);
      }
    }
    // Stable key: host + path + remaining query
    const q = u.searchParams.toString();
    return `${u.protocol}//${u.host}${u.pathname}${q ? `?${q}` : ""}`.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export function rememberSentImage(
  conversationId: string,
  imageId: string,
  url?: string,
): void {
  const now = Date.now();
  const cur = recent.get(conversationId);
  const ids = cur && cur.expiresAt > now ? [...cur.ids] : [];
  const urls = cur && cur.expiresAt > now ? [...cur.urls] : [];
  if (!ids.includes(imageId)) ids.push(imageId);
  const urlKey = url ? normalizeSentImageUrl(url) : "";
  if (urlKey && !urls.includes(urlKey)) urls.push(urlKey);
  while (ids.length > MAX_PER_CONV) ids.shift();
  while (urls.length > MAX_PER_CONV) urls.shift();
  recent.set(conversationId, { ids, urls, expiresAt: now + TTL_MS });
}

export function recentlySentIds(conversationId: string): Set<string> {
  const cur = recent.get(conversationId);
  if (!cur || cur.expiresAt < Date.now()) {
    recent.delete(conversationId);
    return new Set();
  }
  return new Set(cur.ids);
}

export function recentlySentUrls(conversationId: string): Set<string> {
  const cur = recent.get(conversationId);
  if (!cur || cur.expiresAt < Date.now()) {
    recent.delete(conversationId);
    return new Set();
  }
  return new Set(cur.urls);
}

export function clearRecentlySent(): void {
  recent.clear();
}
