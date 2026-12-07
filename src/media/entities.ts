/**
 * Curated entity aliases for image search.
 * Chinese-only Openverse queries for K-pop idols routinely return unrelated Flickr noise;
 * romanized + group names hit Wikimedia titles that actually name the person.
 */

import {
  canDiscloseUnverifiedRecency,
  imageSettingLabels,
  parseImageQualifiers,
  type ImageSearchQualifiers,
  type ParsedImageQualifiers,
} from "./image-qualifiers.js";

export type ImageEntityKind = "person" | "topic";

export interface ImageEntity {
  id: string;
  kind: ImageEntityKind;
  /** Canonical display label for user-facing errors. */
  displayName: string;
  /** Surface forms that identify this entity (Chinese, English, Hangul, aliases). */
  aliases: string[];
  /** Ambiguous stage names used to resolve participants in paired requests. */
  duoAliases?: string[];
  /**
   * Ordered Openverse search strings. Prefer english/hangul person+group forms first.
   * Do not put bare Chinese alone first for K-pop idols.
   */
  searchQueries: string[];
  /** Tokens that must appear (normalized) in title/tags/creator for a strong match. */
  evidenceTokens: string[];
  /** Optional group/org tokens that strengthen person matches. */
  contextTokens?: string[];
}

/**
 * Small curated set — extend as needed. Not a general knowledge graph.
 */
/**
 * Known CP / duo nicknames → required person entity ids + search phrases.
 * Intent routing does not require these; they improve expansion + hard constraints.
 */
export const IMAGE_SHIP_ALIASES: Array<{
  alias: string;
  /** Ordered person entity ids that must ALL appear in metadata evidence. */
  entityIds: string[];
  searchSubject: string;
  /** Extra DDGS / web query variants (Hangul, duo cues). */
  searchQueries: string[];
}> = [
  {
    alias: "宥元",
    entityIds: ["an-yujin", "jang-wonyoung"],
    searchSubject: "An Yujin Jang Wonyoung",
    searchQueries: [
      "IVE An Yujin Jang Wonyoung duo photo",
      "Yujin Wonyoung together",
      "안유진 장원영 투샷",
      "IVE Yujin Wonyoung two shot",
      "An Yujin Jang Wonyoung together",
    ],
  },
  {
    alias: "元宥",
    entityIds: ["an-yujin", "jang-wonyoung"],
    searchSubject: "An Yujin Jang Wonyoung",
    searchQueries: [
      "IVE An Yujin Jang Wonyoung duo photo",
      "Yujin Wonyoung together",
      "안유진 장원영 투샷",
      "IVE Yujin Wonyoung two shot",
    ],
  },
  {
    alias: "冬柚",
    entityIds: ["aespa-karina", "aespa-winter"],
    searchSubject: "Karina Winter",
    searchQueries: [
      "aespa Karina Winter duo photo",
      "Karina Winter together",
      "카리나 윈터 투샷",
      "aespa Karina Winter two shot",
      "柳智敏 金玟炡 合照",
      "Karina Winter aespa",
    ],
  },
  {
    alias: "柚冬",
    entityIds: ["aespa-karina", "aespa-winter"],
    searchSubject: "Karina Winter",
    searchQueries: [
      "aespa Karina Winter duo photo",
      "Karina Winter together",
      "카리나 윈터 투샷",
      "aespa Karina Winter two shot",
      "柳智敏 金玟炡 合照",
    ],
  },
];

export const IMAGE_ENTITIES: ImageEntity[] = [
  {
    id: "jang-wonyoung",
    kind: "person",
    displayName: "张元英 / Jang Wonyoung",
    aliases: [
      "张元英",
      "張元英",
      "元英",
      "jang wonyoung",
      "jang won young",
      "jang won-young",
      "wonyoung",
      "won young",
      "장원영",
      "ive wonyoung",
      "wonyoung ive",
    ],
    searchQueries: [
      "Jang Wonyoung IVE",
      "Jang Wonyoung",
      "장원영",
      "Wonyoung IVE",
    ],
    evidenceTokens: [
      "jang wonyoung",
      "jang won-young",
      "jang won young",
      "wonyoung",
      "장원영",
      "张元英",
      "張元英",
    ],
    contextTokens: ["ive", "아이브", "produce48", "produce 48"],
  },
  {
    id: "an-yujin",
    kind: "person",
    displayName: "安宥真 / An Yujin",
    aliases: [
      "安宥真",
      "宥真",
      "an yujin",
      "ahn yujin",
      "yujin",
      "안유진",
      "ive yujin",
      "yujin ive",
    ],
    searchQueries: ["An Yujin IVE", "An Yujin", "안유진", "Yujin IVE"],
    evidenceTokens: [
      "an yujin",
      "ahn yujin",
      "yujin",
      "안유진",
      "安宥真",
      "宥真",
    ],
    contextTokens: ["ive", "아이브", "produce48", "produce 48"],
  },
  {
    id: "ive-leeseo",
    kind: "person",
    displayName: "李瑞书 / Leeseo",
    aliases: [
      "李瑞书",
      "李瑞",
      "leeseo",
      "lee seo",
      "lee hyunseo",
      "이현서",
      "리서",
      "ive leeseo",
      "leeseo ive",
    ],
    searchQueries: ["IVE Leeseo", "Leeseo", "이현서", "Lee Hyunseo IVE"],
    evidenceTokens: [
      "leeseo",
      "lee seo",
      "lee hyunseo",
      "이현서",
      "李瑞书",
      "李瑞",
    ],
    contextTokens: ["ive", "아이브"],
  },
  {
    id: "aespa-karina",
    kind: "person",
    displayName: "柳智敏 / Karina",
    aliases: [
      "柳智敏",
      "karina",
      "aespa karina",
      "karina aespa",
      "yu jimin",
      "yoo jimin",
      "카리나",
      "유지민",
    ],
    searchQueries: [
      "aespa Karina",
      "Karina aespa",
      "카리나",
      "柳智敏 aespa",
      "Yu Jimin Karina",
    ],
    evidenceTokens: [
      "karina",
      "yu jimin",
      "yoo jimin",
      "카리나",
      "유지민",
      "柳智敏",
    ],
    contextTokens: ["aespa", "에스파", "sm"],
  },
  {
    id: "aespa-winter",
    kind: "person",
    displayName: "金玟炡 / Winter",
    // Avoid bare English "winter" as a match alias — it collides with the season.
    aliases: [
      "金玟炡",
      "金旼炡",
      "aespa winter",
      "winter aespa",
      "kim minjeong",
      "kim min-jeong",
      "윈터",
      "김민정",
    ],
    searchQueries: [
      "aespa Winter",
      "Winter aespa",
      "윈터",
      "金玟炡 aespa",
      "Kim Minjeong Winter",
    ],
    evidenceTokens: [
      "winter",
      "kim minjeong",
      "kim min-jeong",
      "kim min jeong",
      "윈터",
      "김민정",
      "金玟炡",
      "金旼炡",
    ],
    contextTokens: ["aespa", "에스파", "sm"],
  },
  {
    id: "shin-yuna",
    kind: "person",
    displayName: "申有娜 / Shin Yuna",
    aliases: [
      "申有娜",
      "有娜",
      "shin yuna",
      "shin yu na",
      "yuna itzy",
      "itzy yuna",
      "itzy shin yuna",
      "신유나",
      "유나",
    ],
    searchQueries: ["Shin Yuna ITZY", "Shin Yuna", "신유나", "ITZY Yuna"],
    evidenceTokens: [
      "shin yuna",
      "shin yu-na",
      "shin yu na",
      "yuna",
      "신유나",
      "유나",
      "申有娜",
    ],
    contextTokens: ["itzy", "있지"],
  },
  {
    id: "kim-chaewon",
    kind: "person",
    displayName: "金采源 / Kim Chaewon",
    aliases: [
      "金采源",
      "金彩源",
      "采源",
      "kim chaewon",
      "kim chae won",
      "kim chae-won",
      "chaewon",
      "chae won",
      "김채원",
      "채원",
      "le sserafim chaewon",
      "chaewon le sserafim",
      "lesserafim chaewon",
      "le sserafim kim chaewon",
    ],
    searchQueries: [
      "Kim Chaewon LE SSERAFIM",
      "Kim Chaewon",
      "김채원",
      "LE SSERAFIM Chaewon",
      "金采源 LE SSERAFIM",
    ],
    evidenceTokens: [
      "kim chaewon",
      "kim chae-won",
      "kim chae won",
      "chaewon",
      "김채원",
      "채원",
      "金采源",
      "金彩源",
    ],
    contextTokens: [
      "le sserafim",
      "lesserafim",
      "르세라핌",
      "fearless",
      "izone",
      "아이즈원",
    ],
  },
  {
    id: "miyawaki-sakura",
    kind: "person",
    displayName: "宫胁咲良 / Miyawaki Sakura",
    aliases: ["宫胁咲良", "宮脅咲良", "宮脇咲良", "宮脇さくら", "miyawaki sakura", "sakura miyawaki", "미야와키 사쿠라"],
    duoAliases: ["sakura", "사쿠라"],
    searchQueries: ["Miyawaki Sakura LE SSERAFIM", "Miyawaki Sakura", "미야와키 사쿠라", "宫胁咲良"],
    evidenceTokens: ["宫胁咲良", "宮脅咲良", "宮脇咲良", "宮脇さくら", "miyawaki sakura", "sakura miyawaki", "미야와키 사쿠라", "sakura", "사쿠라"],
    contextTokens: ["le sserafim", "lesserafim", "르세라핌", "iz*one", "izone", "아이즈원"],
  },
  {
    id: "newjeans-minji",
    kind: "person",
    displayName: "Minji / 金玟池 / NewJeans",
    aliases: [
      "minji",
      "金玟池",
      "민지",
      "newjeans minji",
      "minji newjeans",
      "뉴진스 민지",
      "kim minji",
      "kim min-ji",
    ],
    searchQueries: [
      "NewJeans Minji",
      "NewJeans Minji airport",
      "민지 뉴진스",
      "金玟池 NewJeans",
      "Kim Minji NewJeans",
    ],
    // Do NOT put bare "newjeans" in evidence — that would accept any group photo.
    evidenceTokens: ["minji", "민지", "金玟池", "kim minji", "kim min-ji"],
    contextTokens: ["newjeans", "뉴진스", "ador"],
  },
  {
    id: "newjeans-hanni",
    kind: "person",
    displayName: "Hanni / NewJeans",
    aliases: ["hanni", "하니", "newjeans hanni", "hanni newjeans"],
    searchQueries: ["NewJeans Hanni", "하니 뉴진스", "Hanni NewJeans stage"],
    evidenceTokens: ["hanni", "하니"],
    contextTokens: ["newjeans", "뉴진스"],
  },
  {
    id: "newjeans-group",
    kind: "topic",
    displayName: "NewJeans",
    aliases: ["newjeans", "뉴진스", "纽金斯", "new jeans"],
    searchQueries: [
      "NewJeans five members group photo",
      "NewJeans OT5",
      "NewJeans group photo",
      "뉴진스 단체사진",
    ],
    evidenceTokens: ["newjeans", "뉴진스", "ot5"],
    contextTokens: ["newjeans", "뉴진스", "ador"],
  },
  {
    id: "illit-iroha",
    kind: "person",
    displayName: "外园彩羽 / Iroha",
    aliases: [
      "外园彩羽",
      "外園彩羽",
      "外薗彩羽",
      "iroha",
      "illit iroha",
      "iroha illit",
      "hokazono iroha",
      "이로하",
      "イロハ",
    ],
    searchQueries: [
      "ILLIT Iroha",
      "Iroha ILLIT",
      "이로하",
      "外园彩羽 ILLIT",
      "Hokazono Iroha",
    ],
    evidenceTokens: [
      "iroha",
      "hokazono iroha",
      "이로하",
      "イロハ",
      "外园彩羽",
      "外園彩羽",
      "外薗彩羽",
    ],
    contextTokens: ["illit", "아일릿", "belift", "r u next"],
  },
  {
    id: "illit-wonhee",
    kind: "person",
    displayName: "李沅禧 / Wonhee",
    aliases: [
      "李沅禧",
      "wonhee",
      "won hee",
      "illit wonhee",
      "wonhee illit",
      "lee wonhee",
      "lee won-hee",
      "원희",
      "ウォンヒ",
    ],
    searchQueries: [
      "ILLIT Wonhee",
      "Wonhee ILLIT",
      "원희",
      "李沅禧 ILLIT",
      "Lee Wonhee",
    ],
    evidenceTokens: [
      "wonhee",
      "won hee",
      "lee wonhee",
      "lee won-hee",
      "원희",
      "ウォンヒ",
      "李沅禧",
    ],
    contextTokens: ["illit", "아일릿", "belift", "r u next"],
  },
];

/** Map Chinese scene/modifier words into English web-search phrases. */
const SCENE_EN_EXPAND: Array<{ re: RegExp; en: string }> = [
  { re: /机场(?:照|图)?/u, en: "airport photos" },
  { re: /舞台(?:照|图)?|直拍/u, en: "stage performance" },
  // OT5 / full-group only when explicitly requested — bare 合照 is NOT OT5.
  {
    re: /五人(?:合照|合影)|五个人一起|全员合照|全员合影/u,
    en: "five members group photo",
  },
  { re: /双人(?:合照|合影)|两人(?:合照|合影)/u, en: "duo photo together" },
  { re: /合照|合影/u, en: "together photo" },
  { re: /自拍/u, en: "selfie" },
  { re: /更清晰|清晰一?点|高清/u, en: "high resolution" },
];

const MULTI_PERSON_CUE = /\b(?:together|duo|two[ -]shot)\b|合照|合影|双人|两人|투샷/iu;
const PERSON_SEPARATOR = /(?:和|与|跟|以及|\+|\/|,|，|、|\band\b|\bwith\b|&)/iu;

function aliasPattern(alias: string): RegExp {
  const a = normKey(alias).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    /^[a-z0-9 '\-]+$/i.test(alias) ? `(?<![a-z0-9])${a}(?![a-z0-9])` : a,
    "gu",
  );
}

function participantLabel(entity: ImageEntity): string {
  return (
    entity.evidenceTokens.find((t) => /^[a-z][a-z'-]*$/i.test(t)) ??
    entity.aliases.find((a) => /^[a-z]/i.test(a)) ?? entity.aliases[0]!
  );
}

/** True for explicit multi-person cues even when the catalog knows no names. */
export function looksLikeMultiPersonQuery(raw: string): boolean {
  const s = stripImageQueryFillers(raw);
  if (!s) return false;
  if (resolveShipAlias(s)) return true;
  // A full-group request with no named pair is not an unresolved duo.
  if (
    /五人|全员|\bot5\b|\bgroup photo\b/i.test(s) &&
    !PERSON_SEPARATOR.test(s) && resolveMentionedPersonEntities(s).length < 2
  ) {
    return false;
  }
  if (MULTI_PERSON_CUE.test(s) || PERSON_SEPARATOR.test(s)) return true;
  // Space-separated curated duo/group mentions without a conjunction.
  return resolveMentionedPersonEntities(s).length >= 2;
}

/**
 * Split a multi-person subject into participant labels (not ship aliases).
 * Shared by resolve / expand / normalize — keeps duo constraints consistent.
 */
export function splitMultiPersonParts(raw: string): string[] {
  const stripped = stripImageQueryFillers(raw);
  if (!stripped || resolveShipAliasEntry(stripped)) return [];
  if (!looksLikeMultiPersonQuery(stripped)) return [];
  const people = resolveMentionedPersonEntities(stripped);
  // Private marker characters in user text must not become catalog references.
  let text = normKey(stripped).replace(/[\uE000\uE001]/gu, " ");
  // Protect complete catalog names before removing group/context words.
  const aliases = people
    .flatMap((entity, index) =>
      [...entity.aliases, ...entity.evidenceTokens].map((alias) => ({ alias, index })),
    )
    .sort((a, b) => b.alias.length - a.alias.length);
  for (const { alias, index } of aliases) {
    text = text.replace(aliasPattern(alias), ` \uE000${index}\uE001 `);
  }
  const groups = new Set(
    IMAGE_ENTITIES.flatMap((e) => e.kind === "topic" ? e.aliases : e.contextTokens ?? []),
  );
  for (const group of [...groups].sort((a, b) => b.length - a.length)) {
    text = text.replace(aliasPattern(group), " ");
  }
  // These are scene/medium descriptors, never extra participants.
  text = text.replace(
    /\b(?:together|duo|two shot|photos?|pictures?|images?|portraits?|solo|beautiful|pretty|cute|new|old|latest|official|hd|high resolution|airport|stage|performance|fashion|selfie|wallpaper|concert|outfit|shoot|at|on|the|in)\b|(?:的)?(?:双人|两人)?(?:合照|合影|团拍)|双人|两人|투샷|机场|舞台|高清|写真|自拍|新图|旧图/giu,
    " ",
  );
  const explicitSeparator = PERSON_SEPARATOR.test(text);
  const parts: string[] = [];
  for (const chunk of text.split(PERSON_SEPARATOR)) {
    for (const segment of chunk.split(/(\uE000\d+\uE001)/u)) {
      const marker = /^\uE000(\d+)\uE001$/u.exec(segment);
      if (marker) {
        parts.push(participantLabel(people[Number(marker[1])]!));
        continue;
      }
      const name = segment.replace(/\s+/g, " ").trim();
      if (!name) continue;
      // Without separators/known-name boundaries, only two bare stage names
      // are unambiguous enough to split. Longer unknown phrases stay intact;
      // an unresolved single participant cannot satisfy the duo gate.
      if (!explicitSeparator && !people.length && /^\p{L}+ \p{L}+$/u.test(name)) {
        parts.push(...name.split(" "));
      } else {
        parts.push(name);
      }
    }
  }
  return [...new Set(parts)];
}

export function resolveShipAlias(raw: string): string | undefined {
  return resolveShipAliasEntry(raw)?.searchSubject;
}

export function resolveShipAliasEntry(
  raw: string,
): (typeof IMAGE_SHIP_ALIASES)[number] | undefined {
  const q = normKey(stripImageQueryFillers(raw));
  if (!q) return undefined;
  let best: { entry: (typeof IMAGE_SHIP_ALIASES)[number]; len: number } | undefined;
  for (const ship of IMAGE_SHIP_ALIASES) {
    const a = normKey(ship.alias);
    if (!a) continue;
    if (q === a || q.includes(a)) {
      if (!best || a.length > best.len) best = { entry: ship, len: a.length };
    }
  }
  return best?.entry;
}

/**
 * Detect 2+ curated people named in free text (including space-separated
 * Latin forms like "ILLIT Iroha Wonhee") without requiring 和/and.
 */
export function resolveMentionedPersonEntities(raw: string): ImageEntity[] {
  const q = normKey(stripImageQueryFillers(raw));
  if (!q) return [];
  const hits: Array<{ entity: ImageEntity; len: number; position: number }> = [];
  for (const entity of IMAGE_ENTITIES) {
    if (entity.kind !== "person") continue;
    let bestLen = 0;
    let position = Infinity;
    const names = MULTI_PERSON_CUE.test(raw)
      ? [...entity.aliases, ...entity.evidenceTokens]
      : [...entity.aliases, ...(entity.duoAliases ?? [])];
    for (const alias of names) {
      const a = normKey(alias);
      if (!a || a.length < 2) continue;
      // Latin boundaries also allow adjacent Chinese conjunctions / photo cues.
      const match = aliasPattern(alias).exec(q);
      if (match) {
        bestLen = Math.max(bestLen, a.length);
        position = Math.min(position, match.index);
      }
    }
    if (bestLen > 0) hits.push({ entity, len: bestLen, position });
  }
  hits.sort((a, b) => a.position - b.position || b.len - a.len);
  const out: ImageEntity[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (seen.has(h.entity.id)) continue;
    seen.add(h.entity.id);
    out.push(h.entity);
  }
  return out;
}

export function resolveRequiredEntities(raw: string): ImageEntity[] {
  const stripped = stripImageQueryFillers(raw);
  const ship = resolveShipAliasEntry(stripped);
  if (ship) {
    return ship.entityIds
      .map((id) => IMAGE_ENTITIES.find((e) => e.id === id))
      .filter((e): e is ImageEntity => !!e && e.kind === "person");
  }
  return looksLikeMultiPersonQuery(stripped)
    ? resolveMentionedPersonEntities(stripped)
    : [];
}

/**
 * Build multilingual / alias-expanded queries for web aggregators (DDGS / SearXNG).
 * Avoids extra model calls — deterministic only.
 */
function expandIdentityQueries(subject: string): string[] {
  const ship = resolveShipAliasEntry(subject);
  const required = resolveRequiredEntities(subject);
  const parts = splitMultiPersonParts(subject);
  const unknownParts = parts.filter(
    (p) => !required.some((e) => participantLabel(e) === p),
  );
  const multi = !!ship || required.length >= 2 || looksLikeMultiPersonQuery(subject);
  // Multi-person / CP: do not collapse onto a single curated idol entity.
  const entity = multi ? undefined : matchImageEntity(subject);
  const out: string[] = [];
  const push = (s: string | undefined) => {
    const t = s?.trim();
    if (!t) return;
    if (!out.includes(t)) out.push(t);
  };

  if (ship) {
    for (const q of ship.searchQueries) push(q);
    push(`${ship.searchSubject} together`);
    push(ship.searchSubject);
  } else if (multi && unknownParts.length) {
    // Include every participant in EVERY variant, including non-catalog names.
    push(subject);
    const joined = parts.join(" ");
    push(`${joined} duo photo`);
    push(`${joined} together`);
    push(`${joined} two shot`);
  } else if (required.length === 2 && required.some((person) => person.id === "kim-chaewon") &&
    required.some((person) => person.id === "miyawaki-sakura")) {
    // This pair has useful results in all three corpora. Keep the original
    // Chinese search first, then try distinct aliases before composition wording.
    push("金采源和宫胁咲良 合照");
    push("Chaewon Sakura");
    push("Kim Chaewon Miyawaki Sakura");
    push("LE SSERAFIM Chaewon Sakura");
    push("김채원 사쿠라");
    push("chaewon 宫胁咲良 duo photo");
  } else if (required.length >= 2) {
    // Prefer short Latin stage names (Wonyoung / Leeseo / Karina).
    const shortEn = required.map((e) => {
      const stage = e.aliases.find(
        (a) => /^[A-Za-z][A-Za-z'-]*$/.test(a.trim()) && a.length <= 14,
      );
      if (stage) return stage;
      const multi = e.aliases.find((a) => /^[A-Za-z]/.test(a) && /\s/.test(a));
      if (multi) return multi.trim().split(/\s+/).pop()!;
      return e.id;
    });
    const hangulBits = required
      .map(
        (e) =>
          e.evidenceTokens.find((t) => /[\uac00-\ud7af]/.test(t)) ??
          e.aliases.find((a) => /[\uac00-\ud7af]/.test(a)),
      )
      .filter((t): t is string => !!t);
    // Shared group token when both members share one (IVE / aespa / …).
    const groupCounts = new Map<string, number>();
    for (const e of required) {
      for (const t of e.contextTokens ?? []) {
        if (/^[a-z0-9][a-z0-9 '-]{1,20}$/i.test(t)) {
          const k = t.toLowerCase();
          groupCounts.set(k, (groupCounts.get(k) ?? 0) + 1);
        }
      }
    }
    const group =
      [...groupCounts.entries()].find(([, n]) => n >= 2)?.[0] ??
      [...groupCounts.keys()][0] ??
      "";
    if (group) push(`${group} ${shortEn.join(" ")} duo photo`);
    else push(`${shortEn.join(" ")} duo photo`);
    push(`${shortEn.join(" ")} together`);
    if (hangulBits.length >= 2) push(`${hangulBits.join(" ")} 투샷`);
    push(`${shortEn.join(" ")} two shot`);
    if (group) push(`${group} ${shortEn.join(" ")}`);
    push(shortEn.join(" "));
  }

  if (entity) {
    for (const q of entity.searchQueries) push(q);
    // Attach scene expansion to primary English form.
    let sceneEn = "";
    for (const { re, en } of SCENE_EN_EXPAND) {
      if (re.test(subject)) {
        sceneEn = en;
        break;
      }
    }
    if (sceneEn && entity.searchQueries[0]) {
      push(`${entity.searchQueries[0]} ${sceneEn}`);
    }
  } else if (!ship && required.length < 2) {
    // Unresolved multi-person: still emit targeted duo variants from raw parts.
    const parts = splitMultiPersonParts(subject);
    let rest = subject;
    let sceneEn = "";
    for (const { re, en } of SCENE_EN_EXPAND) {
      if (re.test(rest)) {
        sceneEn = en;
        rest = rest.replace(re, " ").replace(/\s+/g, " ").trim();
        break;
      }
    }
    if (parts.length >= 2) {
      const joined = parts.join(" ");
      push(`${joined} duo photo`);
      push(`${joined} together`);
      push(`${joined} two shot`);
      if (sceneEn) push(`${joined} ${sceneEn}`);
      push(joined);
    } else {
      const duo = rest
        .replace(/(?:和|与|跟|以及)/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (duo && sceneEn) {
        push(`${duo} ${sceneEn}`);
        push(`${duo} together`);
      } else if (rest && sceneEn) {
        push(`${rest} ${sceneEn}`);
      } else if (sceneEn) {
        push(sceneEn);
      }
      if (duo) push(duo);
    }
    push(subject);
  }

  // Keep original CJK subject for Duitang-style corpora.
  push(subject);
  // Duo requests need more query diversity on exhaustion / follow-ups.
  return out.slice(0, multi ? 6 : 5);
}

function orderedImageQueries(subject: string, parsed: ParsedImageQualifiers): string[] {
  const queries = expandIdentityQueries(parsed.identitySubject);
  if (!parsed.qualifiers) return queries;
  const { setting, time } = parsed.qualifiers;
  const labels = setting ? imageSettingLabels(setting) : [];
  const isHongKongPark = labels.includes("香港迪士尼");
  const aliasSetting = isHongKongPark ? "Hong Kong Disneyland" : labels.find((label) => /^[a-z]/iu.test(label)) ?? setting;
  const aliasTime = time && /^(?:最近|近期|最新)$/u.test(time) ? "recent" : time;
  const alias = [queries[0] ?? parsed.identitySubject, aliasSetting, aliasTime, "photo"].filter(Boolean).join(" ");
  if (!setting) return [...new Set([subject, alias])];
  const compactTime = canDiscloseUnverifiedRecency(parsed.qualifiers) ? undefined : time;
  const names = matchImageEntity(parsed.identitySubject)?.displayName.split(" / ") ?? [];
  const localName = isHongKongPark ? names.find((name) => /[\u4e00-\u9fff]/u.test(name)) : undefined;
  const compactName = localName ?? parsed.identitySubject;
  const compactSetting = isHongKongPark && /[\u4e00-\u9fff]/u.test(compactName) ? "香港迪士尼" : setting;
  const compact = [compactName, compactSetting, compactTime].filter(Boolean).join(" ");
  const romanizedName = names.find((name) => /^[A-Za-z]/u.test(name));
  const alternate = [romanizedName ?? queries[0] ?? parsed.identitySubject, aliasSetting, compactTime]
    .filter(Boolean).join(" ");
  // All retained variants still include the requested setting. The venue gate
  // stays mandatory even when vague recency is omitted from a retrieval query.
  return [...new Set([compact, alternate, subject, alias])];
}

export function expandWebImageQueries(rawSubject: string): string[] {
  const subject = stripImageQueryFillers(rawSubject);
  return orderedImageQueries(subject, parseImageQualifiers(subject));
}

/** Strip aesthetic / medium fillers so “张元英美图” → “张元英”. */
const FILLER_RE =
  /(?:的)?(?:美图|美照|好看|高清|壁纸|写真|自拍|生图|照片|图片|表情包|meme|图)$/gu;

const LEADING_FILLER_RE = /^(?:好看的?|高清的?|美丽的?|漂亮的?)\s*/u;

/** 「有没有其他的张元英」→「张元英」 */
const VARIETY_LEADING_RE =
  /^(?:有没有|还有)?(?:其他的?|别的)\s*/u;

export function stripImageQueryFillers(raw: string): string {
  let q = raw.trim().replace(/\s+/g, " ");
  q = q.replace(VARIETY_LEADING_RE, "");
  q = q.replace(LEADING_FILLER_RE, "");
  // Peel trailing aesthetic nouns repeatedly (美图, 图, …)
  for (let i = 0; i < 3; i++) {
    const next = q.replace(FILLER_RE, "").trim();
    if (next === q) break;
    q = next;
  }
  return q.replace(/的$/u, "").trim();
}

function normKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[-_·・]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a user query (already filler-stripped) to a curated entity.
 * Longer aliases win to prefer “jang wonyoung” over bare “yuna”.
 * Multi-person / CP queries intentionally return undefined so search keeps both names.
 */
export function matchImageEntity(query: string): ImageEntity | undefined {
  const stripped = stripImageQueryFillers(query);
  if (looksLikeMultiPersonQuery(stripped) || resolveShipAlias(stripped)) {
    return undefined;
  }
  const q = normKey(stripped);
  if (!q) return undefined;
  let best: { entity: ImageEntity; len: number } | undefined;
  for (const entity of IMAGE_ENTITIES) {
    if (entity.duoAliases?.some((alias) => normKey(alias) === q)) continue;
    for (const alias of entity.aliases) {
      const a = normKey(alias);
      if (!a) continue;
      if (q === a || q.includes(a) || a.includes(q)) {
        const len = a.length;
        if (!best || len > best.len) best = { entity, len };
      }
    }
  }
  return best?.entity;
}

export type ImagePhotoType = "solo" | "duo" | "group" | "unspecified";

export interface NormalizedImageQuery {
  /** User subject after filler strip / ship expansion, retaining multi-person cues. */
  subject: string;
  /** Label for honest errors. */
  displayName: string;
  /** Ordered search strings for providers. */
  searchQueries: string[];
  entity?: ImageEntity;
  /**
   * Multi-person requests: every listed person must have independent
   * metadata evidence. Group name alone never substitutes.
   */
  requiredEntities?: ImageEntity[];
  /**
   * Additional participant labels absent from the catalog. Enforced together
   * with every required entity, including when 2+ entities are already known.
   */
  requiredNameParts?: string[];
  photoType?: ImagePhotoType;
  qualifiers?: ImageSearchQualifiers;
  identitySubject?: string;
  /** Person / duo requests require strong metadata evidence before send. */
  requireStrongEvidence: boolean;
}

export function normalizeImageSearchQuery(rawQuery: string): NormalizedImageQuery {
  const subject = stripImageQueryFillers(rawQuery);
  const parsed = parseImageQualifiers(subject);
  const { identitySubject, qualifiers } = parsed;
  const ship = resolveShipAliasEntry(identitySubject);
  const required = resolveRequiredEntities(identitySubject);
  const nameParts = splitMultiPersonParts(identitySubject);
  const duoLike = looksLikeMultiPersonQuery(identitySubject);
  const unknownParts = nameParts.filter(
    (p) => !required.some((e) => participantLabel(e) === p),
  );
  const photoType: ImagePhotoType = duoLike
    ? "duo"
    : /五人|全员|ot5|group photo/i.test(identitySubject)
      ? "group"
      : "unspecified";
  // Retain an explicit multi-person cue through re-normalization of ship aliases.
  const effectiveSubject = ship && !qualifiers ? `${ship.searchSubject} together` : subject;
  // Ship / multi-person: never bind a single idol entity.
  const entity =
    ship || required.length >= 2 || duoLike
      ? undefined
      : matchImageEntity(identitySubject);
  // Expand from the original subject so CP aliases (宥元) keep Hangul/duo queries.
  const expanded = orderedImageQueries(subject, parsed);
  if (entity) {
    return {
      subject: effectiveSubject,
      displayName: entity.displayName,
      searchQueries: expanded.length ? expanded : [...entity.searchQueries],
      entity,
      photoType: photoType === "unspecified" ? "solo" : photoType,
      ...(qualifiers ? { qualifiers, identitySubject } : {}),
      requireStrongEvidence: entity.kind === "person",
    };
  }
  const displayName =
    required.length >= 2
      ? [...required.map((e) => e.displayName.split(" / ")[0] ?? e.displayName), ...unknownParts].join(" + ")
      : nameParts.length >= 2
        ? nameParts.join(" + ")
        : (ship?.searchSubject ?? effectiveSubject);
  return {
    subject: effectiveSubject,
    displayName,
    searchQueries: expanded.length
      ? expanded
      : effectiveSubject
        ? [effectiveSubject]
        : [],
    requiredEntities: required.length ? required : undefined,
    // Additional unknown participants remain mandatory even alongside 2+ entities.
    requiredNameParts: unknownParts.length ? unknownParts : undefined,
    photoType,
    ...(qualifiers ? { qualifiers, identitySubject } : {}),
    // Duo/CP: hard multi-participant evidence required (not soft topical OR).
    requireStrongEvidence: duoLike,
  };
}
