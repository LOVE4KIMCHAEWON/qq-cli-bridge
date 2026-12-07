import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { isImageBlacklistRequest } from "../src/bridge/image-reference.js";
import { listBridgeActions, recordBridgeAction } from "../src/bridge/recent-actions.js";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { defaultConfig } from "../src/config/store.js";
import { blacklistImage, hashImageBytes, isImageBlacklisted } from "../src/media/image-blacklist.js";
import { clearImageSearchCache, ImageMediaService, resetImageMediaServiceForTests } from "../src/media/index.js";
import { DdgsImageProvider, mapDdgsResult } from "../src/media/providers/ddgs.js";
import type { ImageFindImageResult } from "../src/media/service.js";
import { dataRoot } from "../src/paths.js";
import { QqTransport } from "../src/qq/transport.js";
import type { AgentAdapter } from "../src/types.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64",
);

const savedDataDir = process.env.QQBRIDGE_DATA_DIR;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "qqbridge-image-blacklist-test-"));
before(() => { process.env.QQBRIDGE_DATA_DIR = testDataDir; });
beforeEach(() => clearImageSearchCache());
after(() => {
  if (savedDataDir === undefined) delete process.env.QQBRIDGE_DATA_DIR;
  else process.env.QQBRIDGE_DATA_DIR = savedDataDir;
  assert.equal(path.dirname(fs.realpathSync(testDataDir)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

function imageBytes(name: string): Buffer {
  return Buffer.concat([png, Buffer.from("blacklist-test:" + name)]);
}

function result(name: string, overrides: Partial<ImageFindImageResult> = {}): ImageFindImageResult {
  const url = `https://fixture.example/${name}.png`;
  const buffer = imageBytes(name);
  return {
    ok: true, delivery: "image", attribution: "",
    hit: { id: `ddgs:${name}`, url, provider: "ddgs", title: name },
    contentSha256: hashImageBytes(buffer),
    downloaded: { buffer, contentType: "image/png", byteLength: buffer.length, finalUrl: url },
    ...overrides,
  };
}

function useImageService(t: TestContext, service: object): void {
  resetImageMediaServiceForTests(service as ImageMediaService);
  t.after(() => resetImageMediaServiceForTests(undefined));
}

function runtimeFixture() {
  const runtime = new BridgeRuntime();
  const config = defaultConfig();
  config.allowlist.c2cMode = "open";
  const transport = new QqTransport({ appId: "123", appSecret: "fake" }, config);
  const images: Array<{ buffer: Buffer; caption?: string }> = [];
  const replies: string[] = [];
  const bot = {
    async sendImage(_target: ReplyTarget, { buffer }: { buffer: Buffer }, opts?: { content: string }) {
      images.push({ buffer, caption: opts?.content });
      const id = images.length;
      return { message: { id: `sent-${id}`, ext_info: { ref_idx: `ref-${id}` } } };
    },
    async sendText(_target: ReplyTarget, reply: string) {
      replies.push(reply);
      return { id: `text-${replies.length}` };
    },
  };
  Object.assign(transport, { bot });
  Object.assign(runtime, { config, transport, reloadConfig() {} });
  transport.setMessageHandler((msg) => runtime.handleQqMessage(
    msg.text, msg.replyTarget, msg.senderId, msg.trace, msg.conversationId, msg.attachments, msg.mentionOnly, msg.replyRefs,
  ));
  const send = (text: string, scope: ReplyTarget["scope"], targetId: string, senderId = targetId, refs?: string[]) =>
    runtime.handleQqMessage(text, { scope, targetId, msgId: "inbound" }, senderId, undefined, undefined, [], false, refs);
  return { runtime, transport, bot, images, replies, send };
}

function countCodexCalls(runtime: BridgeRuntime): () => number {
  let calls = 0;
  const invoke = async () => { calls += 1; return "unexpected Codex invocation"; };
  Object.assign(runtime, {
    adapter: {
      kind: "codex", getSessionId: () => "fixture", sendAndCollect: invoke, sendQqAside: invoke,
    } satisfies Partial<AgentAdapter>,
  });
  return () => calls;
}

function ddgsFixture(rows: Array<{ title: string; name: string; bytes: Buffer }>, maxDownloadAttempts?: number) {
  const queries: string[] = [];
  const downloads: string[] = [];
  const byUrl = new Map(rows.map(({ name, bytes }) => [`https://fixture.example/${name}.png`, bytes]));
  const provider = new DdgsImageProvider({
    async runScript(query) {
      queries.push(query);
      return {
        ok: true,
        results: rows.map(({ title, name }) => ({
          title, image: `https://fixture.example/${name}.png`, width: 400, height: 400,
        })),
      };
    },
  });
  const service = new ImageMediaService(
    { enabled: true, rateLimitPerMinute: 100, ...(maxDownloadAttempts === undefined ? {} : { maxDownloadAttempts }) },
    {
      providers: [provider],
      resolveHost: async () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        downloads.push(url);
        const buffer = byUrl.get(url);
        assert.ok(buffer, url);
        return new Response(new Uint8Array(buffer), { headers: { "content-type": "image/png" } });
      },
    },
  );
  return { queries, downloads, service };
}

describe("global byte-hash image blacklist", () => {
  it("recognizes only targeted blacklist requests, including the repeated form", () => {
    for (const text of [
      "这张永久拉入全局黑名单", "永久拉黑这张", "这张加入全局黑名单", "以后永远别发这张", "把刚才那张图拉黑",
      "这张拉入黑名单", "这张也拉入黑名单", "以后不要发这张", "这张别再发给我", "把这张加入黑名单",
    ]) {
      assert.equal(isImageBlacklistRequest(text), true, text);
    }
    for (const text of [
      "黑名单怎么用", "把她加入黑名单", "以后别发金采源", "以后不要发图", "这张不对",
      "讨论一下永久拉黑这张图的影响", "别把这张加入全局黑名单", "这张永久拉入群聊黑名单",
    ]) {
      assert.equal(isImageBlacklistRequest(text), false, text);
    }
  });

  it("replays the observed private follow-up and quoted permanent block without invoking Codex", async (t) => {
    const earlier = result("incident-earlier");
    const requested = result("incident-confirmed");
    const senderId = "observed-blacklist";
    const conversationId = `c2c:${senderId}`;
    const subject = "金采源和宫胁咲良 合照";
    recordBridgeAction({
      kind: "image_search_send", status: "sent", conversationId, requesterId: senderId,
      query: subject, deliveryKind: "image",
      images: [{ imageId: earlier.hit.id, contentSha256: earlier.contentSha256, qqRefIdx: "older-receipt" }],
    });
    let searches = 0;
    useImageService(t, {
      enabled: true,
      async findAndDownload(query: string, conv: string, opts: { preferDifferent?: boolean }) {
        searches += 1;
        assert.equal(query, subject);
        assert.equal(conv, conversationId);
        assert.equal(opts.preferDifferent, true);
        return requested;
      },
    });
    const fx = runtimeFixture();
    const codexCalls = countCodexCalls(fx.runtime);
    await fx.send("再来一张", "c2c", senderId);
    const delivery = listBridgeActions(conversationId)[0]?.images?.[0];
    assert.equal(delivery?.contentSha256, requested.contentSha256);
    assert.equal(delivery?.qqRefIdx, "ref-1");

    const dispatch = fx.transport as unknown as {
      dispatchInbound(bot: unknown, message: unknown): Promise<void>;
    };
    await dispatch.dispatchInbound(fx.bot, {
      rawEventType: "C2C_MESSAGE_CREATE",
      kind: "c2c",
      content: "这张永久拉入全局黑名单",
      senderId,
      timestamp: new Date().toISOString(),
      messageId: "incident-block-request",
      refMsgIdx: delivery?.qqRefIdx,
      replyTarget: { scope: "c2c", targetId: senderId, msgId: "incident-block-request" },
      raw: {},
    });
    assert.equal(searches, 1);
    assert.equal(codexCalls(), 0);
    assert.equal(fx.images.length, 1);
    assert.match(fx.replies[0]!, /已加入黑名单/);
    assert.equal(isImageBlacklisted(requested.contentSha256), true);
    assert.equal(isImageBlacklisted(earlier.contentSha256), false);

    const reloaded = runtimeFixture();
    const reloadedCodexCalls = countCodexCalls(reloaded.runtime);
    await reloaded.send("永久拉黑这张", "c2c", senderId, senderId, ["ref-1"]);
    assert.match(reloaded.replies[0]!, /已经在黑名单/);
    assert.equal(reloadedCodexCalls(), 0);
  });

  it("binds an explicit QQ quote to the older exact receipt even when two images are fresh", async (t) => {
    const earlier = result("quote-earlier");
    const later = result("quote-later");
    useImageService(t, {
      enabled: true,
      async findAndDownload(query: string) { return query === "张元英" ? earlier : later; },
    });
    const { runtime, send, replies } = runtimeFixture();
    const codexCalls = countCodexCalls(runtime);
    await send("/image 张元英", "group", "quote-blacklist", "alice");
    await send("/image 金采源", "group", "quote-blacklist", "alice");
    await send("把刚才那张图拉黑", "group", "quote-blacklist", "alice", ["ref-1"]);
    assert.match(replies[0]!, /任何聊天.*跳过/);
    assert.equal(isImageBlacklisted(earlier.contentSha256), true);
    assert.equal(isImageBlacklisted(later.contentSha256), false);
    await send("这张也永久拉入全局黑名单", "group", "quote-blacklist", "alice");
    assert.match(replies.at(-1)!, /回复那张图/);
    assert.equal(isImageBlacklisted(later.contentSha256), false);
    assert.equal(codexCalls(), 0);
  });

  it("reports an actual SQLite insert failure without claiming success or invoking Codex", async (t) => {
    const candidate = result("blacklist-write-failure");
    useImageService(t, { enabled: true, async findAndDownload() { return candidate; } });
    blacklistImage({ contentSha256: hashImageBytes(imageBytes("insert-failure-control")) });
    const db = new DatabaseSync(path.join(dataRoot(), "state", "image-blacklist.sqlite"));
    db.exec(`CREATE TRIGGER reject_fixture_insert BEFORE INSERT ON image_blacklist
      WHEN NEW.content_sha256 = '${candidate.contentSha256}'
      BEGIN SELECT RAISE(ABORT, 'fixture insert rejected'); END;`);
    try {
      const fx = runtimeFixture();
      const codexCalls = countCodexCalls(fx.runtime);
      await fx.send("/image 张元英", "c2c", "blacklist-write-failure");
      await fx.send("这张加入全局黑名单", "c2c", "blacklist-write-failure");
      assert.deepEqual(fx.replies, ["这次没能保存到黑名单，请稍后再试。"]);
      assert.equal(isImageBlacklisted(candidate.contentSha256), false);
      assert.equal(codexCalls(), 0);
    } finally {
      db.exec("DROP TRIGGER reject_fixture_insert");
      db.close();
    }
  });

  it("blocks the sole recent same-sender image and reports a repeated request as already recorded", async (t) => {
    const candidate = result("implicit-single");
    useImageService(t, { enabled: true, async findAndDownload() { return candidate; } });
    const { send, replies, images } = runtimeFixture();
    await send("/image 张元英", "c2c", "implicit-blacklist");
    const confirmed = listBridgeActions("c2c:implicit-blacklist")[0]?.images?.[0];
    assert.equal(confirmed?.contentSha256, createHash("sha256").update(images[0]!.buffer).digest("hex"));
    assert.ok(confirmed?.sentAt);
    await send("以后不要发这张", "c2c", "implicit-blacklist");
    await send("这张也拉入黑名单", "c2c", "implicit-blacklist");
    assert.match(replies[0]!, /已加入/);
    assert.match(replies[1]!, /已经在黑名单/);
    assert.equal(images.length, 1);

    // Open an independent connection, after the bridge's write was closed.
    const db = new DatabaseSync(path.join(dataRoot(), "state", "image-blacklist.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT * FROM image_blacklist WHERE content_sha256 = ?").get(candidate.contentSha256);
      assert.equal(row?.blocked_by_user_id, "implicit-blacklist");
      assert.equal(row?.source_conversation_id, "c2c:implicit-blacklist");
      assert.equal(row?.sample_candidate_id, candidate.hit.id);
      assert.equal(row?.sample_title, candidate.hit.title);
      assert.ok(row?.created_at);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM image_blacklist WHERE content_sha256 = ?")
        .get(candidate.contentSha256)?.count, 1);
    } finally {
      db.close();
    }
  });

  it("asks for a quote on multiple unquoted matches and for a different group member", async (t) => {
    const first = result("ambiguity-first");
    const second = result("ambiguity-second");
    useImageService(t, { enabled: true, async findAndDownloadMany() { return [first, second]; } });
    const { send, replies } = runtimeFixture();
    await send("来两张张元英照片", "group", "blacklist-ambiguity", "alice");
    await send("这张拉入黑名单", "group", "blacklist-ambiguity", "alice");
    await send("这张也拉入黑名单", "group", "blacklist-ambiguity", "bob");
    for (const reply of replies.slice(-2)) assert.match(reply, /回复那张图/);
    assert.equal(isImageBlacklisted(first.contentSha256), false);
    assert.equal(isImageBlacklisted(second.contentSha256), false);
  });

  it("reports a matched historical receipt without content fingerprint and never reconstructs a hash from its ID", async () => {
    const { send, replies } = runtimeFixture();
    const sha = hashImageBytes(imageBytes("legacy"));
    recordBridgeAction({
      kind: "image_search_send", status: "sent", conversationId: "group:blacklist-legacy", requesterId: "alice",
      deliveryKind: "image", query: "张元英", images: [{ imageId: `ddgs:${sha}`, qqRefIdx: "legacy-ref" }],
    });
    await send("把这张加入黑名单", "group", "blacklist-legacy", "alice", ["legacy-ref"]);
    assert.match(replies[0]!, /没有可核对的图片指纹/);
    assert.equal(isImageBlacklisted(sha), false);
  });

  it("requires a quote after the automatic reference window expires", async () => {
    const { send, replies } = runtimeFixture();
    const old = result("expired-implicit-blacklist");
    recordBridgeAction({
      kind: "image_search_send", status: "sent", conversationId: "c2c:expired-implicit-blacklist",
      requesterId: "expired-implicit-blacklist", query: "张元英",
      at: new Date(Date.now() - 121_000).toISOString(),
      images: [{ imageId: old.hit.id, contentSha256: old.contentSha256, qqRefIdx: "aged-ref" }],
    });
    await send("以后永远别发这张", "c2c", "expired-implicit-blacklist");
    assert.match(replies.at(-1)!, /回复那张图/);
    assert.equal(isImageBlacklisted(old.contentSha256), false);
    await send("以后永远别发这张", "c2c", "expired-implicit-blacklist", "expired-implicit-blacklist", ["aged-ref"]);
    assert.equal(isImageBlacklisted(old.contentSha256), true);
  });

  it("honors a persisted block across conversations and continues past identical bytes at another URL", async (t) => {
    const origin = result("original-send");
    useImageService(t, { enabled: true, async findAndDownload() { return origin; } });
    const { send } = runtimeFixture();
    await send("/image 张元英", "c2c", "block-origin-chat");
    await send("这张别再发给我", "c2c", "block-origin-chat");
    const different = imageBytes("different-eligible-image");
    const { service, downloads } = ddgsFixture([
      { title: "Jang Wonyoung IVE", name: "mirror-url", bytes: origin.downloaded.buffer },
      { title: "Jang Wonyoung", name: "allowed-url", bytes: different },
    ], 1);
    const mirrorId = mapDdgsResult({ image: "https://fixture.example/mirror-url.png" }, 0)?.id;
    assert.notEqual(mirrorId, origin.hit.id);
    const found = await service.findAndDownload("张元英", "group:future-search");
    assert.ok(found.ok && found.delivery === "image");
    assert.equal(found.contentSha256, hashImageBytes(different));
    assert.deepEqual(downloads, ["https://fixture.example/mirror-url.png", "https://fixture.example/allowed-url.png"]);
  });

  it("returns natural exhaustion if every downloaded candidate is blocked", async () => {
    const bytes = imageBytes("all-blocked");
    blacklistImage({ contentSha256: hashImageBytes(bytes) });
    const { service, downloads } = ddgsFixture([
      { title: "Kim Chaewon", name: "all-blocked-a", bytes },
      { title: "Kim Chaewon", name: "all-blocked-b", bytes },
    ], 1);
    const found = await service.findAndDownload("金采源", "c2c:all-blocked");
    assert.deepEqual(found, { ok: false, error: "这次没找到其他合适的图片。" });
    assert.equal(downloads.length, 2);
  });

  it("skips a candidate blocked while a batch is uploading and persists each successful receipt immediately", async (t) => {
    const first = result("inflight-first");
    const blocked = result("inflight-blocked");
    const replacement = result("inflight-replacement");
    useImageService(t, {
      enabled: true,
      async findAndDownloadMany() { return [first, blocked]; },
      async findAndDownload() { return replacement; },
    });
    const { send, replies, images, bot } = runtimeFixture();
    const originalSend = bot.sendImage;
    bot.sendImage = async (...args) => {
      if (images.length === 0) {
        blacklistImage({ contentSha256: blocked.contentSha256 });
      } else {
        const recent = listBridgeActions("c2c:inflight-blacklist")[0];
        assert.equal(recent?.images?.length, 1);
        assert.equal(recent?.images?.[0]?.contentSha256, first.contentSha256);
      }
      return originalSend(...args);
    };
    await send("来两张张元英照片", "c2c", "inflight-blacklist");
    assert.deepEqual(images.map(({ buffer }) => hashImageBytes(buffer)), [first.contentSha256, replacement.contentSha256]);
    const recent = listBridgeActions("c2c:inflight-blacklist");
    assert.equal(recent.length, 1);
    assert.equal(recent[0]?.images?.length, 2);
    assert.equal(recent[0]?.confirmedSentCount, 2);
    assert.deepEqual(replies, ["已发送 2 张。"]);
  });
});

describe("qualified and ordinary image delivery", () => {
  it("sends a location-matched recent request with an honest capture-time caption", async (t) => {
    const wrong = { title: "250504 IVE Jang Wonyoung LIV GOLF Korea Concert", name: "honest-wrong", bytes: imageBytes("honest-wrong") };
    const right = { title: "261119 Jang Wonyoung at Hong Kong Disneyland", name: "honest-right", bytes: imageBytes("honest-right") };
    const { service, downloads } = ddgsFixture([wrong, right]);
    useImageService(t, service);
    const { send, images, replies } = runtimeFixture();
    await send("来张张元英最近在香港迪士尼拍的照片", "c2c", "honest-date");
    assert.deepEqual(downloads, ["https://fixture.example/honest-right.png"]);
    assert.match(images[0]?.caption ?? "", /拍摄时间未核实/);
    assert.deepEqual(replies, []);
  });

  it("keeps ordinary Kim Chaewon and Sakura requests permissive across repeated replacements", async (t) => {
    const { service, downloads } = ddgsFixture(
      ["duo-initial", "duo-repeat-1", "duo-repeat-2"].map((name) => ({
        name, title: "Kim Chaewon 宫胁咲良 LE SSERAFIM", bytes: imageBytes(name),
      })),
    );
    useImageService(t, service);
    const { send, images } = runtimeFixture();
    await send("来张金采源和宫胁咲良合照", "c2c", "ordinary-duo");
    await send("再来一张", "c2c", "ordinary-duo");
    await send("再来一张", "c2c", "ordinary-duo");
    assert.equal(images.length, 3);
    assert.equal(new Set(downloads).size, 3);
    assert.ok(images.every((image) => !image.caption?.includes("时间")));
  });
});
