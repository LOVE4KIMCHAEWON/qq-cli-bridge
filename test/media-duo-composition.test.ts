import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assessImageRelevance, clearDeadImages, clearImageSearchCache, clearRecentlySent,
  ImageMediaService, mapDdgsResult, normalizeImageSearchQuery, parseImageIntent,
} from "../src/media/index.js";
import type { ImageSearchHit } from "../src/media/types.js";

const query = "金采源和宫胁咲良 合照";
const duo = normalizeImageSearchQuery(query);
const candidate = (title: string, extra: Partial<ImageSearchHit> = {}): ImageSearchHit => ({
  id: "fixture", provider: "ddgs", url: "https://cdn.example.com/asset.jpg",
  width: 1000, height: 1200, title, ...extra,
});

describe("duo composition gate rollback", () => {
  for (const title of [
    "Kim Chaewon 宫胁咲良",
    "金采源 宫胁咲良",
    "Kim Chaewon 宫胁咲良 together",
    "宫胁咲良金采源签约HYBE旗下 将加入公司首个女团",
    "金采源跳槽HYBE的原因公开，LESSERAFIM多亏了她和宫胁咲良",
    "Kim Chaewon 宫胁咲良 relationship discussion",
    "Kim Chaewon 宫胁咲良 duo photo",
  ]) {
    it(`accepts both participants without requiring composition cues: ${title}`, () => {
      assert.equal(assessImageRelevance(candidate(title), duo).strong, true);
    });
  }

  for (const [request, title] of [
    ["来张chaewon和sakura的", "Chaewon Sakura"],
    ["来张金采源和宫胁咲良的合照", "金采源 宫胁咲良"],
  ] as const) {
    it(`preserves normalization and five follow-ups: ${request}`, () => {
      let intent = parseImageIntent(request);
      assert.equal(intent.kind, "search");
      if (intent.kind !== "search") return;
      const initial = normalizeImageSearchQuery(intent.query);
      assert.equal(initial.entity, undefined);
      assert.equal(initial.photoType, "duo");
      assert.equal(initial.requireStrongEvidence, true);
      assert.deepEqual(initial.requiredEntities?.map((e) => e.id), ["kim-chaewon", "miyawaki-sakura"]);
      assert.equal(initial.requiredNameParts, undefined);
      assert.equal(assessImageRelevance(candidate(title), initial).strong, true);
      for (let i = 0; i < 5; i++) {
        intent = parseImageIntent("再来一张", { lastImageQuery: intent.query });
        assert.equal(intent.kind, "search");
        if (intent.kind !== "search") return;
        assert.equal(intent.preferDifferent, true);
        assert.deepEqual(normalizeImageSearchQuery(intent.query), initial);
      }
    });
  }

  it("still rejects missing participants and the earlier explicit full-group cues", () => {
    for (const title of [
      "Kim Chaewon duo photo", "宫胁咲良 duo photo",
      "金采源 宫胁咲良 全员合照", "Kim Chaewon 宫胁咲良 five-member group photo",
    ]) {
      assert.equal(assessImageRelevance(candidate(title), duo).strong, false, title);
    }
    const unknown = normalizeImageSearchQuery("Aria Nova together photo");
    assert.equal(assessImageRelevance(candidate("Aria Nova"), unknown).strong, true);
    assert.equal(assessImageRelevance(candidate("Aria"), unknown).strong, false);
  });

  it("retains the earlier Chinese full-name evidence after catalog resolution", () => {
    const title = "Kim Chaewon LE SSERAFIM";
    assert.equal(assessImageRelevance(candidate(title, { description: "宫胁咲良" }), duo).strong, true);
    assert.equal(assessImageRelevance(candidate(title, { foreignLandingUrl: "https://example.com/宫胁咲良" }), duo).strong, true);
  });

  it("accepts allied language aliases while still requiring evidence of both people", () => {
    for (const labels of ["金采源 + 宫胁咲良", "Chaewon + Sakura", "Kim Chaewon + Miyawaki Sakura",
      "LE SSERAFIM Chaewon Sakura", "김채원 + 사쿠라"]) {
      const input = normalizeImageSearchQuery(labels);
      assert.deepEqual(input.requiredEntities?.map((entity) => entity.id), ["kim-chaewon", "miyawaki-sakura"]);
      assert.equal(input.requireStrongEvidence, true);
      assert.equal(assessImageRelevance(candidate(labels), duo).strong, true, labels);
    }
    for (const title of ["Kim Chaewon solo at the mini fanmeet", "Miyawaki Sakura solo", "김채원 르세라핌", "Chaewon Sakurako together"]) {
      assert.equal(assessImageRelevance(candidate(title), duo).strong, false, title);
    }
    assert.equal(normalizeImageSearchQuery("sakura flowers").entity, undefined);
    assert.deepEqual(duo.searchQueries.slice(0, 5), [
      "金采源和宫胁咲良 合照", "Chaewon Sakura", "Kim Chaewon Miyawaki Sakura", "LE SSERAFIM Chaewon Sakura", "김채원 사쿠라",
    ]);
  });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("duo follow-ups after composition rollback", () => {
  // The test runner isolates these maps and its data directory from production.
  beforeEach(() => { clearDeadImages(); clearImageSearchCache(); clearRecentlySent(); });

  it("downloads five name-matching news results, then exhausts without resending", async () => {
    const downloaded: string[] = [];
    let searches = 0;
    const hits = Array.from({ length: 5 }, (_, i) => mapDdgsResult({
      title: "宫胁咲良金采源签约HYBE旗下 将加入公司首个女团",
      image: `https://cdn.example.com/shared/long/prefix/pair${i}.png`, width: 1000, height: 1200,
    }, i)!);
    const missing = candidate("Kim Chaewon LE SSERAFIM", { id: "missing", url: "https://cdn.example.com/missing.png" });
    const service = new ImageMediaService(
      { enabled: true, providerPriority: ["ddgs"], autoFallback: false, rateLimitPerMinute: 100 },
      { providers: [{ id: "ddgs", async search() { searches++; return [missing, ...hits]; } }],
        resolveHost: async () => undefined,
        fetchImpl: async (url) => { downloaded.push(String(url)); return new Response(PNG, { headers: { "content-type": "image/png" } }); } },
    );
    let current = query;
    for (let i = 0; i < 6; i++) {
      if (i > 0) {
        const follow = parseImageIntent("再来一张", { lastImageQuery: current });
        assert.equal(follow.kind, "search");
        if (follow.kind === "search") current = follow.query;
      }
      assert.deepEqual(normalizeImageSearchQuery(current), duo);
      const result = await service.findAndDownload(current, "group:rollback-duo", { preferDifferent: i > 0 });
      assert.equal(result.ok, i < 5);
      if (!result.ok) assert.match(result.error, /暂时没有其他|没找到能确认/);
    }
    assert.equal(downloaded.length, 5);
    assert.equal(new Set(downloaded).size, 5);
    assert.ok(downloaded.every((url) => !url.includes("missing")));
    assert.ok(searches <= 8);
  });
});
