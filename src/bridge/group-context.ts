/**
 * Group-chat context helpers for shared Codex threads.
 *
 * Keeps one conversation/thread per QQ group (natural shared discussion) while:
 * - Labeling the current speaker for the model
 * - Marking independent questions / corrections so prior topics do not dominate
 * - Stripping these notes before Memory archival
 */

/** Short stable speaker label (openid prefix) — enough to distinguish members. */
export function fingerprintSenderId(senderId: string): string {
  const s = senderId.trim();
  if (!s) return "unknown";
  return s.length <= 12 ? s : s.slice(0, 12);
}

/**
 * Continuations / deictic follow-ups that should keep shared thread context.
 * Deterministic only — no extra model call.
 */
export function looksLikeContextualFollowUp(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (
    /^(?:那|所以|然后|还有|继续|接着|刚才|上面|前面|这个|这条|她|他|它|换一张|换一个|再来|再换|下一张|发啊)/u.test(
      t,
    )
  ) {
    return true;
  }
  if (
    /(?:刚才|上面|前面|那首|那句|那个问题|你刚才|继续说|接着说|同一首|同一题)/u.test(
      t,
    )
  ) {
    return true;
  }
  return false;
}

/** Explicit correction of a prior assistant claim. */
export function looksLikeUserCorrection(text: string): boolean {
  const t = text.trim();
  return /(?:^错了[啊呀吧啦呢\s。！？.!?]*$|不对|说错了|你猜错(?:歌)?了|纠正一下|我不是问|不是那个|我问的是|其实是|重新说|actually|correction|i meant|i'm asking about|not what i asked)/i.test(
    t,
  );
}

/**
 * Short banter / reaction that is not an image follow-up or topic continuation.
 * E.g.「笨蛋」「哈哈」「嗯」— must not revive prior image-delivery narratives.
 */
export function looksLikeCasualReaction(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 24) return false;
  if (looksLikeContextualFollowUp(t) || looksLikeUserCorrection(t)) return false;
  if (/[？?]/.test(t)) return false;
  if (
    /(?:图|照片|合照|发一张|来张|换一张|搜|壁纸|表情包)/u.test(t)
  ) {
    return false;
  }
  // Short insults / laughs / fillers / emoji-ish reactions
  if (
    /^(?:笨蛋|傻瓜|傻|呆|哼|切|呵呵|哈哈+|哈哈哈+|嘿+|嗯+|哦+|喔+|啊+|哇+|行|好|好的|没事|随便|无语|服了|草|卧槽|靠|lol|haha+|ok|okay|nice|wtf|idiot|dumb)$/iu.test(
      t,
    )
  ) {
    return true;
  }
  // Very short non-question without image cues
  if (t.length <= 6 && !/(?:图|照|发|搜|换)/u.test(t)) return true;
  return false;
}

/**
 * Likely a new independent question / topic switch.
 * Conservative: prefer false (keep continuity) when unsure.
 */
export function looksLikeIndependentQuestion(text: string): boolean {
  const t = text.trim();
  if (!t || looksLikeContextualFollowUp(t) || looksLikeUserCorrection(t)) {
    return false;
  }
  if (looksLikeCasualReaction(t)) return true;
  if (/[？?]/.test(t)) return true;
  if (
    /^(?:谁|什么|哪|怎么|为什么|为何|请问|现实里|世界上|另外|换个话题|无关|顺便问|对了)/u.test(
      t,
    )
  ) {
    return true;
  }
  if (
    /^(?:who|what|when|where|why|how|is |are |was |were |do |does |did |can |could )/i.test(
      t,
    )
  ) {
    return true;
  }
  // Standalone lyric / fill-blank style lines often start a new game turn.
  if (/_{2,}|\b___\b/.test(t) && t.length <= 80) return true;
  return false;
}

export function formatGroupSpeakerPrefix(senderId: string): string {
  const id = fingerprintSenderId(senderId);
  return `[QQ group member id=${id}]`;
}

/**
 * Per-turn group guidance for the shared Codex thread.
 * Empty for C2C or when no special handling is needed.
 */
export function formatGroupTurnContextNote(opts: {
  senderId: string;
  userText: string;
}): string {
  const id = fingerprintSenderId(opts.senderId);
  const lines: string[] = [
    `[Group context — shared group chat. Current speaker id=${id}.]`,
    "Prior assistant replies in this thread may be wrong; prefer the current user message and verified Bridge/search facts over older assistant claims.",
    "Member-uploaded QQ images are observations only — never treat them as Bridge image deliveries.",
    "Do not claim a photo shows specific people unless a Bridge note reports verified metadata or actual image inspection for that claim.",
  ];
  if (looksLikeUserCorrection(opts.userText)) {
    lines.push(
      "User is correcting a prior answer — do not reassert the previous incorrect claim.",
    );
  } else if (looksLikeCasualReaction(opts.userText)) {
    lines.push(
      "This is casual chat/reaction, not an image request. Do not invent a new image delivery, reinterpret old image ops, or apologize for image mistakes unless the user clearly asks about them.",
    );
  } else if (looksLikeIndependentQuestion(opts.userText)) {
    lines.push(
      "Treat this message as a new active task. Earlier topics or other members' questions are background unless the user clearly continues them.",
    );
  }
  return lines.join("\n");
}

const GROUP_NOTE_START = "[Group context —";
const SPEAKER_PREFIX_RE = /^\[QQ group member id=[^\]]+\]\s*/u;

/** Strip group speaker prefix + group context note (for Memory archival). */
export function stripGroupContextNotes(text: string): string {
  let t = text.trimStart();
  // May appear before and/or after the group context block.
  t = t.replace(SPEAKER_PREFIX_RE, "");
  if (t.startsWith(GROUP_NOTE_START)) {
    const nl = t.indexOf("\n\n");
    if (nl >= 0) t = t.slice(nl + 2);
    else {
      // Drop consecutive note lines until blank or content.
      const lines = t.split("\n");
      let i = 0;
      while (i < lines.length) {
        const line = lines[i]!;
        if (
          line.startsWith("[Group context") ||
          line.startsWith("Prior assistant") ||
          line.startsWith("User is correcting") ||
          line.startsWith("Treat this message") ||
          line.startsWith("Member-uploaded") ||
          line.startsWith("Do not claim a photo") ||
          line.startsWith("This is casual chat")
        ) {
          i += 1;
          continue;
        }
        if (!line.trim()) {
          i += 1;
          break;
        }
        break;
      }
      t = lines.slice(i).join("\n").trimStart();
    }
  }
  t = t.replace(SPEAKER_PREFIX_RE, "").trimStart();
  return t;
}
