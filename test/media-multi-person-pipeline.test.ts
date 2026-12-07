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
  return { provider: "ddgs", width: 900, height: 1200, ...partial };
}

const FOUR_CASES = [
  {
    name: "宥元",
    query: "宥元",
    ids: ["an-yujin", "jang-wonyoung"],
  },
  {
    name: "张元英和李瑞合照",
    query: "张元英和李瑞合照",
    ids: ["jang-wonyoung", "ive-leeseo"],
  },
  {
    name: "冬柚",
    query: "冬柚",
    ids: ["aespa-karina", "aespa-winter"],
  },
  {
    name: "外园彩羽和李沅禧",
    query: "外园彩羽和李沅禧",
    ids: ["illit-iroha", "illit-wonhee"],
  },
] as const;

describe("multi-person pipeline — shared normalization for 4 recurring cases", () => {
  for (const c of FOUR_CASES) {
    it(`${c.name}: duo requiredEntities + multilingual query variants`, () => {
      const n = normalizeImageSearchQuery(c.query);
      assert.equal(n.entity, undefined, c.name);
      assert.equal(n.photoType, "duo", c.name);
      assert.equal(n.requireStrongEvidence, true, c.name);
      assert.deepEqual(
        n.requiredEntities?.map((e) => e.id),
        [...c.ids],
        c.name,
      );
      assert.ok(n.searchQueries.length >= 3, `${c.name}: ${n.searchQueries.length}`);
      assert.ok(
        n.searchQueries.some((q) => /duo|together|투샷|two shot|合照/i.test(q)),
        `${c.name}: ${n.searchQueries.join(" | ")}`,
      );
      console.log(
        "%s queries=%d first=%s",
        c.name,
        n.searchQueries.length,
        n.searchQueries[0],
      );
    });
  }

  it("traditional 外園彩羽 and Latin ILLIT Iroha Wonhee resolve the same duo", () => {
    for (const q of [
      "外園彩羽和李沅禧",
      "Iroha和Wonhee合照",
      "ILLIT Iroha Wonhee",
    ] as const) {
      const n = normalizeImageSearchQuery(q);
      assert.deepEqual(
        n.requiredEntities?.map((e) => e.id),
        ["illit-iroha", "illit-wonhee"],
        q,
      );
      assert.equal(n.photoType, "duo", q);
      assert.equal(n.entity, undefined, q);
    }
  });
});

describe("multi-person pipeline — multilingual title acceptance", () => {
  it("外园彩羽和李沅禧 accepts EN/KO/JA duo titles; rejects solo and OT5", () => {
    const n = normalizeImageSearchQuery("外园彩羽和李沅禧");
    const opts = {
      subject: n.subject,
      requiredEntities: n.requiredEntities,
      photoType: n.photoType,
      requireStrongEvidence: true,
    } as const;
    const fixtures = [
      hit({ id: "en", url: "https://cdn.example.com/en.jpg", title: "ILLIT Iroha Wonhee duo photo" }),
      hit({ id: "ko", url: "https://cdn.example.com/ko.jpg", title: "이로하 원희 투샷" }),
      hit({
        id: "ja",
        url: "https://cdn.example.com/ja.jpg",
        title: "アイリット イロハ ウォンヒ ツーショット",
      }),
      hit({
        id: "solo",
        url: "https://cdn.example.com/solo.jpg",
        title: "ILLIT Wonhee solo portrait",
      }),
      hit({
        id: "ot5",
        url: "https://cdn.example.com/ot5.jpg",
        title: "ILLIT five-member group Iroha Wonhee Yunah Minju Moka",
      }),
      hit({
        id: "wrong",
        url: "https://cdn.example.com/wrong.jpg",
        title: "ILLIT Iroha Moka duo",
      }),
    ];
    const decisions = Object.fromEntries(
      fixtures.map((h) => {
        const a = assessImageRelevance(h, opts);
        return [h.id, a.strong];
      }),
    );
    assert.equal(decisions.en, true);
    assert.equal(decisions.ko, true);
    assert.equal(decisions.ja, true);
    assert.equal(decisions.solo, false);
    assert.equal(decisions.ot5, false);
    assert.equal(decisions.wrong, false);
    const ranked = listRelevantImages(fixtures, {
      ...opts,
      minWidth: 100,
      minHeight: 100,
    });
    console.log(
      "iroha-wonhee: raw=%d relevant=%d",
      fixtures.length,
      ranked.length,
    );
    assert.equal(ranked.length, 3);
  });
});

describe("multi-person pipeline — follow-ups + exhaustion", () => {
  beforeEach(() => {
    clearImageSearchCache();
    clearRecentlySent();
    clearDeadImages();
  });

  it("外园彩羽和李沅禧: uses unseen duos before exhaustion; broken URLs skipped", async () => {
    let wave = 0;
    const searchCalls: string[][] = [];
    const ddgs: ImageSearchProvider = {
      id: "ddgs",
      async search(opts) {
        wave += 1;
        searchCalls.push([...opts.queries]);
        if (wave === 1) {
          return [
            hit({
              id: "iw-solo",
              url: "https://cdn.example.com/iw-solo.jpg",
              title: "ILLIT Wonhee solo",
            }),
            hit({
              id: "iw1",
              url: "https://cdn.example.com/iw1.jpg",
              title: "ILLIT Iroha Wonhee duo photo",
            }),
            hit({
              id: "iw-broken",
              url: "https://cdn.example.com/iw-broken.jpg",
              title: "이로하 원희 투샷",
            }),
            hit({
              id: "iw2",
              url: "https://cdn.example.com/iw2.jpg",
              title: "Iroha Wonhee together photo ILLIT",
            }),
          ];
        }
        return [
          hit({
            id: "iw3",
            url: "https://cdn.example.com/iw3.jpg",
            title: "イロハ ウォンヒ ツーショット",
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
      },
      {
        providers: [ddgs],
        resolveHost: async () => undefined,
        fetchImpl: async (input) => {
          if (String(input).includes("iw-broken")) {
            return new Response("gone", { status: 404 });
          }
          return new Response(PNG_1X1, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        },
      },
    );

    const conv = "c2c:iroha-wonhee";
    const intent = parseImageIntent("来张外园彩羽和李沅禧");
    assert.equal(intent.kind, "search");
    const q =
      intent.kind === "search" ? intent.query : "外园彩羽和李沅禧";

    const first = await svc.findAndDownload(q, conv);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.notEqual(first.hit.id, "iw-solo");
    const sent = [first.hit.id];
    console.log("iw stage1 sent=%s searches=%d", first.hit.id, searchCalls.length);

    const second = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.ok(!sent.includes(second.hit.id));
    sent.push(second.hit.id);
    // Constraint persists
    assert.deepEqual(
      normalizeImageSearchQuery(q).requiredEntities?.map((e) => e.id),
      ["illit-iroha", "illit-wonhee"],
    );
    console.log("iw stage2 sent=%s searches=%d", second.hit.id, searchCalls.length);

    const third = await svc.findAndDownload(q, conv, { preferDifferent: true });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.ok(!sent.includes(third.hit.id));
    sent.push(third.hit.id);
    console.log(
      "iw stage3 sent=%s searches=%d queries0=%s",
      third.hit.id,
      searchCalls.length,
      searchCalls[0]?.[0],
    );
    assert.ok(searchCalls.length >= 1);
    assert.ok(
      searchCalls.some((qs) =>
        qs.some((x) => /iroha/i.test(x) && /wonhee/i.test(x)),
      ),
    );

    const exhausted = await svc.findAndDownload(q, conv, {
      preferDifferent: true,
    });
    if (!exhausted.ok) {
      assert.match(exhausted.error, /暂时没有其他|没找到|可用链接有限|链接失效/);
    }
    assert.equal(new Set(sent).size, sent.length);
    assert.ok(!sent.includes("iw-broken"));
    assert.ok(!sent.includes("iw-solo"));
    console.log(
      "iw final: sent=%d searches=%d exhausted=%s",
      sent.length,
      searchCalls.length,
      !exhausted.ok,
    );
  });

  it("all four case intents parse and keep duo constraints on 再来一张", () => {
    for (const c of FOUR_CASES) {
      const a = parseImageIntent(
        c.name === "宥元" || c.name === "冬柚"
          ? `来张${c.query}`
          : `来张${c.query}`,
      );
      assert.equal(a.kind, "search", c.name);
      if (a.kind !== "search") continue;
      const follow = parseImageIntent("再来一张", {
        lastImageQuery: a.query,
      });
      assert.equal(follow.kind, "search", c.name);
      if (follow.kind === "search") {
        assert.equal(follow.preferDifferent, true, c.name);
        assert.equal(follow.query, a.query, c.name);
        const n = normalizeImageSearchQuery(follow.query);
        assert.equal(n.photoType, "duo", c.name);
        assert.ok((n.requiredEntities?.length ?? 0) >= 2, c.name);
      }
    }
  });
});
