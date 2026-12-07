/**
 * Per-conversation serialization for Bridge image search/send.
 *
 * Distinct from globalTurnLock (agent turns): only image ops for the same
 * QQ conversationId queue so concurrent group members cannot:
 * - snapshot the same recentlySentIds and duplicate a delivery
 * - interleave batch sends / corrupt pending counts mid-flight
 *
 * Per-sender image *subject* state remains in imageSessionKey.
 */

const tails = new Map<string, Promise<unknown>>();

export async function withConversationImageLock<T>(
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = conversationId.trim() || "unknown";
  const prev = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const held = prev.catch(() => undefined).then(() => gate);
  tails.set(key, held);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === held) tails.delete(key);
  }
}

/** Test helper — wait until no image lock is held for the conversation. */
export async function waitForImageLockIdle(
  conversationId: string,
): Promise<void> {
  const key = conversationId.trim() || "unknown";
  const cur = tails.get(key);
  if (cur) await cur.catch(() => undefined);
}

export function clearImageLocksForTests(): void {
  tails.clear();
}
