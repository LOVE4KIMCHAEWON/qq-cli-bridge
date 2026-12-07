import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  assessImageRelevance,
  clearDeadImages,
  clearImageSearchCache,
  clearRecentlySent,
  ImageMediaService,
  listRelevantImages,
  normalizeImageSearchQuery,
  parseImageIntent,
  rememberSentImage,
} from "../src/media/index.js";
import type { ImageSearchHit } from "../src/media/types.js";
import type { ImageSearchProvider } from "../src/media/providers/index.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function hit(
  partial: Partial<ImageSearchHit> & { id: string; url: string },
): ImageSearchHit {
  return {
    provider: "ddgs",
    width: 900,
    height: 1200,
    ...partial,
  };
}

const YOUYUAN_FIXTURES: ImageSearchHit[] = [
  hit({
    id: "solo-wy",
    url: "https://cdn.example.com/solo-wy.jpg",
    title: "Wonyoung solo photos IVE",
  }),
  hit({
    id: "solo-yj",
    url: "https://cdn.example.com/solo-yj.jpg",
    title: "An Yujin portrait",
  }),
  hit({
    id: "wy-liz",
    url: "https://cdn.example.com/wy-liz.jpg",
    title: "Wonyoung Liz duo IVE",
  }),
  hit({
    id: "ot5",
    url: "https://cdn.example.com/ot5.jpg",
    title: "IVE five-member group photos An Yujin Jang Wonyoung",
  }),
  hit({
    id: "airport",
    url: "https://cdn.example.com/airport.jpg",
    title: "Wonyoung fashion airport photo IVE",
  }),
  hit({
    id: "duo1",
    url: "https://cdn.example.com/duo1.jpg",
    title: "An Yujin and Jang Wonyoung duo photo",
  }),
  hit({
    id: "duo2",
    url: "https://cdn.example.com/duo2.jpg",
    title: "Yujin Wonyoung together photo",
  }),
  hit({
    id: "duo3",
    url: "https://cdn.example.com/duo3.jpg",
    title: "안유진 장원영 투샷",
  }),
  // CDN variant of duo1 — same path identity via url key should not double-count
  // at provider merge; here distinct id for relevance ranking only.
  hit({
    id: "duo1-cdn",
    url: "https://cdn.example.com/duo1.jpg?w=1200",
    title: "An Yujin Jang Wonyoung duo photo",
  }),
];

describe("duo constraints — 宥元 normalization", () => {
  it("binds requiredEntities An Yujin + Jang Wonyoung with photoType duo", () => {
    const n = normalizeImageSearchQuery("宥元");
    assert.equal(n.entity, undefined);
    assert.equal(n.photoType, "duo");
    assert.equal(n.requireStrongEvidence, true);
    assert.deepEqual(
      n.requiredEntities?.map((e) => e.id),
      ["an-yujin", "jang-wonyoung"],
    );
    assert.ok(
      n.searchQueries.some((q) => /Yujin/i.test(q) && /Wonyoung/i.test(q)),
    );
    assert.ok(n.searchQueries.some((q) => /투샷|duo|together|two shot/i.test(q)));
    assert.ok(
      n.searchQueries.every((q) => !/five members|ot5/i.test(q)),
      n.searchQueries.join(" | "),
    );
  });

  it("张元英和李瑞合照 → Wonyoung + Leeseo duo with multilingual queries", () => {
    const n = normalizeImageSearchQuery("张元英和李瑞合照");
    assert.equal(n.entity, undefined);
    assert.equal(n.photoType, "duo");
    assert.equal(n.requireStrongEvidence, true);
    assert.deepEqual(
      n.requiredEntities?.map((e) => e.id),
      ["jang-wonyoung", "ive-leeseo"],
    );
    assert.ok(
      n.searchQueries.some(
        (q) => /wonyoung/i.test(q) && /leeseo/i.test(q) && /duo|together/i.test(q),
      ),
      n.searchQueries.join(" | "),
    );
    assert.ok(n.searchQueries.some((q) => /장원영/.test(q) && /이현서|투샷/.test(q)));
  });
});

describe("duo constraints — relevance fixtures", () => {
  it("accepts duo titles and rejects solos / wrong duo / OT5", () => {
    const n = normalizeImageSearchQuery("宥元");
    const opts = {
      subject: n.subject,
      entity: n.entity,
      requiredEntities: n.requiredEntities,
      photoType: n.photoType,
      requireStrongEvidence: n.requireStrongEvidence,
    } as const;

    const decisions = Object.fromEntries(
      YOUYUAN_FIXTURES.map((h) => {
        const a = assessImageRelevance(h, opts);
        return [h.id, { strong: a.strong, reasons: a.reasons }];
      }),
    );

    assert.equal(decisions["duo1"]!.strong, true);
    assert.equal(decisions["duo2"]!.strong, true);
    assert.equal(decisions["duo3"]!.strong, true);
    assert.equal(decisions["duo1-cdn"]!.strong, true);

    assert.equal(decisions["solo-wy"]!.strong, false);
    assert.equal(decisions["solo-yj"]!.strong, false);
    assert.equal(decisions["wy-liz"]!.strong, false);
    assert.equal(decisions["airport"]!.strong, false);
    assert.equal(decisions["ot5"]!.strong, false);
    assert.ok(
      decisions["ot5"]!.reasons.some((r) => r.includes("full-group")),
      decisions["ot5"]!.reasons.join(","),
    );
    assert.ok(
      decisions["solo-wy"]!.reasons.some(
        (r) => r.includes("solo") || r.includes("incomplete") || r.includes("missing"),
      ),
    );

    const ranked = listRelevantImages(YOUYUAN_FIXTURES, {
      ...opts,
      minWidth: 200,
      minHeight: 200,
    });
    const ids = ranked.map((r) => r.hit.id);
    assert.ok(ids.includes("duo1"));
    assert.ok(ids.includes("duo2"));
    assert.ok(ids.includes("duo3"));
    assert.ok(!ids.includes("solo-wy"));
    assert.ok(!ids.includes("solo-yj"));
    assert.ok(!ids.includes("wy-liz"));
    assert.ok(!ids.includes("ot5"));
    assert.ok(!ids.includes("airport"));
    console.log(
      "youyuan stage counts: raw=%d relevant=%d",
      YOUYUAN_FIXTURES.length,
      ranked.length,
    );
  });

  it("high solo score cannot override missing co-star", () => {
    const n = normalizeImageSearchQuery("宥元");
    const solo = hit({
      id: "hi-score-solo",
      url: "https://cdn.example.com/hi.jpg",
      title: "Jang Wonyoung IVE official portrait 4K",
      width: 4000,
      height: 6000,
      tags: ["wonyoung", "IVE", "jang wonyoung"],
    });
    const a = assessImageRelevance(solo, {
      subject: n.subject,
      requiredEntities: n.requiredEntities,
      photoType: n.photoType,
      requireStrongEvidence: true,
    });
    assert.equal(a.strong, false);
    assert.ok(
      a.reasons.some((r) =>
        /missing:an-yujin|incomplete-duo|reject:solo-cue/.test(r),
      ),
      a.reasons.join(","),
    );
  });
});

describe("duo constraints — follow-ups + replenishment", () => {
  beforeEach(() => {
    clearImageSearchCache();
    clearRecentlySent();
    clearDeadImages();
  });

  it("来张宥元 → 换一个 → 再来一张 keeps duo and never sends solos", async () => {
    const searchCalls: Array<{ queries: string[]; page?: number }> = [];
    let wave = 0;
    const ddgs: ImageSearchProvider = {
      id: "ddgs",
      async search(opts) {
        searchCalls.push({ queries: [...opts.queries], page: opts.page });
        wave += 1;
        if (wave === 1) {
          // First pool: solos dominate + two usable duos
          return [
            YOUYUAN_FIXTURES.find((h) => h.id === "solo-wy")!,
            YOUYUAN_FIXTURES.find((h) => h.id === "airport")!,
            YOUYUAN_FIXTURES.find((h) => h.id === "wy-liz")!,
            YOUYUAN_FIXTURES.find((h) => h.id === "duo1")!,
            YOUYUAN_FIXTURES.find((h) => h.id === "duo2")!,
            YOUYUAN_FIXTURES.find((h) => h.id === "ot5")!,
          ];
        }
        // Replenishment / page-2: another duo + more solos
        return [
          YOUYUAN_FIXTURES.find((h) => h.id === "solo-yj")!,
          YOUYUAN_FIXTURES.find((h) => h.id === "duo3")!,
          hit({
            id: "duo4",
            url: "https://cdn.example.com/duo4.jpg",
            title: "IVE An Yujin Jang Wonyoung two shot",
          }),
        ];
      },
    };

    const svc = new ImageMediaService(
      {
        enabled: true,
        providerPriority: ["ddgs"],
        autoFallback: false,
        rateLimitPerMinute: 100,
        ddgs: { enabled: true },
      },
      {
        providers: [ddgs],
        resolveHost: async () => undefined,
        fetchImpl: async () =>
          new Response(PNG_1X1, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      },
    );

    const conv = "c2c:duo-youyuan";
    const firstIntent = parseImageIntent("来张宥元");
    assert.equal(firstIntent.kind, "search");
    const q =
      firstIntent.kind === "search" ? firstIntent.query : "宥元";

    const first = await svc.findAndDownload(q, conv);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.match(first.hit.title ?? "", /Yujin|Wonyoung|안유진|장원영/i);
    assert.ok(!/solo|portrait|airport|Liz|five-member/i.test(first.hit.title ?? ""));
    const firstId = first.hit.id;
    console.log("stage1: sent=%s searchCalls=%d", firstId, searchCalls.length);

    // User rejects: 这不是宥元，换一个 — preserve subject via session query
    const swap = parseImageIntent("换一个", { lastImageQuery: q });
    assert.equal(swap.kind, "search");
    if (swap.kind === "search") {
      assert.equal(swap.query, q);
      assert.equal(swap.preferDifferent, true);
    }

    const second = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.notEqual(second.hit.id, firstId);
    assert.ok(!/solo|portrait|airport|Liz|five-member/i.test(second.hit.title ?? ""));
    const secondId = second.hit.id;
    console.log(
      "stage2: sent=%s searchCalls=%d rawQueries=%j",
      secondId,
      searchCalls.length,
      searchCalls.map((c) => c.queries[0]),
    );

    const thirdIntent = parseImageIntent("再来一张", { lastImageQuery: q });
    assert.equal(thirdIntent.kind, "search");
    if (thirdIntent.kind === "search") {
      assert.equal(thirdIntent.preferDifferent, true);
    }

    const third = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.notEqual(third.hit.id, firstId);
    assert.notEqual(third.hit.id, secondId);
    assert.ok(
      /Yujin|Wonyoung|안유진|장원영|투샷|duo|together|two shot/i.test(
        third.hit.title ?? "",
      ),
    );
    console.log(
      "stage3: sent=%s searchCalls=%d (must have replenished)",
      third.hit.id,
      searchCalls.length,
    );
    assert.ok(
      searchCalls.length >= 2,
      `expected replenishment search, got ${searchCalls.length}`,
    );
  });

  it("张元英和李瑞合照: uses unseen duos before exhaustion; solos never win", async () => {
    const searchCalls: number[] = [];
    const poolA: ImageSearchHit[] = [
      hit({
        id: "wl-solo",
        url: "https://cdn.example.com/wl-solo.jpg",
        title: "Wonyoung solo IVE",
      }),
      hit({
        id: "wl-duo1",
        url: "https://cdn.example.com/wl-duo1.jpg",
        title: "Jang Wonyoung Leeseo duo photo IVE",
      }),
      hit({
        id: "wl-duo2",
        url: "https://cdn.example.com/wl-duo2.jpg",
        title: "Wonyoung Leeseo together photo",
      }),
      hit({
        id: "wl-broken",
        url: "https://cdn.example.com/wl-broken.jpg",
        title: "장원영 이현서 투샷",
      }),
    ];
    const poolB: ImageSearchHit[] = [
      hit({
        id: "wl-duo3",
        url: "https://cdn.example.com/wl-duo3.jpg",
        title: "IVE Wonyoung Leeseo two shot",
      }),
      hit({
        id: "wl-dup",
        url: "https://cdn.example.com/wl-duo1.jpg",
        title: "Jang Wonyoung Leeseo duo photo IVE mirror",
      }),
    ];
    let searches = 0;
    const ddgs: ImageSearchProvider = {
      id: "ddgs",
      async search(opts) {
        searches += 1;
        searchCalls.push(opts.queries.length);
        // First wave: thin but has 2 valid (+ 1 broken download)
        if (searches <= 1) return poolA;
        return poolB;
      },
    };

    let fetchCount = 0;
    const svc = new ImageMediaService(
      {
        enabled: true,
        providerPriority: ["ddgs"],
        autoFallback: false,
        rateLimitPerMinute: 100,
        ddgs: { enabled: true },
      },
      {
        providers: [ddgs],
        resolveHost: async () => undefined,
        fetchImpl: async (input) => {
          fetchCount += 1;
          const url = String(input);
          if (url.includes("wl-broken")) {
            return new Response("gone", { status: 404 });
          }
          return new Response(PNG_1X1, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        },
      },
    );

    const conv = "c2c:duo-wl";
    const q = "张元英和李瑞合照";
    const n = normalizeImageSearchQuery(q);
    assert.deepEqual(n.requiredEntities?.map((e) => e.id), [
      "jang-wonyoung",
      "ive-leeseo",
    ]);

    const first = await svc.findAndDownload(q, conv);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.notEqual(first.hit.id, "wl-solo");
    const sent = [first.hit.id];
    console.log(
      "wl stage1: sent=%s searches=%d fetchCount=%d",
      first.hit.id,
      searches,
      fetchCount,
    );

    const second = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.ok(!sent.includes(second.hit.id));
    assert.notEqual(second.hit.id, "wl-solo");
    sent.push(second.hit.id);
    console.log(
      "wl stage2: sent=%s searches=%d",
      second.hit.id,
      searches,
    );

    // Third should deliver an unseen valid duo (replenished), never solo / dup URL
    const third = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.ok(!sent.includes(third.hit.id));
    assert.notEqual(third.hit.id, "wl-solo");
    assert.notEqual(third.hit.id, "wl-dup");
    assert.ok(
      /Wonyoung|Leeseo|장원영|이현서|투샷|duo|together|two shot/i.test(
        third.hit.title ?? "",
      ),
    );
    sent.push(third.hit.id);
    console.log(
      "wl stage3: sent=%s searches=%d queryLens=%j",
      third.hit.id,
      searches,
      searchCalls,
    );
    assert.ok(searches >= 2, "must refresh with alternate queries");

    // Exhaustion after bounded strategy — no unbounded loops
    const searchesBefore = searches;
    const fourth = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(fourth.ok, false);
    if (!fourth.ok) {
      assert.match(fourth.error, /暂时没有其他|可用链接有限|没找到/);
    }
    const searchesAfter = searches;
    console.log(
      "wl exhaustion: searchesDelta=%d total=%d",
      searchesAfter - searchesBefore,
      searchesAfter,
    );
    assert.ok(
      searchesAfter - searchesBefore <= 4,
      `unbounded provider calls: delta=${searchesAfter - searchesBefore}`,
    );

    // Failed download must not silently "consume" a valid candidate as success
    assert.ok(!sent.includes("wl-broken"));
  });

  it("冬柚 resolves to Karina+Winter duo with multilingual queries", () => {
    const n = normalizeImageSearchQuery("冬柚");
    assert.equal(n.entity, undefined);
    assert.equal(n.photoType, "duo");
    assert.equal(n.requireStrongEvidence, true);
    assert.deepEqual(n.requiredEntities?.map((e) => e.id), [
      "aespa-karina",
      "aespa-winter",
    ]);
    assert.ok(n.searchQueries.length >= 4, `queries=${n.searchQueries.length}`);
    assert.ok(
      n.searchQueries.some((q) => /Karina/i.test(q) && /Winter/i.test(q)),
      n.searchQueries.join(" | "),
    );
    assert.ok(n.searchQueries.some((q) => /카리나/.test(q) && /윈터/.test(q)));
    assert.ok(n.searchQueries.some((q) => /柳智敏/.test(q) && /金玟炡/.test(q)));
    // Parity with explicit full-name duo
    const explicit = normalizeImageSearchQuery("柳智敏和金玟炡合照");
    assert.deepEqual(explicit.requiredEntities?.map((e) => e.id), [
      "aespa-karina",
      "aespa-winter",
    ]);
    assert.equal(explicit.photoType, "duo");
  });

  it("冬柚 relevance rejects solos and accepts duo metadata", () => {
    const n = normalizeImageSearchQuery("冬柚");
    const opts = {
      subject: n.subject,
      requiredEntities: n.requiredEntities,
      photoType: n.photoType,
      requireStrongEvidence: true,
    } as const;
    const fixtures = [
      hit({
        id: "kw-solo",
        url: "https://cdn.example.com/kw-solo.jpg",
        title: "aespa Winter solo portrait",
      }),
      hit({
        id: "k-solo",
        url: "https://cdn.example.com/k-solo.jpg",
        title: "Karina aespa airport fashion",
      }),
      hit({
        id: "kw-duo1",
        url: "https://cdn.example.com/kw-duo1.jpg",
        title: "aespa Karina Winter duo photo",
      }),
      hit({
        id: "kw-duo2",
        url: "https://cdn.example.com/kw-duo2.jpg",
        title: "카리나 윈터 투샷",
      }),
      hit({
        id: "kw-ot4",
        url: "https://cdn.example.com/kw-ot4.jpg",
        title: "aespa four-member group photos Karina Winter Giselle Ningning",
      }),
    ];
    const ranked = listRelevantImages(fixtures, {
      ...opts,
      minWidth: 200,
      minHeight: 200,
    });
    const ids = ranked.map((r) => r.hit.id);
    assert.ok(ids.includes("kw-duo1"));
    assert.ok(ids.includes("kw-duo2"));
    assert.ok(!ids.includes("kw-solo"));
    assert.ok(!ids.includes("k-solo"));
    console.log(
      "dongyou relevance: raw=%d relevant=%d ids=%j",
      fixtures.length,
      ranked.length,
      ids,
    );
  });

  it("冬柚 再来一张 uses unseen duos then bounded refresh before exhaustion", async () => {
    const searchCalls: Array<{ queries: string[]; offsetHint: string }> = [];
    let wave = 0;
    const ddgs: ImageSearchProvider = {
      id: "ddgs",
      async search(opts) {
        wave += 1;
        searchCalls.push({
          queries: [...opts.queries],
          offsetHint: opts.queries[0] ?? "",
        });
        if (wave === 1) {
          return [
            hit({
              id: "dy-solo",
              url: "https://cdn.example.com/dy-solo.jpg",
              title: "aespa Winter solo",
            }),
            hit({
              id: "dy1",
              url: "https://cdn.example.com/dy1.jpg",
              title: "aespa Karina Winter duo photo",
            }),
            hit({
              id: "dy2",
              url: "https://cdn.example.com/dy2.jpg",
              title: "Karina Winter together photo",
            }),
            hit({
              id: "dy-broken",
              url: "https://cdn.example.com/dy-broken.jpg",
              title: "카리나 윈터 투샷",
            }),
          ];
        }
        // Bounded refresh / page-2 alternate queries
        return [
          hit({
            id: "dy3",
            url: "https://cdn.example.com/dy3.jpg",
            title: "柳智敏 金玟炡 合照 aespa",
          }),
          hit({
            id: "dy4",
            url: "https://cdn.example.com/dy4.jpg",
            title: "aespa Karina Winter two shot",
          }),
        ];
      },
    };

    const svc = new ImageMediaService(
      {
        enabled: true,
        providerPriority: ["ddgs"],
        autoFallback: false,
        rateLimitPerMinute: 100,
        ddgs: { enabled: true },
      },
      {
        providers: [ddgs],
        resolveHost: async () => undefined,
        fetchImpl: async (input) => {
          if (String(input).includes("dy-broken")) {
            return new Response("gone", { status: 404 });
          }
          return new Response(PNG_1X1, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        },
      },
    );

    const conv = "c2c:dongyou";
    const intent = parseImageIntent("来张冬柚的");
    assert.equal(intent.kind, "search");
    const q = intent.kind === "search" ? intent.query : "冬柚";
    assert.equal(q, "冬柚");

    const n0 = normalizeImageSearchQuery(q);
    assert.deepEqual(n0.requiredEntities?.map((e) => e.id), [
      "aespa-karina",
      "aespa-winter",
    ]);

    const first = await svc.findAndDownload(q, conv);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.notEqual(first.hit.id, "dy-solo");
    const sent = [first.hit.id];
    console.log(
      "dongyou stage1: sent=%s searches=%d firstQuery=%s",
      first.hit.id,
      searchCalls.length,
      searchCalls[0]?.offsetHint,
    );

    const second = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.ok(!sent.includes(second.hit.id));
    assert.notEqual(second.hit.id, "dy-solo");
    // Constraint must still be duo on follow-up
    assert.deepEqual(
      normalizeImageSearchQuery(q).requiredEntities?.map((e) => e.id),
      ["aespa-karina", "aespa-winter"],
    );
    sent.push(second.hit.id);
    console.log("dongyou stage2: sent=%s searches=%d", second.hit.id, searchCalls.length);

    const third = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.ok(!sent.includes(third.hit.id));
    assert.ok(
      /Karina|Winter|카리나|윈터|柳智敏|金玟炡/i.test(third.hit.title ?? ""),
    );
    sent.push(third.hit.id);
    console.log(
      "dongyou stage3: sent=%s searches=%d (refresh expected)",
      third.hit.id,
      searchCalls.length,
    );
    assert.ok(searchCalls.length >= 2, "bounded refresh must run");
    assert.ok(
      searchCalls.some((c) => c.queries.length >= 3),
      "multi query variants required",
    );

    const fourth = await svc.findAndDownload(q, conv, { preferDifferent: true });
    if (fourth.ok) {
      assert.ok(!sent.includes(fourth.hit.id));
      sent.push(fourth.hit.id);
      console.log("dongyou stage4: sent=%s", fourth.hit.id);
    }

    const searchesBefore = searchCalls.length;
    const exhausted = await svc.findAndDownload(q, conv, {
      preferDifferent: true,
    });
    // After available unseen valid candidates + bounded refresh → honest exhaustion
    if (!exhausted.ok) {
      assert.match(exhausted.error, /暂时没有其他|没找到|可用链接有限|链接失效/);
      assert.match(exhausted.error, /柳智敏|金玟炡|Karina|Winter|冬柚/);
    }
    console.log(
      "dongyou exhaustion: ok=%s searchesDelta=%d totalSent=%d totalSearches=%d",
      exhausted.ok,
      searchCalls.length - searchesBefore,
      sent.length,
      searchCalls.length,
    );
    assert.ok(
      searchCalls.length - searchesBefore <= 4,
      "exhaustion must stay bounded",
    );
    assert.ok(sent.length >= 3, `expected >=3 unique sends, got ${sent.length}`);
    assert.equal(new Set(sent).size, sent.length, "no duplicate sends");
  });

  it("does not silently resend a remembered URL on 换一张", async () => {
    const ddgs: ImageSearchProvider = {
      id: "ddgs",
      async search() {
        return [
          YOUYUAN_FIXTURES.find((h) => h.id === "duo1")!,
          YOUYUAN_FIXTURES.find((h) => h.id === "duo2")!,
        ];
      },
    };
    const svc = new ImageMediaService(
      {
        enabled: true,
        providerPriority: ["ddgs"],
        autoFallback: false,
        rateLimitPerMinute: 100,
      },
      {
        providers: [ddgs],
        resolveHost: async () => undefined,
        fetchImpl: async () =>
          new Response(PNG_1X1, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      },
    );
    const conv = "c2c:duo-nosilent";
    rememberSentImage(conv, "duo1");
    const out = await svc.findAndDownload("宥元", conv, {
      preferDifferent: true,
    });
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.hit.id, "duo2");
  });
});
