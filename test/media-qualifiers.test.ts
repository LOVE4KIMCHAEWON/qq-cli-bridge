import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { normalizeImageSearchQuery } from "../src/media/entities.js";
import { parseImageIntent } from "../src/media/intent.js";
import { assessImageRelevance } from "../src/media/relevance.js";
import { DdgsImageProvider, mapDdgsResult } from "../src/media/providers/ddgs.js";
import { clearImageSearchCache, clearRecentlySent, ImageMediaService } from "../src/media/index.js";

const recentDisney = "张元英最近在香港迪士尼拍";
const disney = "张元英在香港迪士尼拍";
const concert = {
  title: "250504 IVE JANG WONYOUNG || IVE LIV GOLF Korea Concert",
  image: "https://images.example.com/concert.png",
  url: "https://example.com/images/IVE-Jang-Wonyoung-Korea-Concert",
};
const park = {
  title: "Jang Wonyoung at Hong Kong Disneyland",
  image: "https://images.example.com/park.png",
  url: "https://example.com/published/2026-11-19/park",
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function fixture(rows = [concert, park], nextPageRows = rows) {
  const queries: string[] = [];
  const pages: number[] = [];
  const downloads: string[] = [];
  const provider = new DdgsImageProvider({
    async runScript(query, _max, _timeout, page) {
      queries.push(query);
      pages.push(page);
      return { ok: true, results: page === 2 ? nextPageRows : rows };
    },
  });
  const service = new ImageMediaService(
    { enabled: true, rateLimitPerMinute: 100 },
    {
      providers: [provider],
      resolveHost: async () => undefined,
      fetchImpl: async (input) => {
        downloads.push(String(input));
        return new Response(png, { headers: { "content-type": "image/png" } });
      },
    },
  );
  return { service, queries, pages, downloads };
}

describe("explicit DDGS image qualifiers", () => {
  beforeEach(() => {
    clearImageSearchCache();
    clearRecentlySent();
  });

  it("executes verified concise location variants before the longer qualified wording", async () => {
    const intent = parseImageIntent("来张张元英最近在香港迪士尼拍的照片");
    assert.deepEqual(intent, { kind: "search", query: recentDisney });
    const normalized = normalizeImageSearchQuery(recentDisney);
    assert.equal(normalized.entity?.id, "jang-wonyoung");
    assert.equal(normalized.photoType, "solo");
    assert.deepEqual(normalized.qualifiers, { setting: "香港迪士尼", time: "最近" });
    assert.deepEqual(normalized.searchQueries, [
      "张元英 香港迪士尼", "Jang Wonyoung Hong Kong Disneyland",
      recentDisney, "Jang Wonyoung IVE Hong Kong Disneyland recent photo",
    ]);
    const { service, queries, downloads } = fixture();
    const result = await service.findAndDownload(recentDisney, "c2c:recent-disney");
    assert.deepEqual(queries, normalized.searchQueries.slice(0, 2));
    assert.ok(result.ok);
    assert.equal(result.captureTimeUnverified, true);
    assert.deepEqual(downloads, [park.image]);
  });

  it("rejects the Korea concert for Disneyland but retains permissive identity-only search", async () => {
    const { service, downloads } = fixture([concert]);
    const failed = await service.findAndDownload(disney, "c2c:wrong-venue");
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.error, /香港迪士尼/);
    assert.deepEqual(downloads, []);
    const recent = await service.findAndDownload(recentDisney, "c2c:wrong-recent-venue");
    assert.equal(recent.ok, false);
    if (!recent.ok) {
      assert.match(recent.error, /香港迪士尼/);
      assert.doesNotMatch(recent.error, /拍摄时间/);
    }
    assert.deepEqual(downloads, []);
    const ordinary = await service.findAndDownload("张元英", "c2c:ordinary-wonyoung");
    assert.equal(ordinary.ok, true);
    assert.deepEqual(downloads, [concert.image]);
    assert.equal(normalizeImageSearchQuery("Jang Wonyoung in a blue dress").qualifiers, undefined);
  });

  it("requires venue evidence in descriptive fields and rejects explicit contradictions", () => {
    const opts = normalizeImageSearchQuery(disney);
    assert.equal(assessImageRelevance(mapDdgsResult(park, 0)!, opts).strong, true);
    const misleadingUrl = mapDdgsResult({ ...concert, url: "https://example.com/?q=Hong-Kong-Disneyland" }, 0)!;
    assert.deepEqual(assessImageRelevance(misleadingUrl, opts).reasons, ["reject:setting-unverified"]);
    const negated = mapDdgsResult({ ...park, title: "Jang Wonyoung was not at Hong Kong Disneyland" }, 0)!;
    assert.equal(assessImageRelevance(negated, opts).strong, false);
    const otherDisney = mapDdgsResult({ ...park, title: "Jang Wonyoung at Tokyo Disneyland" }, 0)!;
    assert.equal(assessImageRelevance(otherDisney, opts).strong, false);
  });

  it("treats named Hong Kong park aliases equivalently without accepting other parks", () => {
    const aliases = ["香港迪士尼", "香港迪士尼乐园", "Hong Kong Disneyland", "HK Disneyland", "홍콩 디즈니랜드"];
    for (const location of aliases) {
      for (const input of [`张元英在${location}拍`, `张元英 ${location}`]) {
        const normalized = normalizeImageSearchQuery(input);
        assert.equal(normalized.qualifiers?.setting, location, input);
        for (const alias of aliases) {
          assert.equal(assessImageRelevance(mapDdgsResult({ ...park, title: `Jang Wonyoung at ${alias}` }, 0)!, normalized).strong,
            true, `${location} versus ${alias}`);
        }
        for (const otherPark of ["Tokyo Disneyland", "上海迪士尼乐园", "Disneyland", "도쿄 디즈니랜드"]) {
          assert.equal(assessImageRelevance(mapDdgsResult({ ...park, title: `Jang Wonyoung at ${otherPark}` }, 0)!, normalized).strong,
            false, otherPark);
        }
      }
      assert.equal(normalizeImageSearchQuery(`Jang Wonyoung at ${location}`).searchQueries[0], "张元英 香港迪士尼");
    }
  });

  it("recovers a location-evidenced result that was unavailable in both long variants", async () => {
    const queries: string[] = [];
    const downloads: string[] = [];
    const provider = new DdgsImageProvider({
      async runScript(query) {
        queries.push(query);
        return { ok: true, results: query === "张元英 香港迪士尼" ? [park] : [concert] };
      },
    });
    const service = new ImageMediaService({ enabled: true }, {
      providers: [provider], resolveHost: async () => {},
      fetchImpl: async (input) => {
        downloads.push(String(input));
        return new Response(png, { headers: { "content-type": "image/png" } });
      },
    });
    const result = await service.findAndDownload(recentDisney, "c2c:concise-disney");
    assert.ok(result.ok);
    assert.equal(result.captureTimeUnverified, true);
    assert.deepEqual(queries, ["张元英 香港迪士尼", "Jang Wonyoung Hong Kong Disneyland"]);
    assert.deepEqual(downloads, [park.image]);
  });

  it("does not interpret headline date codes or publication paths as capture dates", () => {
    const dateClaim = mapDdgsResult({ ...park, title: "261119 Jang Wonyoung at Hong Kong Disneyland" }, 0)!;
    const soft = assessImageRelevance(dateClaim, normalizeImageSearchQuery(recentDisney));
    assert.equal(soft.strong, true);
    assert.ok(soft.reasons.includes("capture-time-unverified"));
    const precise = normalizeImageSearchQuery("Jang Wonyoung at Hong Kong Disneyland yesterday");
    assert.deepEqual(precise.qualifiers, { setting: "Hong Kong Disneyland", time: "yesterday" });
    assert.deepEqual(assessImageRelevance(dateClaim, precise).reasons, ["reject:capture-time-unverified"]);
    assert.equal(assessImageRelevance(dateClaim, normalizeImageSearchQuery("张元英最近")).strong, false);
  });

  it("keeps Disneyland and recency on both natural replacement phrases", () => {
    for (const followUp of ["再来一张", "换一张"]) {
      const intent = parseImageIntent(followUp, { lastImageQuery: recentDisney });
      assert.deepEqual(intent, { kind: "search", query: recentDisney, preferDifferent: true });
      if (intent.kind !== "search") return assert.fail("follow-up intent missing");
      assert.deepEqual(normalizeImageSearchQuery(intent.query).qualifiers, { setting: "香港迪士尼", time: "最近" });
    }
  });

  it("preserves event and participant constraints through repeated 再来一张 searches and DDGS refreshes", async () => {
    const original = parseImageIntent("来张张元英和安宥真出席巴黎时装周的合照");
    assert.equal(original.kind, "search");
    if (original.kind !== "search") return assert.fail("explicit image intent missing");
    const subject = original.query;
    const normalized = normalizeImageSearchQuery(subject);
    assert.deepEqual(normalized.requiredEntities?.map((entity) => entity.id), ["jang-wonyoung", "an-yujin"]);
    assert.equal(normalized.qualifiers?.setting, "巴黎时装周");
    const qualified = { ...park, title: "张元英和安宥真 巴黎时装周", image: "https://images.example.com/fashion.png" };
    const missingPerson = mapDdgsResult({ ...qualified, title: "张元英 巴黎时装周" }, 0)!;
    assert.equal(assessImageRelevance(missingPerson, normalized).strong, false);
    const nextPage = { ...qualified, image: "https://images.example.com/fashion-page-2.png" };
    const { service, queries, pages, downloads } = fixture([concert, qualified], [concert, nextPage]);
    const conversation = "c2c:qualified-follow-up";
    assert.equal((await service.findAndDownload(subject, conversation)).ok, true);
    for (let i = 0; i < 2; i++) {
      const intent = parseImageIntent("再来一张", { lastImageQuery: normalized.subject });
      assert.deepEqual(intent, { kind: "search", query: subject, preferDifferent: true });
      if (intent.kind !== "search") return assert.fail("follow-up intent missing");
      const result = await service.findAndDownload(intent.query, conversation, { preferDifferent: true });
      assert.equal(result.ok, i === 0);
    }
    assert.deepEqual(downloads, [qualified.image, nextPage.image]);
    assert.deepEqual(queries, [0, 1, 0, 2, 3, 1, 2, 3].map((index) => normalized.searchQueries[index]));
    assert.deepEqual(pages, [1, 1, 2, 1, 1, 2, 2, 2]);
  });
});
