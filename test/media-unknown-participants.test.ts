import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assessImageRelevance,
  clearDeadImages,
  clearImageSearchCache,
  clearRecentlySent,
  ImageMediaService,
  listRelevantImages,
  matchImageEntity,
  normalizeImageSearchQuery,
  parseImageIntent,
} from "../src/media/index.js";
import type { ImageSearchHit } from "../src/media/types.js";
import type { ImageSearchProvider } from "../src/media/providers/index.js";

const CASES = [
  { query: "chaewon sakura together photo", ids: ["kim-chaewon", "miyawaki-sakura"], names: [], people: ["Chaewon", "Sakura"] },
  { query: "lesserafim chaewon sakura together photo", ids: ["kim-chaewon", "miyawaki-sakura"], names: [], people: ["Chaewon", "Sakura"] },
  { query: "itzy yuna ryujin together photo", ids: ["shin-yuna"], names: ["ryujin"], people: ["Yuna", "Ryujin"] },
  { query: "lesserafim kazuha chaewon together photo", ids: ["kim-chaewon"], names: ["kazuha"], people: ["Kazuha", "Chaewon"] },
  { query: "ILLIT Iroha Wonhee together", ids: ["illit-iroha", "illit-wonhee"], names: [], people: ["Iroha", "Wonhee"] },
  { query: "宥元", ids: ["an-yujin", "jang-wonyoung"], names: [], people: ["Yujin", "Wonyoung"] },
  { query: "冬柚", ids: ["aespa-karina", "aespa-winter"], names: [], people: ["Karina", "Winter"] },
  // Neither name is in the catalog; do not solve this with extra idol entries.
  { query: "Aria Nova together photo", ids: [], names: ["aria", "nova"], people: ["Aria", "Nova"] },
  { query: "Chaewon and Aria duo photo", ids: ["kim-chaewon"], names: ["aria"], people: ["Chaewon", "Aria"] },
];

function hit(id: string, title: string): ImageSearchHit {
  return { id, title, provider: "ddgs", url: `https://cdn.example.com/${id}.png`, width: 1000, height: 1200 };
}

function constraints(query: string) {
  const n = normalizeImageSearchQuery(query);
  return {
    entity: n.entity?.id,
    ids: n.requiredEntities?.map((e) => e.id).sort() ?? [],
    names: n.requiredNameParts?.slice().sort() ?? [],
    photoType: n.photoType,
    requireStrongEvidence: n.requireStrongEvidence,
  };
}

describe("explicit multi-person requests with incomplete catalog coverage", () => {
  for (const c of CASES) {
    it(`${c.query}: retains every participant through normalization and follow-ups`, () => {
      const expected = { entity: undefined, ids: [...c.ids].sort(), names: [...c.names].sort(), photoType: "duo", requireStrongEvidence: true };
      assert.deepEqual(constraints(c.query), expected);
      assert.equal(matchImageEntity(c.query), undefined);
      const n = normalizeImageSearchQuery(c.query);
      // The normalized session subject must itself remain safe to normalize again.
      assert.deepEqual(constraints(n.subject), expected);
      if (c.names.length) {
        for (const q of n.searchQueries) {
          for (const person of c.people) assert.ok(q.toLowerCase().includes(person.toLowerCase()), q);
        }
      }
      let last = c.query;
      for (let i = 0; i < 4; i++) {
        const follow = parseImageIntent("再来一张", { lastImageQuery: last });
        assert.equal(follow.kind, "search");
        if (follow.kind !== "search") return;
        assert.equal(follow.preferDifferent, true);
        assert.deepEqual(constraints(follow.query), expected);
        last = normalizeImageSearchQuery(follow.query).subject;
      }
    });

    it(`${c.query}: rejects metadata missing either participant`, () => {
      const n = normalizeImageSearchQuery(c.query);
      assert.equal(assessImageRelevance(hit("both", `${c.people.join(" ")} together photo`), n).strong, true);
      for (const person of c.people) {
        // Large size and duo wording cannot compensate for a missing name.
        const missing = { ...hit("missing", `${person} together duo photo`), width: 8000, height: 8000 };
        assert.equal(assessImageRelevance(missing, n).strong, false);
        assert.equal(listRelevantImages([missing], { ...n, minWidth: 1, minHeight: 1 }).length, 0);
        const solo = hit("solo", `${person} solo portrait`);
        assert.equal(listRelevantImages([solo], { ...n, requireStrongEvidence: false, minWidth: 1, minHeight: 1 }).length, 0);
      }
    });
  }

  it("keeps descriptive solo requests solo", () => {
    for (const q of ["chaewon photo", "chaewon beautiful airport photo", "itzy yuna stage photo", "ILLIT Iroha cute portrait"]) {
      const n = normalizeImageSearchQuery(q);
      assert.equal(n.photoType, "solo", q);
      assert.ok(n.entity, q);
      assert.equal(n.requiredNameParts, undefined, q);
    }
  });

  it("preserves explicit full-group requests without inventing a named duo", () => {
    for (const q of ["NewJeans五人合照", "NewJeans全员合影", "NewJeans group photo"]) {
      const n = normalizeImageSearchQuery(q);
      assert.equal(n.photoType, "group", q);
      assert.equal(n.entity?.id, "newjeans-group", q);
      assert.equal(n.requiredNameParts, undefined, q);
    }
  });

  it("does not promote group names or image descriptors to participants", () => {
    for (const q of ["lesserafim chaewon together photo", "ILLIT together photo", "chaewon beautiful airport duo photo", "unknown full name phrase together photo"]) {
      const n = normalizeImageSearchQuery(q);
      assert.equal(n.entity, undefined, q);
      assert.equal(n.photoType, "duo", q);
      assert.ok(!n.requiredNameParts?.some((p) => /lesserafim|illit|together|photo|beautiful|airport/.test(p)), q);
      assert.equal(assessImageRelevance(hit("ambiguous", "Kim Chaewon LE SSERAFIM ILLIT together"), n).strong, false, q);
    }
  });

  it("enforces unknown participants even when two catalog people already match", () => {
    const n = normalizeImageSearchQuery("Iroha Wonhee Aria together photo");
    assert.deepEqual(n.requiredEntities?.map((e) => e.id), ["illit-iroha", "illit-wonhee"]);
    assert.deepEqual(n.requiredNameParts, ["aria"]);
    assert.equal(assessImageRelevance(hit("incomplete", "ILLIT Iroha Wonhee together photo"), n).strong, false);
    assert.equal(assessImageRelevance(hit("complete", "ILLIT Iroha Wonhee Aria together photo"), n).strong, true);
    assert.ok(n.searchQueries.every((q) => /iroha/i.test(q) && /wonhee/i.test(q) && /aria/i.test(q)));
  });

  it("requires name boundaries and accepts independent tag/URL evidence", () => {
    const n = normalizeImageSearchQuery("chaewon sakura together photo");
    assert.equal(assessImageRelevance(hit("substring", "Chaewon Sakurako together photo"), n).strong, false);
    assert.equal(assessImageRelevance({ ...hit("tags", "Kim Chaewon LE SSERAFIM together photo"), tags: ["Sakura"] }, n).strong, true);
    assert.equal(assessImageRelevance({ ...hit("url", "Kim Chaewon LE SSERAFIM together photo"), foreignLandingUrl: "https://example.com/sakura/together" }, n).strong, true);
  });

  it("parses equivalent cues and explicit separators without catalog additions", () => {
    for (const q of ["chaewon sakura duo photo", "chaewon sakura two-shot", "chaewon sakura 合照", "chaewon和sakura合影", "chaewon with sakura photo", "Aria and Nova duo", "Aria + Nova 合照"]) {
      const n = normalizeImageSearchQuery(q);
      assert.equal(n.photoType, "duo", q);
      assert.equal(n.entity, undefined, q);
      assert.equal((n.requiredEntities?.length ?? 0) + (n.requiredNameParts?.length ?? 0), 2, q);
    }
  });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("DDGS multi-person candidate acceptance and exhaustion", () => {
  beforeEach(() => {
    clearImageSearchCache();
    clearRecentlySent();
    clearDeadImages();
  });

  for (const c of CASES) {
    it(`${c.query}: repeated follow-ups never fill quotas with solo hits`, async () => {
      let searches = 0;
      const downloaded: string[] = [];
      const provider: ImageSearchProvider = {
        id: "ddgs",
        async search(opts) {
          searches++;
          if (c.names.length) {
            for (const q of opts.queries) {
              for (const p of c.people) assert.ok(q.toLowerCase().includes(p.toLowerCase()), q);
            }
          }
          return [
            ...c.people.map((p, i) => ({ ...hit(`solo${i}`, `${p} solo portrait`), width: 8000, height: 8000 })),
            ...[1, 2, 3].map((i) => hit(`pair${i}`, `${c.people.join(" ")} together photo`)),
          ];
        },
      };
      const service = new ImageMediaService(
        { enabled: true, providerPriority: ["ddgs"], autoFallback: false, rateLimitPerMinute: 100 },
        { providers: [provider], resolveHost: async () => undefined, fetchImpl: async (input) => {
          downloaded.push(String(input));
          return new Response(PNG, { headers: { "content-type": "image/png" } });
        } },
      );
      let query = c.query;
      for (let i = 0; i < 3; i++) {
        const result = await service.findAndDownload(query, `c2c:${c.query}`, { preferDifferent: i > 0 });
        assert.equal(result.ok, true);
        if (result.ok) assert.match(result.hit.id, /^pair/);
        const follow = parseImageIntent("再来一张", { lastImageQuery: normalizeImageSearchQuery(query).subject });
        assert.equal(follow.kind, "search");
        if (follow.kind === "search") query = follow.query;
      }
      const exhausted = await service.findAndDownload(query, `c2c:${c.query}`, { preferDifferent: true });
      assert.equal(exhausted.ok, false);
      assert.equal(downloaded.length, 3);
      assert.ok(downloaded.every((url) => !url.includes("solo")));
      assert.ok(searches <= 8, `bounded refresh: ${searches}`);
    });
  }
});
