import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  fingerprintSenderId,
  formatGroupSpeakerPrefix,
  formatGroupTurnContextNote,
  looksLikeContextualFollowUp,
  looksLikeIndependentQuestion,
  looksLikeUserCorrection,
  stripGroupContextNotes,
} from "../src/bridge/group-context.js";
import {
  stripBridgeActionsTurnNote,
  stripModelPromptMetadata,
  formatBridgeActionsTurnNote,
  recordBridgeAction,
  clearBridgeActionsForTests,
} from "../src/bridge/recent-actions.js";
import {
  clearImageLocksForTests,
  withConversationImageLock,
} from "../src/media/image-lock.js";
import { PERSONA_SYSTEM_FRAMING_CODEX_RESTRICTED } from "../src/persona/default.js";
import { buildSessionContext } from "../src/memory/context.js";
import { MemoryStore } from "../src/memory/store.js";
import { DEFAULT_MEMORY_CONFIG } from "../src/memory/types.js";

describe("group context — speaker + topic heuristics", () => {
  it("attributes speakers without splitting conversations", () => {
    assert.equal(fingerprintSenderId("ABCDEF1234567890"), "ABCDEF123456");
    assert.match(formatGroupSpeakerPrefix("user-open-1"), /\[QQ group member id=/);
  });

  it("marks independent questions and corrections; keeps genuine follow-ups", () => {
    assert.equal(looksLikeIndependentQuestion("谁是世界上杀人最多的人"), true);
    assert.equal(looksLikeIndependentQuestion("现实里的呢"), true);
    assert.equal(looksLikeIndependentQuestion("i wanna be your ___"), true);
    assert.equal(looksLikeIndependentQuestion("换一张"), false);
    assert.equal(looksLikeContextualFollowUp("刚才那首呢"), true);
    assert.equal(looksLikeContextualFollowUp("继续说"), true);
    assert.equal(looksLikeUserCorrection("不对，我问的是现实里的"), true);
    assert.equal(looksLikeIndependentQuestion("不对，我问的是现实里的"), false);
  });

  it("builds a group turn note that prefers the current speaker/task", () => {
    const note = formatGroupTurnContextNote({
      senderId: "member-A-openid",
      userText: "谁是世界上杀人最多的人",
    });
    assert.match(note, /Current speaker id=/);
    assert.match(note, /new active task/i);
    assert.match(note, /may be wrong/);

    const follow = formatGroupTurnContextNote({
      senderId: "member-B",
      userText: "刚才那句歌词呢",
    });
    assert.doesNotMatch(follow, /new active task/i);

    const fix = formatGroupTurnContextNote({
      senderId: "member-A",
      userText: "不对，我说的是现实里的",
    });
    assert.match(fix, /correcting/);
  });

  it("strips group notes before Memory archival", () => {
    const body = "谁是世界上杀人最多的人";
    const wrapped = `${formatGroupTurnContextNote({
      senderId: "abc",
      userText: body,
    })}\n\n${formatGroupSpeakerPrefix("abc")} ${body}`;
    assert.equal(stripGroupContextNotes(wrapped).trim(), body);

    const withActions =
      "[Bridge actions — not your tools. Trust only the facts below.]\n" +
      '1. [2026-01-01T00:00:00Z] IMAGE_SENT query="猫"\n\n' +
      wrapped;
    assert.equal(stripModelPromptMetadata(withActions).trim(), body);
    assert.equal(
      stripBridgeActionsTurnNote(
        "[Bridge actions — x]\n1. [t] IMAGE_SENT query=\"a\"\n\nhi",
      ),
      "hi",
    );
  });
});

describe("group context — interleaved users (shared thread, labeled turns)", () => {
  it("Sequence 6 style: song then unrelated history question gets independent-task note", () => {
    const song = formatGroupTurnContextNote({
      senderId: "u1",
      userText: "stay in the middle 下一句是什么",
    });
    // lyric fill / question → independent when not a follow-up cue
    assert.match(song, /Group context/);

    const hist = formatGroupTurnContextNote({
      senderId: "u2",
      userText: "谁是世界上杀人最多的人",
    });
    assert.match(hist, /new active task/i);

    const cont = formatGroupTurnContextNote({
      senderId: "u1",
      userText: "刚才那首呢",
    });
    assert.doesNotMatch(cont, /new active task/i);
  });

  it("Codex framing warns about shared groups and fallible prior replies", () => {
    assert.match(PERSONA_SYSTEM_FRAMING_CODEX_RESTRICTED, /Prior assistant replies/);
    assert.match(PERSONA_SYSTEM_FRAMING_CODEX_RESTRICTED, /group chats/i);
  });

  it("Memory recent window labels prior assistant replies as fallible", () => {
    const store = new MemoryStore({ dbPath: ":memory:" });
    store.commitTurnPair({
      conversationId: "group:g1",
      userText: "stay in the middle",
      assistantText: "Ice Cream",
    });
    store.commitTurnPair({
      conversationId: "group:g1",
      userText: "谁是世界上杀人最多的人",
      assistantText: "still talking about LoL",
    });
    const bundle = buildSessionContext(store, "group:g1", DEFAULT_MEMORY_CONFIG);
    assert.match(bundle.memorySection, /Assistant \(prior reply, may be wrong\)/);
    store.close();
  });
});

describe("image concurrency — per-conversation lock", () => {
  beforeEach(() => {
    clearImageLocksForTests();
    clearBridgeActionsForTests();
  });

  it("serializes concurrent ops for the same conversationId", async () => {
    const order: string[] = [];
    const conv = "group:lock-1";
    const a = withConversationImageLock(conv, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 40));
      order.push("a-end");
      return "a";
    });
    const b = withConversationImageLock(conv, async () => {
      order.push("b-start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("b-end");
      return "b";
    });
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra, "a");
    assert.equal(rb, "b");
    assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
  });

  it("does not block a different conversation", async () => {
    const order: string[] = [];
    const p1 = withConversationImageLock("group:A", async () => {
      order.push("A1");
      await new Promise((r) => setTimeout(r, 30));
      order.push("A2");
    });
    const p2 = withConversationImageLock("group:B", async () => {
      order.push("B1");
      await new Promise((r) => setTimeout(r, 5));
      order.push("B2");
    });
    await Promise.all([p1, p2]);
    assert.ok(order.indexOf("B1") < order.indexOf("A2"));
  });

  it("records requesterId on Bridge image actions for group attribution", () => {
    recordBridgeAction({
      kind: "image_search_send",
      status: "sent",
      conversationId: "group:g-attr",
      requesterId: "member-openid-xyz",
      query: "张元英",
      delivered: true,
      requestedCount: 1,
      confirmedSentCount: 1,
    });
    const note = formatBridgeActionsTurnNote("group:g-attr");
    assert.match(note, /requester=/);
    assert.match(note, /张元英/);
  });
});
