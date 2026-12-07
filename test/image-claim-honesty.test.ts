import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearBridgeActionsForTests,
  formatBridgeActionsTurnNote,
  listBridgeActions,
  recordBridgeAction,
  resetBridgeActionsStoreFileForTests,
  shouldInjectBridgeActionsTurnNote,
} from "../src/bridge/recent-actions.js";
import {
  formatGroupTurnContextNote,
  looksLikeCasualReaction,
} from "../src/bridge/group-context.js";
import { imagePresenceNoteForModel } from "../src/media/receive.js";
import { BridgeRuntime, resetRuntimeForTests } from "../src/bridge/runtime.js";
import { saveConfig, defaultConfig } from "../src/config/store.js";
import {
  ImageMediaService,
  resetImageMediaServiceForTests,
} from "../src/media/index.js";
import type { AgentAdapter, AgentTurnHooks, AgentTurnOptions } from "../src/types.js";
import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { PipelineTrace } from "../src/bridge/pipeline-trace.js";
import { MemoryManager, resetMemoryManagerForTests } from "../src/memory/manager.js";
import {
  CultureManager,
  resetCultureManagerForTests,
} from "../src/culture/manager.js";
import { MemoryStore } from "../src/memory/store.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qqbridge-claim-"));
}

class CaptureAdapter implements AgentAdapter {
  readonly kind = "codex" as const;
  readonly displayName = "Fake Codex";
  readonly supportsSessionResume = true;
  sent: string[] = [];
  onOutput(): void {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  getSessionId(): string | undefined {
    return "sess-claim";
  }
  async send(message: string): Promise<void> {
    await this.sendAndCollect(message, "sess-claim");
  }
  async sendAndCollect(
    message: string,
    _sessionId: string,
    hooks?: AgentTurnHooks,
    _turn?: AgentTurnOptions,
  ): Promise<string> {
    this.sent.push(message);
    hooks?.onSpawn?.();
    hooks?.onFinal?.();
    return "嗯？";
  }
}

describe("image-claim honesty — gate + framing", () => {
  it("injects Bridge notes only for delivery / image questions", () => {
    assert.equal(shouldInjectBridgeActionsTurnNote("笨蛋"), false);
    assert.equal(shouldInjectBridgeActionsTurnNote("哈哈"), false);
    assert.equal(shouldInjectBridgeActionsTurnNote("嗯"), false);
    assert.equal(shouldInjectBridgeActionsTurnNote("今天天气怎么样"), false);
    assert.equal(shouldInjectBridgeActionsTurnNote("那你刚刚发的什么？"), true);
    assert.equal(shouldInjectBridgeActionsTurnNote("发成功了吗"), true);
    assert.equal(shouldInjectBridgeActionsTurnNote("你发的那张图是谁"), true);
  });

  it("marks 笨蛋 as casual reaction with anti-delivery group note", () => {
    assert.equal(looksLikeCasualReaction("笨蛋"), true);
    const note = formatGroupTurnContextNote({
      senderId: "member-B",
      userText: "笨蛋",
    });
    assert.match(note, /casual chat\/reaction/i);
    assert.match(note, /Do not invent a new image delivery/);
    assert.match(note, /Member-uploaded/);
    assert.match(note, /Do not claim a photo shows specific people/);
  });

  it("member attachment note is not a Bridge delivery", () => {
    const n = imagePresenceNoteForModel(1);
    assert.match(n, /不是 Bridge 搜图投递/);
    assert.match(n, /成员上传/);
    assert.doesNotMatch(n, /\bIMAGE_SENT query=/);
  });
});

describe("image-claim honesty — multi-user sequence", () => {
  let dataDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    dataDir = tempDataDir();
    prev = process.env.QQBRIDGE_DATA_DIR;
    process.env.QQBRIDGE_DATA_DIR = dataDir;
    resetRuntimeForTests();
    resetBridgeActionsStoreFileForTests();
    clearBridgeActionsForTests();
    resetImageMediaServiceForTests(undefined);
    resetMemoryManagerForTests(
      new MemoryManager({
        store: new MemoryStore({ dbPath: ":memory:" }),
        config: { enabled: true, maintenanceIdleMs: 60_000 },
      }),
    );
    resetCultureManagerForTests(
      new CultureManager({
        dbPath: ":memory:",
        skipSeed: true,
        config: { enabled: true },
      }),
    );
    const cfg = defaultConfig();
    cfg.allowlist.c2cMode = "open";
    cfg.allowlist.groupMode = "open";
    cfg.bridge.requireApprovalForDangerous = false;
    cfg.bridge.images = { enabled: true, rateLimitPerMinute: 100 };
    saveConfig(cfg);
  });

  afterEach(() => {
    resetRuntimeForTests();
    resetImageMediaServiceForTests(undefined);
    resetMemoryManagerForTests(undefined);
    resetCultureManagerForTests(undefined);
    if (prev === undefined) delete process.env.QQBRIDGE_DATA_DIR;
    else process.env.QQBRIDGE_DATA_DIR = prev;
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("来张合照 → 换一张失败 → 成员发图 → User B「笨蛋」does not infer new success", async () => {
    const adapter = new CaptureAdapter();
    const texts: string[] = [];
    const images: string[] = [];
    let findCalls = 0;

    const runtime = new BridgeRuntime();
    (runtime as unknown as { adapter: AgentAdapter }).adapter = adapter;
    (runtime as unknown as { transport: Record<string, unknown> }).transport = {
      sendText: async (_t: ReplyTarget, text: string) => {
        texts.push(text);
        return true;
      },
      sendImageBuffer: async () => {
        images.push("sent");
        return true;
      },
      sendTyping: async () => undefined,
      isConnected: () => true,
      stop: async () => undefined,
    };

    resetImageMediaServiceForTests({
      enabled: true,
      findAndDownload: async (
        _q: string,
        _c: string,
        opts?: { preferDifferent?: boolean },
      ) => {
        findCalls += 1;
        if (opts?.preferDifferent) {
          return {
            ok: false as const,
            error: "暂时没有其他「张元英 + 李瑞书」相关结果了（可用链接有限）。",
          };
        }
        return {
          ok: true as const,
          delivery: "image" as const,
          hit: {
            id: "ddgs:duo1",
            provider: "ddgs" as const,
            title: "Wonyoung Leeseo together",
            url: "https://cdn.example.com/duo1.png",
            attribution: "via DDGS",
          },
          downloaded: {
            buffer: PNG_1X1,
            contentType: "image/png",
            finalUrl: "https://cdn.example.com/duo1.png",
            byteLength: PNG_1X1.length,
          },
          chatReply: "看看这张",
          attribution: "via DDGS",
          caption: "看看这张",
        };
      },
    } as unknown as ImageMediaService);

    const group = {
      scope: "group",
      targetId: "g-claim",
    } as ReplyTarget;
    const conv = "group:g-claim";

    // User A requests duo
    await runtime.handleQqMessage(
      "来张张元英和李瑞合照",
      group,
      "user-A",
      new PipelineTrace(),
      conv,
    );
    assert.equal(images.length, 1);
    assert.equal(findCalls, 1);
    assert.ok(
      listBridgeActions(conv).some((a) => a.status === "sent" && a.delivered),
    );
    assert.equal(adapter.sent.length, 0, "image path must not call Codex");

    // 换一张 ×2 → exhaustion (no new successful send)
    await runtime.handleQqMessage(
      "换一张",
      group,
      "user-A",
      new PipelineTrace(),
      conv,
    );
    await runtime.handleQqMessage(
      "换一张",
      group,
      "user-A",
      new PipelineTrace(),
      conv,
    );
    assert.equal(images.length, 1, "no additional bot image");
    assert.ok(findCalls >= 3);
    assert.ok(
      listBridgeActions(conv).some((a) => a.status === "search_failed"),
      "exhaustion must record search_failed, not sent",
    );
    assert.equal(adapter.sent.length, 0);

    // Another member sends an image (no text) — ack only; must not become IMAGE_SENT
    const actionsBeforeMember = listBridgeActions(conv).length;
    await runtime.handleQqMessage(
      "",
      group,
      "user-C",
      new PipelineTrace(),
      conv,
      [
        {
          content_type: "image/jpeg",
          url: "https://cdn.example.com/member-upload.jpg",
          filename: "member.jpg",
        },
      ],
    );
    assert.ok(texts.some((t) => /收到.*图片/.test(t)));
    assert.equal(listBridgeActions(conv).length, actionsBeforeMember);
    assert.equal(adapter.sent.length, 0);
    assert.equal(images.length, 1, "member upload must not change bot delivery");

    // User B: 笨蛋 — Codex turn must NOT get IMAGE_SENT / invent success
    await runtime.handleQqMessage(
      "笨蛋",
      group,
      "user-B",
      new PipelineTrace(),
      conv,
    );
    assert.equal(adapter.sent.length, 1);
    const prompt = adapter.sent[0]!;
    assert.doesNotMatch(prompt, /\bIMAGE_SENT query=/);
    assert.doesNotMatch(prompt, /IMAGE_SEARCH_FAILED/);
    assert.doesNotMatch(prompt, /\[Bridge actions/);
    assert.match(prompt, /笨蛋/);
    assert.match(prompt, /casual chat\/reaction/i);
    assert.match(prompt, /Do not invent a new image delivery/);
    assert.match(prompt, /Member-uploaded/);
    const sentOps = listBridgeActions(conv).filter(
      (a) => a.status === "sent" && a.delivered,
    );
    assert.equal(sentOps.length, 1);
    assert.equal(images.length, 1);

    // Contrast: asking about delivery still gets historical ops
    adapter.sent = [];
    await runtime.handleQqMessage(
      "那你刚刚发的什么？",
      group,
      "user-A",
      new PipelineTrace(),
      conv,
    );
    assert.equal(adapter.sent.length, 1);
    assert.match(adapter.sent[0]!, /\bIMAGE_SENT query=/);
    assert.match(adapter.sent[0]!, /op=ba_/);
    assert.match(adapter.sent[0]!, /metadata_only_not_visually_verified/);
    assert.match(adapter.sent[0]!, /historical Bridge ops/i);

    await runtime.stop();
  });
});

describe("image-claim honesty — turn note framing", () => {
  let dataDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    dataDir = tempDataDir();
    prev = process.env.QQBRIDGE_DATA_DIR;
    process.env.QQBRIDGE_DATA_DIR = dataDir;
    resetBridgeActionsStoreFileForTests();
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.QQBRIDGE_DATA_DIR;
    else process.env.QQBRIDGE_DATA_DIR = prev;
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("failed ops are explicit and not described as success", () => {
    recordBridgeAction({
      kind: "image_search_send",
      status: "search_failed",
      conversationId: "group:g",
      query: "张元英和李瑞合照",
      error: "暂时没有其他结果",
      delivered: false,
    });
    const note = formatBridgeActionsTurnNote("group:g");
    assert.match(note, /IMAGE_SEARCH_FAILED/);
    assert.doesNotMatch(note, /\bIMAGE_SENT query=/);
    assert.match(note, /not successes/i);
  });
});
