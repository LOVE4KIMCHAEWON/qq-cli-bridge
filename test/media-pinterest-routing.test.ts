import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { listBridgeActions } from "../src/bridge/recent-actions.js";
import { CodexAppServerAdapter } from "../src/adapters/codex-app-server.js";
import { defaultConfig } from "../src/config/store.js";
import { parseImageIntent, parseImageSlashArgs } from "../src/media/intent.js";
import { clearImageSearchCache } from "../src/media/cache.js";
import { blacklistImage, hashImageBytes } from "../src/media/image-blacklist.js";
import { DdgsImageProvider } from "../src/media/providers/ddgs.js";
import type { ImageSearchProvider } from "../src/media/providers/types.js";
import { getImageProviderPreference } from "../src/media/provider-preferences.js";
import { parseImageProviderDecision, selectImageProvider, type ImageProviderDecision } from "../src/media/provider-routing.js";
import { ImageMediaService, resetImageMediaServiceForTests } from "../src/media/service.js";
import { QqTransport } from "../src/qq/transport.js";

function decision(overrides: Partial<ImageProviderDecision> = {}): ImageProviderDecision {
  return { intent: "image_search", retrieval: "ordinary", action: "none", provider: null, excluded: [],
    scope: "request", strict: false, reference: null, sourceClause: null, ...overrides };
}
const named = (provider: ImageProviderDecision["provider"], phrase: string, overrides: Partial<ImageProviderDecision> = {}) =>
  decision({ provider, action: "select", sourceClause: phrase, ...overrides });

describe("image source decisions", () => {
  it("applies precedence, strict flags, availability and exclusions", () => {
    const options = { hasProvider: () => true, legacyDefault: "ddgs" as const };
    assert.deepEqual(selectImageProvider(options), { provider: "pinterest", fallbackToDdgs: true });
    assert.deepEqual(selectImageProvider({ ...options, factual: true, persistent: { provider: "duitang" } }), { provider: "ddgs" });
    assert.deepEqual(selectImageProvider({ ...options, factual: true, topic: { provider: "duitang" } }), { provider: "duitang" });
    assert.deepEqual(selectImageProvider({ ...options, topic: { provider: "duitang" }, explicit: { provider: "pinterest" } }), { provider: "pinterest" });
    assert.deepEqual(selectImageProvider({ ...options, factual: true, persistent: { provider: "pinterest", strict: true } }), { provider: "pinterest" });
    assert.deepEqual(selectImageProvider({ ...options, explicit: { excluded: ["ddgs"] } }), { provider: "pinterest", fallbackToDdgs: false });
    assert.equal(selectImageProvider({ ...options, explicit: { excluded: ["ddgs", "pinterest", "duitang"] } }), undefined);
    assert.deepEqual(selectImageProvider({ ...options, hasProvider: (id) => id === "ddgs" }), {});
    assert.deepEqual(parseImageSlashArgs(["--provider=pinterest", "Kim", "Chaewon"]), { provider: "pinterest", query: "Kim Chaewon" });
  });

  it("validates exact clauses and rejects rewrites, invented providers, and temporary phrases as persistent", () => {
    for (const phrase of ["去Pinterest找", "换P站搜", "去P社找"]) {
      assert.ok(parseImageProviderDecision(JSON.stringify(named("pinterest", phrase)), phrase));
    }
    assert.equal(parseImageProviderDecision(JSON.stringify(named("pinterest", "这次用Pinterest", { scope: "persistent" })), "这次用Pinterest"), undefined);
    assert.equal(parseImageProviderDecision(JSON.stringify(named("ddgs", "用Pinterest")), "用Pinterest"), undefined);
    assert.equal(parseImageProviderDecision(JSON.stringify(named("pinterest", "用Pinterest找昨天的事故图")), "用Pinterest找昨天的事故图"), undefined);
    assert.equal(parseImageProviderDecision(JSON.stringify({ ...decision(), query: "unsolicited" }), "hello"), undefined);
    assert.equal(parseImageProviderDecision("not JSON", "hello"), undefined);
    assert.deepEqual(parseImageIntent("最近香港发生的事情，找几张现场图"), { kind: "search", query: "最近香港发生的事情", count: 2 });
    assert.deepEqual(parseImageIntent("发一下昨天悉尼那场事故的照片"), { kind: "search", query: "昨天悉尼那场事故" });
    assert.deepEqual(parseImageIntent("看看她昨天在机场的照片", { lastImageQuery: "张元英" }),
      { kind: "search", query: "张元英昨天在机场", preferDifferent: true });
  });

  it("uses the restricted App Server schema and disables a rejected schema without a second turn", async () => {
    const adapter = new CodexAppServerAdapter({ command: "fixture" });
    let calls = 0;
    Object.assign(adapter, { client: {
      isReady: true,
      async threadStart(options: { ephemeral?: boolean }) { assert.equal(options.ephemeral, true); return { threadId: "routing" }; },
      async turnStart(thread: string, request: string, options: { outputSchema?: object; completedOnly?: boolean }) {
        assert.equal(thread, "routing"); assert.equal(request, "fixture");
        assert.ok(options.outputSchema); assert.equal(options.completedOnly, true);
        calls++;
        const { JsonRpcError } = await import("../src/acp/jsonrpc-client.js");
        throw new JsonRpcError({ code: -32602, message: "invalid params" });
      },
    } });
    assert.equal(await adapter.decideImageProvider("fixture", { timeoutMs: 2000 }), undefined);
    assert.equal(await adapter.decideImageProvider("fixture", { timeoutMs: 2000 }), undefined);
    assert.equal(calls, 1);
  });

  it("applies switch commands through runtime without losing the subject or sharing another sender's source", async (t) => {
    const runtime = new BridgeRuntime();
    const resolutions = new Map<string, ImageProviderDecision | string>([
      ["来张香港街景壁纸", decision()],
      ["来张张元英最近在香港迪士尼拍的照片", decision({ retrieval: "specific_occurrence" })],
      ["这次用DDGS", named("ddgs", "这次用DDGS")],
      ["换堆糖再找几张", named("duitang", "换堆糖", { scope: "image_topic" })],
      ["去P站找", named("pinterest", "去P站找")],
      ["还是换回刚才那个搜索源", decision({ action: "reuse_previous", sourceClause: "还是换回刚才那个搜索源", reference: "previous_selection" })],
      ["别用Pinterest了，用堆糖", named("duitang", "别用Pinterest了，用堆糖", { excluded: ["pinterest"] })],
      ["以后默认用堆糖", named("duitang", "以后默认用堆糖", { scope: "persistent", intent: "source_control" })],
      ["以后默认用Pinterest这句话是什么意思", named("pinterest", "以后默认用Pinterest", { scope: "persistent", intent: "source_control" })],
      ["恢复默认搜索源", decision({ intent: "source_control", action: "restore_default", sourceClause: "恢复默认搜索源", scope: "persistent" })],
      ["来张猫猫", "not JSON"],
    ]);
    const searches: Array<{ q: string; provider?: string; fallback?: boolean; count?: number }> = [];
    const chat: string[] = [];
    const sent: string[] = [];
    let modelCalls = 0;
    let duitangEnabled = true;
    const config = defaultConfig();
    config.allowlist.c2cMode = "open";
    const service = {
      enabled: true, legacyDefaultProvider: "ddgs",
      hasProvider: (provider: string) => provider !== "duitang" || duitangEnabled,
      async findAndDownload(q: string, _conversation: string, opts: { provider?: string; fallbackToDdgs?: boolean; count?: number }) {
        searches.push({ q, provider: opts.provider, fallback: opts.fallbackToDdgs, count: opts.count });
        return { ok: false, error: "fixture search miss" };
      },
      async findAndDownloadMany(q: string, conversation: string, opts: any) { return [await this.findAndDownload(q, conversation, opts)]; },
    };
    resetImageMediaServiceForTests(service as unknown as ImageMediaService);
    t.after(() => resetImageMediaServiceForTests(undefined));
    Object.assign(runtime, { config, reloadConfig() {}, schedulePersistActive() {}, transport: {
      async sendText(_target: ReplyTarget, text: string) { sent.push(text); return true; },
      async sendTyping() {},
    }, adapter: {
      kind: "codex", getSessionId: () => "fixture",
      async decideImageProvider(prompt: string) {
        modelCalls++;
        const raw = JSON.parse(prompt.split("\n").at(-1)!).message;
        const result = resolutions.get(raw) ?? decision();
        return typeof result === "string" ? result : JSON.stringify(result);
      },
      async sendAndCollect(prompt: string) { chat.push(prompt); return "ordinary chat"; },
    } });
    const target = { scope: "group", targetId: "pinterest-route-test", msgId: "test" } as const;
    const turn = (content: string, user = "user-a") => runtime.handleQqMessage(content, target, user);
    const scoped = "group:pinterest-route-test:user:user-a";

    await turn("来张香港街景壁纸");
    const first = searches.at(-1)!;
    assert.equal(first.provider, "pinterest"); assert.equal(first.fallback, true);
    await turn("这次用DDGS");
    assert.deepEqual(searches.at(-1), { ...first, provider: "ddgs", fallback: undefined });
    await turn("再来一张");
    assert.equal(searches.at(-1)!.provider, "pinterest");
    await turn("换堆糖再找几张");
    assert.deepEqual(searches.at(-1), { ...first, provider: "duitang", fallback: undefined, count: 2 });
    const beforeFollowUp = modelCalls;
    await turn("再来一张");
    assert.equal(modelCalls, beforeFollowUp);
    assert.equal(searches.at(-1)!.provider, "duitang");
    await turn("还是换回刚才那个搜索源");
    assert.equal(searches.at(-1)!.provider, "pinterest");
    assert.equal(searches.at(-1)!.fallback, undefined);
    await turn("去P站找");
    assert.equal(searches.at(-1)!.provider, "pinterest");
    await turn("别用Pinterest了，用堆糖");
    assert.equal(searches.at(-1)!.provider, "duitang");
    await turn("以后默认用堆糖");
    assert.equal(getImageProviderPreference(scoped)?.provider, "duitang");
    await turn("以后默认用Pinterest这句话是什么意思");
    assert.equal(getImageProviderPreference(scoped)?.provider, "duitang");
    assert.equal(chat.length, 1);
    await turn("来张张元英最近在香港迪士尼拍的照片");
    assert.match(searches.at(-1)!.q, /最近.*香港迪士尼/);
    assert.equal(searches.at(-1)!.provider, "ddgs");
    await turn("再来一张");
    assert.match(searches.at(-1)!.q, /最近.*香港迪士尼/);
    assert.equal(searches.at(-1)!.provider, "ddgs");
    await turn("来张猫猫", "user-b");
    assert.equal(searches.at(-1)!.provider, "pinterest");
    await turn("来张猫猫");
    assert.equal(searches.at(-1)!.provider, "duitang");
    await turn("恢复默认搜索源");
    assert.equal(getImageProviderPreference(scoped), undefined);
    await turn("来张猫猫");
    assert.equal(searches.at(-1)!.provider, "pinterest");
    const beforeSlash = modelCalls;
    await turn("/image --provider=pinterest 金采源和宫胁咲良合照");
    assert.equal(modelCalls, beforeSlash);
    assert.match(searches.at(-1)!.q, /金采源和宫胁咲良/);
    assert.equal(searches.at(-1)!.fallback, undefined);
    duitangEnabled = false;
    const beforeDisabled = searches.length;
    await turn("别用Pinterest了，用堆糖");
    assert.equal(searches.length, beforeDisabled);
    assert.match(sent.at(-1)!, /duitang.*不可用/);
  });
});

describe("Pinterest candidate fallback", () => {
  it("passes JPEG and WebP bytes through the shared QQ send and receipt handling", async (t) => {
    clearImageSearchCache();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 4, 5]);
    const webp = Buffer.from("RIFF4567WEBPVP8Xdelivery-fixture");
    resetImageMediaServiceForTests(new ImageMediaService({}, {
      providers: [{ id: "pinterest", async search() {
        return [["pinterest:kitten-jpeg", "jpg"], ["pinterest:kitten-webp", "webp"]].map(([id, ext]) => ({
          id, provider: "pinterest", url: `https://i.pinimg.com/kitten.${ext}`, title: "kitten cat 猫猫",
        }));
      } }],
      resolveHost: async () => {},
      fetchImpl: async (url) => new Response(new Uint8Array(String(url).endsWith(".webp") ? webp : jpeg), {
        headers: { "content-type": "application/octet-stream" },
      }),
    }));
    t.after(() => resetImageMediaServiceForTests(undefined));
    const config = defaultConfig();
    config.allowlist.c2cMode = "open";
    const transport = new QqTransport({ appId: "fixture", appSecret: "fixture" }, config);
    const delivered: Buffer[] = [];
    Object.assign(transport, { bot: {
      async sendImage(_target: ReplyTarget, { buffer }: { buffer: Buffer }) {
        delivered.push(buffer);
        return { message: { id: `receipt-${delivered.length}` } };
      },
      async sendText() { return { id: "summary" }; },
    } });
    const runtime = new BridgeRuntime();
    Object.assign(runtime, { config, transport, reloadConfig() {}, schedulePersistActive() {} });
    const target = { scope: "c2c", targetId: "pinterest-formats", msgId: "fixture" } as const;
    await runtime.handleQqMessage("来两张猫猫照片", target, "pinterest-formats");
    assert.deepEqual(delivered, [jpeg, webp]);
    const sent = listBridgeActions("c2c:pinterest-formats").find((action) => action.status === "sent");
    assert.deepEqual(sent?.images?.map((image) => [image.qqMessageId, image.contentSha256]), [
      ["receipt-1", hashImageBytes(jpeg)], ["receipt-2", hashImageBytes(webp)],
    ]);
  });

  it("keeps valid images, skips blocked or invalid bytes, and fills with DDGS replenishment once", async () => {
    clearImageSearchCache();
    const calls: string[] = [];
    const downloads: string[] = [];
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const webp = Buffer.from("RIFF0123WEBPVP8Xfixture");
    const blocked = Buffer.concat([jpg, Buffer.from("Pinterest global block")]);
    blacklistImage({ contentSha256: hashImageBytes(blocked) });
    const title = "Kim Chaewon and Miyawaki Sakura in Hong Kong Disneyland";
    const pin = (id: string, text = title) => ({ provider: "pinterest" as const, id, url: `https://i.pinimg.com/${id}`, title: text });
    const pinterest: ImageSearchProvider = { id: "pinterest", async search({ queries }) {
      calls.push(`pinterest:${queries[0]}`);
      return calls.length === 1 ? [pin("first.webp"), pin("first.webp"), pin("blocked.jpg"), pin("bad.jpg"), pin("solo.jpg", "Kim Chaewon")] : [];
    } };
    const ddgs = new DdgsImageProvider({ async runScript(query, _limit, _timeout, page) {
      calls.push(`ddgs:${query}:${page}`);
      return { ok: true, results: [{ image: "https://example.com/good.jpg", title }] };
    } });
    const service = new ImageMediaService({}, {
      providers: [pinterest, ddgs], resolveHost: async () => {}, async fetchImpl(input) {
        const url = String(input);
        downloads.push(url);
        if (url.endsWith("bad.jpg")) return new Response(null, { status: 404 });
        const bytes = url.endsWith("blocked.jpg") ? blocked : url.endsWith(".webp") ? webp : jpg;
        return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/octet-stream" } });
      },
    });
    const context = {};
    const results = await service.findAndDownloadMany("金采源和宫胁咲良在香港迪士尼拍的合照", "pinterest-partial", {
      count: 2, context, provider: "pinterest", fallbackToDdgs: true,
    });
    assert.deepEqual(results.map((result) => result.ok && result.delivery === "image" && [result.hit.provider, result.downloaded.contentType]), [
      ["pinterest", "image/webp"], ["ddgs", "image/jpeg"],
    ]);
    const fallbackIndex = calls.findIndex((entry) => entry.startsWith("ddgs:"));
    assert.ok(fallbackIndex > 0);
    assert.ok(calls.slice(fallbackIndex).every((entry) => entry.startsWith("ddgs:")));
    assert.ok(calls.slice(fallbackIndex).length <= 4);
    assert.ok(calls.find((entry) => /^ddgs:.*(?:香港迪士尼|Hong Kong Disneyland)/i.test(entry)));
    assert.equal(downloads.filter((url) => url.endsWith("first.webp")).length, 1);
    assert.ok(!downloads.some((url) => url.endsWith("solo.jpg")));
    assert.ok(downloads.some((url) => url.endsWith("blocked.jpg")));
    const callsBefore = calls.length;
    await service.findAndDownload("金采源和宫胁咲良在香港迪士尼拍的合照", "pinterest-partial", { context, provider: "pinterest", fallbackToDdgs: true });
    assert.ok(calls.slice(callsBefore).every((entry) => entry.startsWith("ddgs:")));
  });

  it("honors strict pins and a shared expired deadline", async () => {
    clearImageSearchCache();
    let ddgsCalls = 0;
    const service = new ImageMediaService({}, { providers: [{ id: "pinterest", async search() { return []; } },
      new DdgsImageProvider({ async runScript() { ddgsCalls++; return { ok: true, results: [] }; } })] });
    assert.equal((await service.findAndDownload("cat", "strict-pinterest", { provider: "pinterest" })).ok, false);
    assert.equal(ddgsCalls, 0);
    assert.equal((await service.findAndDownload("cat", "expired-pinterest", { context: { deadline: Date.now() - 1 } })).ok, false);
    assert.equal(ddgsCalls, 0);
  });
});
