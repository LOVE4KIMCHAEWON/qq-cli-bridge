import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  clearDeadImages, clearImageSearchCache, clearRecentlySent, ImageMediaService,
  isDeadImage, listRelevantImages, mapDdgsResult, normalizeImageSearchQuery,
  normalizeSentImageUrl, recentlySentIds, recentlySentUrls, rememberDeadImage, rememberSentImage,
} from "../src/media/index.js";

const url = "https://cdn.example.com/very/long/shared/prefix/Photo.jpg?asset=A&width=100";
const mapped = (image = url, index = 0) => mapDdgsResult({ image, title: "Kim Chaewon LE SSERAFIM", width: 1000, height: 1200 }, index)!;
const legacyId = (image: string, index: number) => `ddgs:${Buffer.from(image).toString("base64url").slice(0, 24)}:${index}`;

describe("stable complete-URL DDGS identities", () => {
  beforeEach(() => { clearDeadImages(); clearImageSearchCache(); clearRecentlySent(); });

  it("distinguishes long-prefix URLs that collided under the legacy ID", () => {
    const other = url.replace("Photo.jpg", "Other.jpg");
    assert.equal(legacyId(url, 0), legacyId(other, 0));
    assert.notEqual(mapped(url).id, mapped(other).id);
    assert.match(mapped().id, /^ddgs:[a-f0-9]{64}$/);
    assert.equal(mapped().id, `ddgs:${createHash("sha256").update(new URL(url).href).digest("hex")}`);
  });

  it("is stable across result indices, whitespace and safe URL canonicalization", () => {
    assert.equal(mapped(url, 0).id, mapped(url, 37).id);
    assert.equal(mapped(`  ${url}  `).id, mapped().id);
    assert.equal(mapped(url.replace("https://cdn.example.com", "https://CDN.EXAMPLE.COM:443") + "#preview").id, mapped().id);
  });

  it("retains case-sensitive paths, query values, asset and resize parameters", () => {
    for (const other of [url.replace("Photo", "photo"), url.replace("asset=A", "asset=a"), url.replace("width=100", "width=200"), url.replace("asset=A&width=100", "width=100&asset=A"), `${url}&version=2`]) {
      assert.notEqual(mapped(other).id, mapped().id, other);
    }
  });

  it("keeps legacy sent history effective through the existing URL exclusion", () => {
    const conversation = "group:legacy-history";
    rememberSentImage(conversation, legacyId(url, 4), url);
    const result = listRelevantImages([mapped()], {
      ...normalizeImageSearchQuery("金采源"), minWidth: 1, minHeight: 1,
      excludeIds: recentlySentIds(conversation), excludeUrls: recentlySentUrls(conversation), normalizeUrl: normalizeSentImageUrl,
    });
    assert.equal(result.length, 0);
    assert.ok(recentlySentIds(conversation).has(legacyId(url, 4)));
  });

  it("cannot reconstruct a full URL from an old ID-only record", () => {
    const old = legacyId(url, 0);
    rememberSentImage("group:id-only", old);
    rememberDeadImage({ id: old });
    assert.equal(recentlySentIds("group:id-only").has(mapped().id), false);
    assert.equal(isDeadImage({ id: mapped().id, url }), false);
    // Never alias colliding legacy prefixes onto an unrelated complete URL.
    assert.equal(isDeadImage({ id: mapped(url.replace("Photo", "Other")).id }), false);
  });

  it("keeps legacy dead-image URL tracking effective without unsafe ID aliases", async () => {
    const dead = mapped();
    rememberDeadImage({ id: legacyId(url, 3), url });
    assert.equal(isDeadImage({ id: dead.id, url: dead.url }), true);
    const good = mapped(url.replace("Photo.jpg", "Good.jpg"));
    assert.equal(isDeadImage({ id: good.id, url: good.url }), false);
    const downloaded: string[] = [];
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const service = new ImageMediaService(
      { enabled: true, providerPriority: ["ddgs"], autoFallback: false },
      { providers: [{ id: "ddgs", async search() { return [dead, good]; } }], resolveHost: async () => undefined,
        fetchImpl: async (input) => { downloaded.push(String(input)); return new Response(png, { headers: { "content-type": "image/png" } }); } },
    );
    const result = await service.findAndDownload("金采源", "group:legacy-dead");
    assert.equal(result.ok, true);
    assert.deepEqual(downloaded, [good.url]);
  });
});
