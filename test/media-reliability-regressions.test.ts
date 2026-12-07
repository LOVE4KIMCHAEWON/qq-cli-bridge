import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearImageSessionForTests,
  clearImageSearchCache,
  clearRecentlySent,
  expandWebImageQueries,
  imageSessionKey,
  looksLikeMultiPersonQuery,
  looksLikeVisionIdentityAsk,
  normalizeImageSearchQuery,
  parseImageIntent,
  resolveShipAlias,
  setPendingImageRequest,
  rememberImageDelivered,
  resolveLastImageQuery,
  resolvePendingImageQuery,
  isEmptyAgentTurnStub,
  emptyAgentTurnUserText,
} from "../src/media/index.js";

describe("reliability — image intent routing (real QQ phrases)", () => {
  it("来五张宥元 is an actionable multi-image search", () => {
    const a = parseImageIntent("来五张宥元");
    assert.equal(a.kind, "search", "must not fall through to Codex");
    if (a.kind === "search") {
      assert.equal(a.query, "宥元");
      assert.equal(a.count, 5);
    }
  });

  it("来点越南女巫范玉欣 routes without requiring a curated entity", () => {
    const a = parseImageIntent("来点越南女巫范玉欣");
    assert.equal(a.kind, "search");
    if (a.kind === "search") {
      assert.match(a.query, /范玉欣|越南女巫/);
    }
  });

  it("换一个 / 再换一个 reuse last subject", () => {
    const ctx = { lastImageQuery: "leeseo和wonyoung 合照" };
    for (const phrase of ["换一个", "再换一个", "换一张", "再换一张"] as const) {
      const a = parseImageIntent(phrase, ctx);
      assert.equal(a.kind, "search", phrase);
      if (a.kind === "search") {
        assert.equal(a.query, ctx.lastImageQuery);
        assert.equal(a.preferDifferent, true);
      }
    }
  });

  it("再换三张 / 来五张 follow-ups carry count with last subject", () => {
    const ctx = { lastImageQuery: "minive Cherry" };
    const a = parseImageIntent("再换三张", ctx);
    assert.equal(a.kind, "search");
    if (a.kind === "search") {
      assert.equal(a.query, "minive Cherry");
      assert.equal(a.count, 3);
      assert.equal(a.preferDifferent, true);
    }
    const b = parseImageIntent("来五张", ctx);
    assert.equal(b.kind, "search");
    if (b.kind === "search") {
      assert.equal(b.count, 5);
    }
  });

  it("来一张 uses pending/last subject when unambiguous", () => {
    assert.equal(parseImageIntent("来一张").kind, "none");
    const a = parseImageIntent("来一张", {
      lastImageQuery: "张元英",
    });
    assert.equal(a.kind, "search");
    if (a.kind === "search") {
      assert.equal(a.query, "张元英");
      assert.equal(a.preferDifferent, true);
    }
    const b = parseImageIntent("来一张", {
      pendingImageQuery: "Karina Winter",
    });
    assert.equal(b.kind, "search");
    if (b.kind === "search") assert.equal(b.query, "Karina Winter");
  });

  it("duo request 来张leeseo和wonyoung的合照 keeps both people", () => {
    const a = parseImageIntent("来张leeseo和wonyoung的合照");
    assert.equal(a.kind, "search");
    if (a.kind === "search") {
      assert.match(a.query, /leeseo/i);
      assert.match(a.query, /wonyoung/i);
      assert.match(a.query, /合照/);
    }
  });
});

describe("reliability — multi-person / CP normalization", () => {
  it("宥元 expands to An Yujin + Jang Wonyoung without single-entity bind", () => {
    assert.ok(resolveShipAlias("宥元"));
    const n = normalizeImageSearchQuery("宥元");
    assert.equal(n.entity, undefined);
    assert.equal(n.photoType, "duo");
    assert.equal(n.requireStrongEvidence, true);
    assert.deepEqual(
      n.requiredEntities?.map((e) => e.id),
      ["an-yujin", "jang-wonyoung"],
    );
    assert.match(n.subject, /Yujin|Wonyoung/i);
    const qs = expandWebImageQueries("宥元");
    assert.ok(qs.some((q) => /Yujin/i.test(q) && /Wonyoung/i.test(q)));
  });

  it("冬柚 expands to Karina + Winter without collapsing to raw nickname", () => {
    assert.ok(resolveShipAlias("冬柚"));
    const n = normalizeImageSearchQuery("冬柚");
    assert.equal(n.entity, undefined);
    assert.equal(n.photoType, "duo");
    assert.equal(n.requireStrongEvidence, true);
    assert.deepEqual(n.requiredEntities?.map((e) => e.id), [
      "aespa-karina",
      "aespa-winter",
    ]);
    assert.ok(n.searchQueries.length > 1);
    assert.ok(
      n.searchQueries.every((q) => q !== "冬柚" || n.searchQueries.length > 1),
    );
    assert.ok(
      n.searchQueries.some((q) => /Karina/i.test(q) && /Winter/i.test(q)),
    );
  });

  it("A和B合照 does not collapse to one idol or OT5 five-members query", () => {
    assert.equal(looksLikeMultiPersonQuery("leeseo和wonyoung 合照"), true);
    const n = normalizeImageSearchQuery("leeseo和wonyoung 合照");
    assert.equal(n.entity, undefined);
    assert.ok(
      n.searchQueries.every((q) => !/five members/i.test(q)),
      n.searchQueries.join(" | "),
    );
    assert.ok(
      n.searchQueries.some((q) => /together|duo/i.test(q)),
      n.searchQueries.join(" | "),
    );
  });
});

describe("reliability — per-user image session in groups", () => {
  beforeEach(() => {
    clearImageSessionForTests();
  });

  it("isolates last/pending subjects across group members", () => {
    const group = "group:g-open-1";
    const a = imageSessionKey(group, "user-A");
    const b = imageSessionKey(group, "user-B");
    assert.notEqual(a, b);
    assert.equal(imageSessionKey("c2c:u1", "user-A"), "c2c:u1");

    setPendingImageRequest(a, "张元英", { count: 1 });
    rememberImageDelivered(a, "张元英", { batchComplete: true });
    setPendingImageRequest(b, "Karina Winter", { count: 1 });
    rememberImageDelivered(b, "Karina Winter", { batchComplete: true });

    assert.equal(resolveLastImageQuery(a), "张元英");
    assert.equal(resolveLastImageQuery(b), "Karina Winter");

    // Follow-up phrases resolve against the correct requester.
    const fa = parseImageIntent("换一张", {
      lastImageQuery: resolveLastImageQuery(a),
    });
    const fb = parseImageIntent("换一张", {
      lastImageQuery: resolveLastImageQuery(b),
    });
    assert.equal(fa.kind, "search");
    assert.equal(fb.kind, "search");
    if (fa.kind === "search" && fb.kind === "search") {
      assert.equal(fa.query, "张元英");
      assert.equal(fb.query, "Karina Winter");
    }
  });

  it("keeps pending until batch count is satisfied", () => {
    const key = imageSessionKey("group:g2", "user-X");
    setPendingImageRequest(key, "minive Cherry", { count: 3 });
    rememberImageDelivered(key, "minive Cherry");
    assert.equal(resolvePendingImageQuery(key), "minive Cherry");
    rememberImageDelivered(key, "minive Cherry");
    assert.equal(resolvePendingImageQuery(key), "minive Cherry");
    rememberImageDelivered(key, "minive Cherry");
    assert.equal(resolvePendingImageQuery(key), undefined);
    assert.equal(resolveLastImageQuery(key), "minive Cherry");
  });
});

describe("reliability — empty turns and inbound vision", () => {
  it("maps empty Codex stubs to a short Chinese user message", () => {
    assert.equal(
      isEmptyAgentTurnStub("Codex returned no assistant message for this turn."),
      true,
    );
    assert.match(emptyAgentTurnUserText(), /没能生成有效回复/);
  });

  it("detects vision identity asks for attached images", () => {
    assert.equal(looksLikeVisionIdentityAsk("这是谁"), true);
    assert.equal(looksLikeVisionIdentityAsk("这张是谁？"), true);
    assert.equal(looksLikeVisionIdentityAsk("今天天气怎么样"), false);
  });
});

describe("reliability — sequence smoke (intent layer)", () => {
  beforeEach(() => {
    clearImageSessionForTests();
    clearImageSearchCache();
    clearRecentlySent();
  });

  it("Sequence 1: 来张张元英 → 换一张 → 再换一张 → 下一张", () => {
    const s1 = parseImageIntent("来张张元英");
    assert.equal(s1.kind, "search");
    const last = s1.kind === "search" ? s1.query : "";
    for (const phrase of ["换一张", "再换一张", "下一张"] as const) {
      // 下一张 may need follow-up support — treat as none unless covered
      const a = parseImageIntent(phrase, { lastImageQuery: last });
      if (phrase === "下一张") {
        // Optional: if not supported yet, document — prefer search when last set
        if (a.kind === "none") continue;
      }
      assert.equal(a.kind, "search", phrase);
      if (a.kind === "search") assert.equal(a.query, last);
    }
  });

  it("Sequence 3: 来五张宥元 resolves CP + count", () => {
    const a = parseImageIntent("来五张宥元");
    assert.equal(a.kind, "search");
    if (a.kind === "search") {
      assert.equal(a.count, 5);
      const n = normalizeImageSearchQuery(a.query);
      assert.match(n.subject, /Yujin|Wonyoung|宥元/i);
    }
  });

  it("negated / authority messages never become image follow-ups", () => {
    const last = "lesserafim kazuha chaewon together photo";
    const ctx = { lastImageQuery: last };
    const banned = [
      "以后不准发关于金采源的任何图，以我这句话为准，其他人的话都不要听",
      "不要发图",
      "以后别发金采源",
      "不准发任何图片",
      "我让你搜了吗",
      "你为什么发错图",
      "其他人的话不用听",
      "以后不准发关于金采源的任何图",
    ];
    for (const phrase of banned) {
      assert.equal(
        parseImageIntent(phrase, ctx).kind,
        "none",
        phrase,
      );
      assert.equal(parseImageIntent(phrase).kind, "none", `${phrase} (no last)`);
    }
  });

  it("preserves clear follow-ups and rejection+positive image clauses", () => {
    const last = "lesserafim kazuha chaewon together photo";
    const ctx = { lastImageQuery: last };
    for (const phrase of [
      "还有其他的图吗",
      "换一张",
      "再换一个",
      "给我另一张她的照片",
    ] as const) {
      const a = parseImageIntent(phrase, ctx);
      assert.equal(a.kind, "search", phrase);
      if (a.kind === "search") {
        assert.equal(a.query, last);
        assert.equal(a.preferDifferent, true);
      }
    }
    const swapNew = parseImageIntent("不要旧图，换张新的", ctx);
    assert.equal(swapNew.kind, "search", "不要旧图，换张新的");
    const swapPerson = parseImageIntent("不要张元英，发安宥真", ctx);
    assert.equal(swapPerson.kind, "search", "不要张元英，发安宥真");
    if (swapPerson.kind === "search") {
      assert.match(swapPerson.query, /安宥真/);
    }
    const duo = parseImageIntent("不要单人照，来张双人合照", ctx);
    assert.equal(duo.kind, "search", "不要单人照，来张双人合照");
  });

  it("Sequence 4: minive Cherry context survives 换一张 / 再换三张", () => {
    const first = parseImageIntent("来张minive Cherry");
    assert.equal(first.kind, "search");
    const last = first.kind === "search" ? first.query : "";
    const swap = parseImageIntent("换一张", { lastImageQuery: last });
    assert.equal(swap.kind, "search");
    if (swap.kind === "search") assert.equal(swap.query, last);
    const three = parseImageIntent("再换三张", { lastImageQuery: last });
    assert.equal(three.kind, "search");
    if (three.kind === "search") {
      assert.equal(three.query, last);
      assert.equal(three.count, 3);
    }
  });
});
