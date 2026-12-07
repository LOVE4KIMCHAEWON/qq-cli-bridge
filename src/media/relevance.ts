import type { ImageEntity } from "./entities.js";
import { canDiscloseUnverifiedRecency, imageSettingLabels, type ImageSearchQualifiers } from "./image-qualifiers.js";
import type { ImageSearchHit } from "./types.js";

export interface RelevanceAssessment {
  hit: ImageSearchHit;
  score: number;
  /** Strong enough to send (especially for named people). */
  strong: boolean;
  /** Soft topical match for non-person queries (e.g. cat). */
  topical: boolean;
  reasons: string[];
}

interface ImageRelevanceOptions {
  subject: string;
  identitySubject?: string;
  entity?: ImageEntity;
  requiredEntities?: ImageEntity[];
  /** Additional participant labels absent from the catalog (AND constraints). */
  requiredNameParts?: string[];
  photoType?: "solo" | "duo" | "group" | "unspecified";
  requireStrongEvidence: boolean;
  qualifiers?: ImageSearchQualifiers;
}

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[-_·・./(),[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Path/query text from URLs — helps when titles omit the Chinese name. */
function urlEvidenceText(hit: ImageSearchHit): string {
  const parts: string[] = [];
  for (const raw of [hit.foreignLandingUrl, hit.url, hit.thumbnailUrl]) {
    if (!raw?.trim()) continue;
    try {
      const u = new URL(raw);
      // Host alone is noisy (reddit/cdn); path/query often carry names.
      parts.push(decodeURIComponent(`${u.pathname} ${u.search}`));
    } catch {
      parts.push(raw);
    }
  }
  return parts.join(" ");
}

function haystackOf(hit: ImageSearchHit): string {
  return normalizeText(
    [
      hit.title ?? "",
      hit.creator ?? "",
      ...(hit.tags ?? []),
      hit.description ?? "",
      hit.source ?? "",
      urlEvidenceText(hit),
    ].join(" "),
  );
}

/**
 * Bare Latin given/stage names are ambiguous across artists (Yuna, Mina, …).
 * Multi-word romanizations ("kim chaewon"), CJK, and Hangul are distinctive.
 */
export function isAmbiguousPersonEvidenceToken(token: string): boolean {
  const t = normalizeText(token);
  if (!t) return true;
  if (/[\u4e00-\u9fff]/.test(t)) return t.length < 2;
  if (/[\uac00-\ud7af]/.test(t)) return t.length < 2;
  if (t.includes(" ")) return false;
  // Single Latin token (minji / yuna / chaewon / wonyoung) needs group context.
  if (/^[a-z0-9]+$/i.test(t)) return true;
  return false;
}

/** Camera-roll style titles with no semantic content. */
export function looksLikeMeaninglessTitle(title: string | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  if (!t) return true;
  if (/^IMG[_\s-]?\d+/i.test(t)) return true;
  if (/^DSC[_\s-]?\d+/i.test(t)) return true;
  if (/^(?:IMG|DSC|DCIM|photo|image|untitled)[\s._-]*\d*$/i.test(t)) return true;
  if (/^P\d{6,}$/i.test(t)) return true;
  return false;
}

function tokenPresent(hay: string, token: string): boolean {
  const t = normalizeText(token);
  if (!t) return false;
  if (/^[a-z0-9 ']+$/i.test(t)) {
    return new RegExp(`(?<![a-z0-9])${escapeReg(t)}(?![a-z0-9])`).test(hay);
  }
  return hay.includes(t);
}

function escapeReg(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anyTokenPresent(hay: string, tokens: string[]): string | undefined {
  for (const tok of tokens) {
    if (tokenPresent(hay, tok)) return tok;
  }
  return undefined;
}

function personEvidence(
  hit: ImageSearchHit,
  entity: ImageEntity,
  hay: string,
  titleN: string,
): {
  present: boolean;
  strongEnough: boolean;
  titleHit?: string;
  reasons: string[];
  scoreDelta: number;
} {
  const reasons: string[] = [];
  let scoreDelta = 0;
  const titleHit = anyTokenPresent(titleN, entity.evidenceTokens);
  const tagHit = (hit.tags ?? [])
    .map((t) => normalizeText(t))
    .some((tag) => anyTokenPresent(tag, entity.evidenceTokens));
  const urlN = normalizeText(urlEvidenceText(hit));
  const urlHit = anyTokenPresent(urlN, entity.evidenceTokens);
  const hayHit = anyTokenPresent(hay, entity.evidenceTokens);
  const contextHit = anyTokenPresent(hay, entity.contextTokens ?? []);

  if (titleHit) {
    scoreDelta += 180;
    reasons.push(`title:${titleHit}`);
  }
  if (tagHit) {
    scoreDelta += 80;
    reasons.push(`tags:${entity.id}`);
  }
  if (urlHit) {
    scoreDelta += 60;
    reasons.push(`url:${urlHit}`);
  }
  if (contextHit) {
    scoreDelta += 45;
    reasons.push(`context:${contextHit}`);
  }

  const distinctiveTitle =
    !!titleHit && !isAmbiguousPersonEvidenceToken(titleHit);
  const ambiguousNameWithContext =
    ((!!titleHit && isAmbiguousPersonEvidenceToken(titleHit)) ||
      (!!urlHit && isAmbiguousPersonEvidenceToken(urlHit))) &&
    !!contextHit;
  const tagsWithContext = !!tagHit && !!contextHit;
  const urlDistinctive =
    !!urlHit && !isAmbiguousPersonEvidenceToken(urlHit) && !!contextHit;

  const strongEnough =
    !looksLikeMeaninglessTitle(hit.title) &&
    (distinctiveTitle ||
      ambiguousNameWithContext ||
      tagsWithContext ||
      urlDistinctive);
  return {
    present: !!(titleHit || tagHit || urlHit || hayHit),
    strongEnough,
    titleHit,
    reasons,
    scoreDelta,
  };
}

/** Full-group cues that must not satisfy a two-person duo request. */
function looksLikeFullGroupPhoto(hay: string, titleN: string): boolean {
  return /(?:four|five|six)[\s-]?members?|ot4|ot5|full group|단체|四人|五人|全员|all members|group of (?:four|five)/i.test(
    `${titleN} ${hay}`,
  );
}

function looksLikeSoloCue(titleN: string): boolean {
  return /\bsolo\b|portrait|一人|个人照|个人写真/i.test(titleN);
}

/**
 * Score a hit against the user subject / curated entity / required participants.
 *
 * Metadata evidence only — not visual identity verification.
 * For duo requests, EVERY required person needs independent evidence; a high
 * score for one person never overrides a missing co-star.
 */
export function assessImageRelevance(
  hit: ImageSearchHit,
  opts: ImageRelevanceOptions,
): RelevanceAssessment {
  const setting = opts.qualifiers?.setting;
  if (setting) {
    // Use descriptive text, never a query in a URL or a bare filename.
    const fields = [hit.title, hit.description, ...(hit.tags ?? [])]
      .filter((field): field is string => !!field)
      .map(normalizeText);
    const labels = imageSettingLabels(setting);
    const supported = labels.some((label) => fields.some((field) => tokenPresent(field, label)));
    const contradicted = labels.some((label) => {
      const negation = new RegExp(`(?:\\bnot (?:at |in |from )?|并非(?:在|于)?|並非(?:在|於)?|不是(?:在|于|於)?)${escapeReg(normalizeText(label))}`, "u");
      return fields.some((field) => negation.test(field));
    });
    if (!supported || contradicted) {
      return { hit, score: -1000, strong: false, topical: false, reasons: ["reject:setting-unverified"] };
    }
  }
  // DDGS hits have no trustworthy capture date. Titles, URL fragments and
  // page dates cannot establish when an image was taken.
  const captureTimeUnverified = canDiscloseUnverifiedRecency(opts.qualifiers);
  if (opts.qualifiers?.time && !captureTimeUnverified) {
    return { hit, score: -1000, strong: false, topical: false, reasons: ["reject:capture-time-unverified"] };
  }

  const hay = haystackOf(hit);
  const titleN = normalizeText(hit.title ?? "");
  const reasons: string[] = [];
  if (captureTimeUnverified) reasons.push("capture-time-unverified");
  let score = 0;

  const w = hit.width ?? 0;
  const h = hit.height ?? 0;
  if (w > 0 && h > 0) {
    score += Math.min(w * h, 4_000_000) / 10_000;
    const ratio = w / h;
    if (ratio > 0.35 && ratio < 3.2) score += 20;
  }

  if (looksLikeMeaninglessTitle(hit.title)) {
    score -= 80;
    reasons.push("generic-filename");
  }

  let strong = false;
  let topical = false;

  const required = (opts.requiredEntities ?? []).filter(
    (e) => e.kind === "person",
  );
  const nameParts = (opts.requiredNameParts ?? [])
    .map((p) => normalizeText(p))
    .filter((p) => p.length > 0);

  if (opts.photoType === "duo" && required.length + nameParts.length < 2) {
    // An explicit multi-person cue must never fall through to solo/topic scoring.
    return {
      hit, score: score - 800, strong: false, topical: false,
      reasons: [...reasons, "reject:unresolved-participants"],
    };
  }

  if (required.length + nameParts.length >= 2) {
    // --- Hard multi-person constraints (duo / CP) ---
    const perPerson = required.map((e) => {
      const evidence = personEvidence(hit, e, hay, titleN);
      // Before Sakura was cataloged, her exact Chinese name was accepted from
      // descriptive metadata in a duo. Keep that evidence when using aliases.
      if (e.id === "miyawaki-sakura" && !evidence.strongEnough &&
        tokenPresent(hay, "宫胁咲良") && !looksLikeMeaninglessTitle(hit.title)) {
        return { ...evidence, strongEnough: true, reasons: [...evidence.reasons, "metadata:宫胁咲良"] };
      }
      return evidence;
    });
    // Unknown names are additional AND constraints, never an alternative to
    // curated participants. They have no invented aliases or group identity.
    for (const name of nameParts) {
      const inTitle = tokenPresent(titleN, name);
      const present = inTitle || tokenPresent(hay, name);
      perPerson.push({
        present,
        strongEnough: present && !looksLikeMeaninglessTitle(hit.title),
        titleHit: inTitle ? name : undefined,
        reasons: present ? [`${inTitle ? "title" : "hay"}-part:${name}`] : [],
        scoreDelta: inTitle ? 160 : present ? 80 : 0,
      });
    }
    for (const p of perPerson) {
      score += p.scoreDelta;
      reasons.push(...p.reasons);
    }

    // Mutual title evidence: both required stage names in the title disambiguate
    // each other (e.g. "Yujin Wonyoung together") without needing group context.
    const titledBoth = perPerson.every((p) => !!p.titleHit);
    const independentlyStrong = perPerson.every((p) => p.strongEnough);
    const mutualTitleOk =
      titledBoth && !looksLikeMeaninglessTitle(hit.title);
    const allStrong = independentlyStrong || mutualTitleOk;
    const missing = required.filter(
      (_, i) => !perPerson[i]!.strongEnough && !perPerson[i]!.titleHit,
    );
    const duoCue = /together|duo|two shot|투샷|双人|两人|合照|合影|with /i.test(
      `${titleN} ${hay}`,
    );
    const fullGroup =
      looksLikeFullGroupPhoto(hay, titleN) && opts.photoType === "duo";

    if (fullGroup) {
      score -= 600;
      reasons.push("reject:full-group-not-duo");
      strong = false;
      topical = false;
    } else if (looksLikeSoloCue(titleN) && !allStrong) {
      score -= 600;
      reasons.push("reject:solo-cue");
      strong = false;
      topical = false;
    } else if (!allStrong) {
      score -= 800;
      for (const e of missing) reasons.push(`missing:${e.id}`);
      for (let i = 0; i < nameParts.length; i++) {
        if (!perPerson[required.length + i]!.present) {
          reasons.push(`missing-part:${nameParts[i]}`);
        }
      }
      // Also name people who only had ambiguous non-title evidence.
      for (let i = 0; i < required.length; i++) {
        const p = perPerson[i]!;
        if (!p.strongEnough && p.titleHit && !mutualTitleOk) {
          reasons.push(`missing:${required[i]!.id}`);
        }
      }
      reasons.push("reject:incomplete-duo");
      strong = false;
      topical = false;
    } else {
      // Both present with independent evidence (or mutual title names).
      strong = true;
      topical = true;
      if (mutualTitleOk && !independentlyStrong) {
        reasons.push("mutual-title:both-required");
      }
      if (duoCue) {
        score += 80;
        reasons.push("duo-cue");
      }
      if (titledBoth) {
        score += 100;
        reasons.push("title:both-required");
      }
    }
  } else if (opts.entity?.kind === "person") {
    const ev = personEvidence(hit, opts.entity, hay, titleN);
    score += ev.scoreDelta;
    reasons.push(...ev.reasons);
    if (
      (hit.source ?? "").toLowerCase() === "wikimedia" &&
      (ev.titleHit || ev.present)
    ) {
      score += 35;
      reasons.push("wikimedia");
    }
    strong = ev.strongEnough;
    topical = ev.present;
    if (!strong) {
      score -= 500;
      if (!reasons.includes("weak-identity")) reasons.push("weak-identity");
    }
  } else {
    const identitySubject = opts.identitySubject ?? opts.subject;
    const subject = normalizeText(identitySubject);
    const parts = new Set<string>();
    // Split on spaces AND CJK conjunctions so "Iroha和Wonhee合照" yields both names.
    for (const p of subject.split(/(?:和|与|跟|以及|\s+)/u)) {
      const cleaned = p
        .replace(/(?:合照|合影|together|duo|photo|photos)/gi, "")
        .trim();
      if (cleaned.length > 1) parts.add(cleaned);
    }
    if (/[\u4e00-\u9fff\uac00-\ud7af]/.test(identitySubject)) {
      parts.add(subject);
    }
    let hits = 0;
    for (const p of parts) {
      if (tokenPresent(hay, p)) {
        hits += 1;
        score += 90;
        reasons.push(`topic:${p}`);
      }
    }
    topical = hits >= 1;
    strong = topical && !looksLikeMeaninglessTitle(hit.title);
    if (!topical) score -= 200;
  }

  return { hit, score, strong, topical, reasons };
}

export type RelevantImagePick = {
  hit: ImageSearchHit;
  assessment: RelevanceAssessment;
};

/**
 * Rank all relevance-gated candidates (best first). Does not download.
 * Callers should attempt downloads in this order and skip stale URLs.
 */
export function listRelevantImages(
  hits: ImageSearchHit[],
  opts: ImageRelevanceOptions & {
    minWidth: number;
    minHeight: number;
    excludeIds?: Set<string>;
    /** Normalized URL keys previously sent (CDN variants of the same asset). */
    excludeUrls?: Set<string>;
    normalizeUrl?: (url: string) => string;
  },
): RelevantImagePick[] {
  const exclude = opts.excludeIds ?? new Set();
  const excludeUrls = opts.excludeUrls ?? new Set();
  const normUrl = opts.normalizeUrl ?? ((u: string) => u.trim().toLowerCase());
  return hits
    .filter((h) => h.url && !exclude.has(h.id))
    .filter((h) => {
      if (!excludeUrls.size) return true;
      return !excludeUrls.has(normUrl(h.url));
    })
    .filter((h) => {
      const w = h.width ?? 0;
      const hgt = h.height ?? 0;
      if (w > 0 && w < opts.minWidth) return false;
      if (hgt > 0 && hgt < opts.minHeight) return false;
      return true;
    })
    .map((h) => assessImageRelevance(h, opts))
    .filter((a) =>
      opts.requireStrongEvidence ? a.strong : a.topical || a.strong,
    )
    .sort((a, b) => b.score - a.score)
    .map((a) => ({ hit: a.hit, assessment: a }));
}

export function pickRelevantImage(
  hits: ImageSearchHit[],
  opts: {
    subject: string;
    entity?: ImageEntity;
    requiredEntities?: ImageEntity[];
    requiredNameParts?: string[];
    photoType?: "solo" | "duo" | "group" | "unspecified";
    requireStrongEvidence: boolean;
    minWidth: number;
    minHeight: number;
    excludeIds?: Set<string>;
    excludeUrls?: Set<string>;
    normalizeUrl?: (url: string) => string;
  },
): RelevantImagePick | undefined {
  return listRelevantImages(hits, opts)[0];
}
