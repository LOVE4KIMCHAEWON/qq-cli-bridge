import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { defaultConfig } from "../src/config/store.js";
import { clearImageSearchCache } from "../src/media/cache.js";
import { clearDeadImages, rememberDeadImage } from "../src/media/dead-urls.js";
import { downloadImageSafely, ImageDownloadError } from "../src/media/download.js";
import { normalizeImageSearchQuery } from "../src/media/entities.js";
import { blacklistImage, hashImageBytes } from "../src/media/image-blacklist.js";
import { DdgsImageProvider, mapDdgsResult, type DdgsScriptResponse } from "../src/media/providers/ddgs.js";
import { clearRecentlySent, rememberSentImage } from "../src/media/recent-sent.js";
import { ImageMediaService, resetImageMediaServiceForTests } from "../src/media/service.js";
import { logPath } from "../src/paths.js";

const subject = "金采源和宫胁咲良 合照";
const variants = normalizeImageSearchQuery(subject).searchQueries;
const imageTitle = "Kim Chaewon 宫胁咲良 LE SSERAFIM";
const basePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64",
);
const bytes = (url: string) => Buffer.concat([basePng, Buffer.from(url)]);
const row = (name: string, title = imageTitle) => ({ title, image: `https://ddgs-fixture.example/${name}.png` });
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ddgs-replenishment-test-"));
const oldDataDir = process.env.QQBRIDGE_DATA_DIR;
before(() => { process.env.QQBRIDGE_DATA_DIR = testDataDir; });
beforeEach(() => {
  clearImageSearchCache();
  clearRecentlySent();
  clearDeadImages();
});
after(() => {
  if (oldDataDir === undefined) delete process.env.QQBRIDGE_DATA_DIR;
  else process.env.QQBRIDGE_DATA_DIR = oldDataDir;
  assert.equal(path.dirname(fs.realpathSync(testDataDir)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

function fixture(
  fetchPage: (query: string, page: number) => DdgsScriptResponse | Promise<DdgsScriptResponse>,
  config: ConstructorParameters<typeof ImageMediaService>[0] = {},
  bytesForUrl = bytes,
  deadUrls = new Set<string>(),
) {
  const calls: Array<{ query: string; page: number; max: number }> = [];
  const downloads: string[] = [];
  const provider = new DdgsImageProvider({
    async runScript(query, max, _timeout, page) {
      calls.push({ query, page, max });
      return fetchPage(query, page);
    },
  });
  const service = new ImageMediaService({ rateLimitPerMinute: 100, ...config }, {
    providers: [provider],
    resolveHost: async () => {},
    fetchImpl: async (input) => {
      const url = String(input);
      downloads.push(url);
      if (deadUrls.has(url)) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(bytesForUrl(url)), { headers: { "content-type": "image/png" } });
    },
  });
  return { service, calls, downloads };
}

function diagnostics(event: string, requestId?: string) {
  return fs.readFileSync(logPath(), "utf8").split(/\r?\n/u).flatMap((line) => {
    const marker = ` ${event} `;
    if (!line.includes(marker)) return [];
    const data = JSON.parse(line.slice(line.indexOf(marker) + marker.length));
    return requestId === undefined || data.requestId === requestId ? [data] : [];
  });
}

function useRuntime(t: TestContext, service: ImageMediaService) {
  resetImageMediaServiceForTests(service);
  t.after(() => resetImageMediaServiceForTests());
  const runtime = new BridgeRuntime();
  const config = defaultConfig();
  config.allowlist.c2cMode = "open";
  const images: string[] = [];
  const replies: string[] = [];
  Object.assign(runtime, {
    config, reloadConfig() {},
    transport: {
      async sendImageBuffer(_target: unknown, buffer: Buffer, opts: { onReceipt?: (id: string, ref?: string) => void }) {
        images.push(hashImageBytes(buffer));
        opts.onReceipt?.(`receipt-${images.length}`, `ref-${images.length}`);
        return true;
      },
      async sendText(_target: unknown, text: string) { replies.push(text); return true; },
    },
  });
  const target = { scope: "c2c" as const, targetId: "replenishment-fixture", msgId: "inbound" };
  return { images, replies, send: (text: string, refs?: string[]) =>
    runtime.handleQqMessage(text, target, target.targetId, undefined, undefined, [], false, refs) };
}

describe("DDGS candidate-aware replenishment", () => {
  it("replays the 28 URL pool, seven QQ sends and one block, then sends a new page-two duo", async (t) => {
    const first = Array.from({ length: 16 }, (_, i) => row(`initial-a-${i}`, i < 2 ? imageTitle : "Kim Chaewon"));
    const next = Array.from({ length: 12 }, (_, i) => row(`initial-b-${i}`, i < 6 ? imageTitle : "宫胁咲良"));
    const blocked = next[5]!;
    const newPage = row("nov19-new-on-second-page");
    blacklistImage({ contentSha256: hashImageBytes(bytes(blocked.image)) });
    const fx = fixture((query, page) => {
      if (query === variants[0] && page === 1) return { ok: true, results: first };
      if (query === variants[1] && page === 1) return { ok: true, results: [...first.slice(0, 4), ...next] };
      assert.equal(query, variants[0]);
      assert.equal(page, 2);
      return { ok: true, results: [...first.slice(0, 15), newPage] };
    });
    const bridge = useRuntime(t, fx.service);
    const start = diagnosticsMaybe("media:ddgs_replenishment").length;
    await bridge.send("来张金采源和宫胁咲良合照");
    for (let i = 0; i < 6; i++) await bridge.send("再来一张");
    assert.equal(bridge.images.length, 7);
    assert.equal(fx.calls.length, 2, "healthy warm-cache requests should not call DDGS");
    assert.equal(fx.downloads.length, 7);
    const initial = diagnostics("media:ddgs_replenishment")[start];
    assert.equal(initial.providerCalls, 2);
    assert.equal(initial.providerRows, 32);
    assert.equal(initial.cachedCandidates, 28);
    assert.equal(initial.metadataRelevant, 8);

    await bridge.send("再来一张");
    assert.equal(bridge.images.length, 8);
    assert.equal(bridge.images.at(-1), hashImageBytes(bytes(newPage.image)));
    assert.deepEqual(fx.calls.map(({ query, page }) => [query, page]), [
      [variants[0], 1], [variants[1], 1], [variants[0], 2],
    ]);
    assert.deepEqual(fx.downloads.slice(-2), [blocked.image, newPage.image]);
    assert.deepEqual(bridge.replies, []);
    const final = diagnostics("media:ddgs_replenishment").at(-1);
    assert.equal(final.cachedCandidates, 29);
    assert.equal(final.metadataRelevant, 9);
    assert.equal(final.recentHistoryExclusions, 7);
    assert.equal(final.blacklistSkips, 1);
    assert.equal(final.selected, 1);
    assert.equal(final.remainingEligible, 0);
    assert.equal(final.stopReason, "candidate_ready");
    const sent = diagnostics("media:image_request_complete", final.requestId);
    assert.equal(sent[0].confirmedImageSends, 1);
  });

  it("advances on zero-send requests and bounds the cursor separately per requester", async () => {
    const fx = fixture(() => ({ ok: true, results: [row("solo-only", "Kim Chaewon")] }));
    for (let i = 0; i < 4; i++) {
      const result = await fx.service.findAndDownload(subject, "group:friends", {
        preferDifferent: true, context: { sessionKey: "group:friends:user:first", requestId: `empty-${i}` },
      });
      assert.equal(result.ok, false);
    }
    assert.equal(fx.calls.length, 12);
    assert.equal(new Set(fx.calls.map(({ query, page }) => JSON.stringify([query, page]))).size, 12);
    assert.equal(fx.downloads.length, 0);
    assert.equal(diagnostics("media:ddgs_replenishment", "empty-3")[0].stopReason, "cursor_exhausted");
    await fx.service.findAndDownload(subject, "group:friends", {
      context: { sessionKey: "group:friends:user:second", requestId: "distinct-user" },
    });
    assert.deepEqual(fx.calls.slice(12), fx.calls.slice(0, 4));
  });

  it("replays six explicit November 19 sends and two quoted blocks before recovering a multilingual candidate", async (t) => {
    const existingBlocks = [row("nov19-later-old-block-1"), row("nov19-later-old-block-2")];
    const dead = Array.from({ length: 4 }, (_, i) => row(`nov19-later-404-${i}`));
    const available = Array.from({ length: 6 }, (_, i) => row(`nov19-later-send-${i}`));
    const soloRows = (prefix: string, count: number) => Array.from({ length: count }, (_, i) =>
      row(`${prefix}-${i}`, i % 2 ? "Kim Chaewon solo" : "Miyawaki Sakura solo"));
    const first = [...existingBlocks, dead[0]!, ...available.slice(0, 4), ...soloRows("first-solo", 6)];
    const second = [dead[1]!, dead[2]!, available[4]!, dead[3]!, available[5]!, ...soloRows("second-solo", 6)];
    const alias = row("live-style-kpopping", "240229 LE SSERAFIM Chaewon & Sakura - Mini Fanmeet | kpopping");
    for (const block of existingBlocks) blacklistImage({ contentSha256: hashImageBytes(bytes(block.image)) });
    const fx = fixture((query, page) => {
      let rows;
      if (query === variants[0]) rows = page === 1 ? [...first, ...first.slice(0, 3)] : [...second, ...second.slice(0, 5)];
      else if (query === variants[1] && page === 1) rows = soloRows("rejected-replenishment", 16);
      else if (query === variants[2] && page === 1) rows = [alias, ...soloRows("alias-neighbors", 15)];
      else rows = [];
      return { ok: true, results: rows };
    }, {}, bytes, new Set(dead.map((item) => item.image)));
    const bridge = useRuntime(t, fx.service);
    const request = "来张金采源和宫胁咲良合照";
    for (let i = 1; i <= 6; i++) {
      await bridge.send(request);
      if (i === 2 || i === 5) await bridge.send("永久拉黑这张", [`ref-${i}`]);
    }
    assert.deepEqual(bridge.images, available.map((item) => hashImageBytes(bytes(item.image))));
    assert.equal(bridge.replies.filter((reply) => reply.includes("已加入黑名单")).length, 2);
    await bridge.send(request);
    assert.equal(bridge.images.length, 7);
    assert.equal(bridge.images.at(-1), hashImageBytes(bytes(alias.image)));
    const recovered = diagnostics("media:ddgs_replenishment").at(-1);
    assert.deepEqual([recovered.cachedCandidates, recovered.metadataRelevant, recovered.recentHistoryExclusions,
      recovered.deadImageExclusions, recovered.recentBlockedExclusions, recovered.selected], [56, 13, 6, 4, 2, 1]);
    assert.equal(fx.downloads.some((url) => url.includes("-solo") || url.includes("alias-neighbors")), false);
    await bridge.send(request);
    assert.equal(bridge.images.length, 7);
    assert.equal(bridge.replies.at(-1), "这次没找到其他合适的图片。");
  });

  it("advances after all-blacklisted downloads and refreshes an explicit warm-cache request", async () => {
    const mirror = row("all-blocked-cursor");
    const fresh = row("fresh-explicit");
    blacklistImage({ contentSha256: hashImageBytes(bytes(mirror.image)) });
    const fx = fixture((query, page) => ({
      ok: true,
      results: query === variants[3] && page === 1 ? [fresh] : [mirror],
    }));
    const context = { sessionKey: "c2c:explicit" };
    const failed = await fx.service.findAndDownload(subject, "c2c:explicit", { context: { ...context, requestId: "blocked-1" } });
    assert.deepEqual(failed, { ok: false, error: "这次没找到其他合适的图片。" });
    assert.equal(fx.calls.length, 4);
    assert.equal(diagnostics("media:ddgs_replenishment", "blocked-1")[0].blacklistSkips, 1);
    const explicit = await fx.service.findAndDownload(subject, "c2c:explicit", { context: { ...context, requestId: "explicit-2" } });
    assert.ok(explicit.ok);
    assert.equal(explicit.hit.url, fresh.image);
    assert.deepEqual(fx.calls.slice(4).map(({ query, page }) => [query, page]), [[variants[3], 1]]);
  });

  it("continues to different variants when pagination is unsupported or repeats a page", async () => {
    for (const unsupported of [true, false]) {
      clearImageSearchCache();
      const weak = row(`page-fallback-weak-${unsupported}`, "Kim Chaewon");
      const valid = row(`page-fallback-good-${unsupported}`);
      const fx = fixture((query, page) => {
        if (page === 2 && unsupported) return { ok: false, paginationUnsupported: true };
        return { ok: true, results: [query === variants[2] ? valid : weak] };
      });
      const requestId = `fallback-${unsupported}`;
      const outcome = await fx.service.findAndDownload(subject, `c2c:${requestId}`, { context: { requestId } });
      assert.ok(outcome.ok);
      assert.equal(outcome.hit.url, valid.image);
      assert.deepEqual(fx.calls.map(({ query, page }) => [query, page]), [
        [variants[0], 1], [variants[1], 1], [variants[0], 2], [variants[2], 1],
      ]);
      assert.equal(diagnostics("media:ddgs_retrieval", requestId)[2].status,
        unsupported ? "pagination_unsupported" : "repeated_page");
    }
  });

  it("gets past a pool of blocked mirrors larger than the per-turn download budget", async () => {
    const blockedPage = Array.from({ length: 16 }, (_, i) => row(`bounded-mirror-${i}`));
    const blockedBytes = bytes("blocked-over-budget");
    const fresh = row("after-blocked-mirrors");
    blacklistImage({ contentSha256: hashImageBytes(blockedBytes) });
    const fx = fixture((query) => ({ ok: true, results: query === variants[0] ? blockedPage : [fresh] }),
      { maxDownloadAttempts: 1 }, (url) => url === fresh.image ? bytes(url) : blockedBytes);
    const conversation = "c2c:bounded-blocks";
    const first = await fx.service.findAndDownload(subject, conversation, { context: { requestId: "above-budget-1" } });
    assert.equal(first.ok, false);
    assert.equal(fx.downloads.length, 9);
    assert.equal(diagnostics("media:ddgs_replenishment", "above-budget-1")[0].stopReason, "download_budget");
    const second = await fx.service.findAndDownload(subject, conversation, { context: { requestId: "above-budget-2" } });
    assert.ok(second.ok);
    assert.equal(second.hit.url, fresh.image);
    assert.equal(new Set(fx.downloads).size, 17);
    assert.equal(fx.downloads.length, 17);
    assert.equal(diagnostics("media:ddgs_replenishment", "above-budget-2")[0].recentBlockedExclusions, 9);
  });

  it("accounts separately for recent images, dead URLs, blocked mirrors, and metadata rejects", async () => {
    const session = "c2c:accounting";
    const recent = row("accounting-recent");
    const dead = row("accounting-dead");
    const mirror1 = row("accounting-mirror1");
    const mirror2 = row("accounting-mirror2");
    const valid = row("accounting-valid");
    const blockedBytes = bytes("accounting-blocked-image");
    blacklistImage({ contentSha256: hashImageBytes(blockedBytes) });
    rememberSentImage(session, mapDdgsResult(recent, 0)!.id, recent.image);
    rememberDeadImage({ url: dead.image });
    const rows = [recent, dead, mirror1, mirror2, valid, row("one-missing", "Kim Chaewon"),
      row("other-missing", "宫胁咲良"), mirror1, { image: "file:///unsafe" }];
    const fx = fixture(() => ({ ok: true, results: rows }), { maxDownloadAttempts: 1 },
      (url) => url === mirror1.image || url === mirror2.image ? blockedBytes : bytes(url));
    const result = await fx.service.findAndDownload(subject, session, { context: { requestId: "accounting" } });
    assert.ok(result.ok);
    assert.deepEqual(fx.downloads, [mirror1.image, mirror2.image, valid.image]);
    const d = diagnostics("media:ddgs_replenishment", "accounting")[0];
    assert.equal(d.providerRows, 9);
    assert.equal(d.uniqueCandidateUrls, 7);
    assert.equal(d.metadataExcluded, 2);
    assert.equal(d.metadataRelevant, 5);
    assert.equal(d.recentHistoryExclusions, 1);
    assert.equal(d.deadImageExclusions, 1);
    assert.equal(d.blacklistSkips, 2);
    assert.equal(d.selected, 1);
    assert.equal(d.remainingEligible, 0);
    assert.equal(d.stopReason, "candidate_ready");
    assert.equal(d.metadataRelevant, d.recentHistoryExclusions + d.deadImageExclusions +
      d.recentBlockedExclusions + d.recentFailureExclusions + d.blacklistSkips +
      d.downloadFailures + d.selected + d.remainingEligible);
    const fetchLog = diagnostics("media:ddgs_retrieval", "accounting")[0];
    assert.equal(fetchLog.providerRows, fetchLog.uniqueCandidateUrls + fetchLog.unmappedOrDuplicateRows);
    assert.equal(fetchLog.uniqueCandidateUrls,
      fetchLog.addedCandidates + fetchLog.alreadyCached + fetchLog.poolLimitExclusions);
    assert.equal(JSON.stringify(d).includes(session), false);
  });

  it("shares the hard provider and elapsed-time budget across batch slots", async () => {
    const fx = fixture((query, page) => ({
      ok: true, results: [row(`batch-${variants.indexOf(query)}-${page}`)],
    }));
    const outcomes = await fx.service.findAndDownloadMany(subject, "c2c:budget-batch", {
      count: 5, context: { requestId: "bounded-batch" },
    });
    assert.equal(fx.calls.length, 4);
    assert.equal(outcomes.filter((r) => r.ok).length, 4);
    assert.equal(outcomes.at(-1)?.ok, false);
    const logs = diagnostics("media:ddgs_replenishment", "bounded-batch");
    assert.equal(logs.at(-1).stopReason, "query_budget");
    assert.equal(logs.reduce((sum, event) => sum + event.providerCalls, 0), 4);
  });

  it("handles a provider failure, an empty result and a timed-out helper without stalling the cursor", async () => {
    const failure = fixture(() => { throw new Error("fixture failure"); });
    assert.equal((await failure.service.findAndDownload("张元英", "c2c:failure", { context: { requestId: "provider-error" } })).ok, false);
    assert.equal(diagnostics("media:ddgs_replenishment", "provider-error")[0].stopReason, "provider_error");
    const empty = fixture(() => ({ ok: true, results: [] }));
    assert.equal((await empty.service.findAndDownload("张元英", "c2c:empty", { context: { requestId: "provider-empty" } })).ok, false);
    assert.equal(diagnostics("media:ddgs_replenishment", "provider-empty")[0].stopReason, "provider_empty");
    const timedOut = fixture(() => new Promise(() => {}), { searchTimeoutMs: 20, totalTimeoutMs: 100 });
    assert.equal((await timedOut.service.findAndDownload("张元英", "c2c:timeout", { context: { requestId: "provider-timeout" } })).ok, false);
    assert.equal(timedOut.calls.length, 1);
    assert.equal(diagnostics("media:ddgs_replenishment", "provider-timeout")[0].stopReason, "provider_timeout");
    await timedOut.service.findAndDownload("张元英", "c2c:timeout");
    assert.notDeepEqual(timedOut.calls[1], timedOut.calls[0]);
  });

  it("times out a stalled download body and aborts its fetch", async () => {
    let signal: AbortSignal | null | undefined;
    await assert.rejects(downloadImageSafely("https://ddgs-fixture.example/stalled.png", {
      maxBytes: 1024, timeoutMs: 20, resolveHost: async () => {},
      fetchImpl: async (_input, init) => {
        signal = init?.signal;
        return new Response(new ReadableStream());
      },
    }), (error) => error instanceof ImageDownloadError && error.stage === "timeout");
    assert.equal(signal?.aborted, true);
  });
});

function diagnosticsMaybe(event: string) {
  return fs.existsSync(logPath()) ? diagnostics(event) : [];
}
