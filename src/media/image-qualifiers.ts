/** Explicit qualifiers kept separate from identity and composition. */
export interface ImageSearchQualifiers {
  setting?: string;
  time?: string;
}

export interface ParsedImageQualifiers {
  identitySubject: string;
  qualifiers?: ImageSearchQualifiers;
}

const TIME_QUALIFIER = /\d{4}年(?:\d{1,2}月(?:\d{1,2}[日号])?)?|最近|近期|最新|今年|去年|本月|这个月|上个月|本周|这周|上周|昨天|今天|\b(?:recent(?:ly)?|latest|today|yesterday|(?:this|last) (?:week|month|year)|(?:in )?(?:19|20)\d{2}(?:-\d{2}(?:-\d{2})?)?)\b/giu;
const COMPOSITION_TAIL = /\s*((?:五人|全员|双人|两人)?(?:合照|合影)|\b(?:group photo|duo photo|two[ -]shot|together(?: photo)?))$/iu;
const HONG_KONG_PARK = "香港\\s*迪士尼(?:乐园|樂園)?|(?:hong[\\s-]+kong|hk)\\s+disneyland(?: resort)?|홍콩\\s*디즈니\\s*랜드";
const HONG_KONG_PARK_ONLY = new RegExp(`^(?:${HONG_KONG_PARK})$`, "iu");
const HONG_KONG_PARK_WITH_SUBJECT = new RegExp(`^(.+?)\\s*(${HONG_KONG_PARK})$`, "iu");

export function parseImageQualifiers(subject: string): ParsedImageQualifiers {
  const timeTerms = [...subject.matchAll(TIME_QUALIFIER)].map(([time]) => time);
  const withoutTime = subject.replace(TIME_QUALIFIER, " ").replace(/\s+/gu, " ").trim();
  const core = withoutTime.replace(COMPOSITION_TAIL, "").trim();
  const composition = withoutTime.match(COMPOSITION_TAIL)?.[1];
  const at = core.match(/^(.+?)\s*(在|拍摄于|拍攝於|摄于|攝於|参加|參加|出席)\s*(.+)$/u) ??
    core.match(/^(.+?)\s+((?:(?:taken |shot |photographed )?(?:at|in)|during))\s+(.+)$/iu);
  const shorthand = at ? undefined : core.match(HONG_KONG_PARK_WITH_SUBJECT);
  const setting = (at?.[3] ?? shorthand?.[2])
    ?.replace(/\s*(?:拍(?:摄|攝|的|照)?|期间|期間|现场|現場|时拍|時拍|的)$/u, "")
    .replace(/\s+(?:photos?|pictures?|images?)$/iu, "")
    .trim();
  const hasSetting = !!setting && setting.length >= 2 &&
    !/^(?:一起|同框|合影|合照|拍摄|拍照|现场|現場|家|那里|那裡|这里|這裡|哪[里裡儿]|here|there)$/iu.test(setting) &&
    !/^[\d\s-]+$/u.test(setting) &&
    // Plain “in” can also describe an outfit or pose. Prefer explicit capture
    // language, a proper name, or recognizable location/event wording.
    (at?.[2]?.toLowerCase() !== "in" ||
      /[A-Z]|\b(?:disneyland|stadium|park|arena|museum|airport|fashion week|concert|festival)\b/u.test(setting));
  if ((!hasSetting && !timeTerms.length) || !withoutTime) return { identitySubject: subject };
  return {
    identitySubject: hasSetting
      ? [(at?.[1] ?? shorthand?.[1])!.trim().replace(/的$/u, ""), composition].filter(Boolean).join(" ")
      : withoutTime,
    qualifiers: { setting: hasSetting ? setting : undefined, time: timeTerms.join(" ") || undefined },
  };
}

/** Known equivalent names for one qualifier. A city name alone is insufficient. */
export function imageSettingLabels(setting: string): string[] {
  if (HONG_KONG_PARK_ONLY.test(setting)) {
    return [...new Set([setting, "香港迪士尼", "香港 迪士尼", "Hong Kong Disneyland", "HK Disneyland",
      "홍콩 디즈니랜드", "홍콩디즈니랜드", "홍콩 디즈니 랜드"])];
  }
  return [setting];
}

/** Vague recency can remain unverified when the requested setting is supported. */
export function canDiscloseUnverifiedRecency(qualifiers: ImageSearchQualifiers | undefined): boolean {
  const time = qualifiers?.time;
  return !!qualifiers?.setting && !!time &&
    time.split(/\s+/u).every((term) => /^(?:最近|近期|最新|recent(?:ly)?|latest)$/iu.test(term));
}
