import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CodexAppServerClient } from "../src/codex/app-server-client.js";
import { createAdapter } from "../src/adapters/registry.js";
import { defaultConfig } from "../src/config/store.js";
import { CodexAppServerAdapter } from "../src/adapters/codex-app-server.js";
import { QQ_REPLY_SCHEMA } from "../src/codex/qq-replies.js";

function fakeAppServer(options: { finalText?: string; rejectSchema?: boolean; commentary?: boolean; hang?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter();
  let buf = "";
  let turnCount = 0;
  const schemaRequests: unknown[] = [];

  const write = (obj: unknown) => {
    stdout.write(JSON.stringify(obj) + "\n");
  };

  stdin.on("data", (chunk: Buffer | string) => {
    buf += String(chunk);
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === "initialize") {
        write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
      } else if (msg.method === "thread/start") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { thread: { id: "thread-1", ephemeral: msg.params?.ephemeral === true } },
        });
        write({
          jsonrpc: "2.0",
          method: "thread/started",
          params: { thread: { id: "thread-1" } },
        });
      } else if (msg.method === "thread/resume") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { thread: { id: msg.params?.threadId ?? "thread-1" } },
        });
      } else if (msg.method === "turn/start") {
        schemaRequests.push(msg.params?.outputSchema);
        if (options.rejectSchema && msg.params?.outputSchema) {
          write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "outputSchema unsupported" } });
          continue;
        }
        turnCount++;
        const turnId = `turn-${turnCount}`;
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { turn: { id: turnId, status: "inProgress" } },
        });
        write({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: turnId } } });
        if (options.hang) continue;
        if (options.commentary) write({
          jsonrpc: "2.0", method: "item/completed",
          params: { item: { type: "agentMessage", text: "internal progress", phase: "commentary" } },
        });
        const text = options.finalText ?? (turnCount === 1 ? "APP_PONG" : "APP_PONG2");
        write({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { delta: text.slice(0, 3) },
        });
        write({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { delta: text.slice(3) },
        });
        write({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            item: { type: "agentMessage", text, phase: "final_answer" },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            tokenUsage: {
              last: {
                inputTokens: 100,
                cachedInputTokens: 40,
                outputTokens: 5,
                reasoningOutputTokens: 2,
              },
            },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { turn: { id: turnId, status: "completed" } },
        });
      } else if (msg.method === "model/list") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { models: [{ id: "gpt-5.3-codex", name: "GPT" }] },
        });
      } else if (msg.id != null) {
        write({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }
  });

  return {
    stdin,
    stdout,
    stderr,
    pid: 5252,
    killed: false,
    kill: () => {
      ee.emit("exit", 0, null);
      return true;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => ee.on(event, listener),
    once: (event: string, listener: (...args: unknown[]) => void) => ee.once(event, listener),
    getTurnCount: () => turnCount,
    schemaRequests,
  };
}

describe("Codex QQ structured and ephemeral turns", () => {
  async function setup(t: { after(fn: () => Promise<void>): void }, options: Parameters<typeof fakeAppServer>[0]) {
    const fake = fakeAppServer(options);
    const client = new CodexAppServerClient({ command: "fake", cwd: process.cwd(), spawnProcess: async () => fake });
    await client.start();
    t.after(async () => { await client.stop(); });
    const adapter = new CodexAppServerAdapter({ command: "fake" });
    Object.assign(adapter, { client, resolveThread: async () => "thread-1" });
    return { fake, adapter };
  }

  it("accepts one validated final envelope and excludes commentary and deltas", async (t) => {
    const expected = ["第一段\n\n- 一项", "还想聊什么？"];
    const { fake, adapter } = await setup(t, { finalText: JSON.stringify({ messages: expected }), commentary: true });
    let messages: string[] | undefined;
    const result = await adapter.sendAndCollect("你好", "s", { onReplyMessages: (value) => { messages = value; } });
    assert.deepEqual(fake.schemaRequests, [QQ_REPLY_SCHEMA]);
    assert.deepEqual(messages, expected);
    assert.equal(result, expected.join("\n\n"));
  });

  for (const malformed of ['{"messages":["a","b","c"]}', '{"messages":["a",42]}', '{"wrong":"shape"}', '{"messages":["truncated']) {
    it(`does not deliver malformed output ${malformed}`, async (t) => {
      const { adapter } = await setup(t, { finalText: malformed });
      const result = await adapter.sendAndCollect("你好", "s", { onReplyMessages: () => assert.fail("invalid output") });
      assert.match(result, /no assistant message/);
    });
  }

  it("falls back to one prose response on explicit schema rejection", async (t) => {
    const prose = "第一段\n\n第二段";
    const { fake, adapter } = await setup(t, { finalText: prose, rejectSchema: true, commentary: true });
    const hooks = { onReplyMessages: () => assert.fail("plain text must not be split") };
    assert.equal(await adapter.sendAndCollect("你好", "s", hooks), prose);
    assert.equal(await adapter.sendAndCollect("再聊一下", "s", hooks), prose);
    assert.deepEqual(fake.schemaRequests, [QQ_REPLY_SCHEMA, undefined, undefined]);
    assert.equal(fake.getTurnCount(), 2);
  });

  it("times out a restricted aside without retaining a live turn or changing the conversation session", async (t) => {
    const { fake, adapter } = await setup(t, { hang: true });
    assert.equal(await adapter.sendQqAside("给一个简短的回应", { timeoutMs: 30 }), undefined);
    assert.equal(fake.getTurnCount(), 1);
    assert.equal(adapter.getSessionId(), undefined);
    assert.equal(await adapter.sendQqAside("不要重试", { timeoutMs: 30 }), undefined);
    assert.equal(fake.getTurnCount(), 1);
  });
});

describe("CodexAppServerClient — process reuse + parsing", () => {
  it("reuses one process across two turns and extracts assistant text only", async () => {
    let spawnCount = 0;
    let fake: ReturnType<typeof fakeAppServer>;
    const client = new CodexAppServerClient({
      command: "codex",
      cwd: process.cwd(),
      spawnProcess: async () => {
        spawnCount++;
        fake = fakeAppServer();
        return fake;
      },
    });

    await client.start();
    const { threadId } = await client.threadStart();
    const r1 = await client.turnStart(threadId, "ping1");
    const r2 = await client.turnStart(threadId, "ping2");

    assert.equal(spawnCount, 1);
    assert.equal(fake!.getTurnCount(), 2);
    assert.equal(r1.text, "APP_PONG");
    assert.equal(r2.text, "APP_PONG2");
    assert.equal(r1.usage?.inputTokens, 100);
    assert.equal(r1.usage?.cachedInputTokens, 40);
    assert.doesNotMatch(r1.text, /jsonrpc|turn\/completed|thread\//);
    await client.stop();
  });

  it("rejects approval server requests without hanging", async () => {
    const client = new CodexAppServerClient({
      command: "codex",
      cwd: process.cwd(),
      spawnProcess: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const ee = new EventEmitter();
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
              // Server request for approval
              stdout.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 99,
                  method: "execCommandApproval",
                  params: { command: "rm -rf /" },
                }) + "\n",
              );
            } else if (msg.id === 99 || (msg as { error?: unknown }).error) {
              // client responded with error — ok
            } else if (msg.id != null) {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
            }
          }
        });
        return {
          stdin,
          stdout,
          stderr,
          pid: 1,
          killed: false,
          kill: () => {
            ee.emit("exit", 0, null);
            return true;
          },
          on: (e: string, l: (...a: unknown[]) => void) => ee.on(e, l),
          once: (e: string, l: (...a: unknown[]) => void) => ee.once(e, l),
        };
      },
    });
    await client.start();
    await new Promise((r) => setTimeout(r, 50));
    await client.stop();
  });
});

describe("CodexAppServerClient — empty-turn aggregation", () => {
  function spawnMode(mode: "delta-only" | "tool-only" | "completed-wins") {
    return async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const ee = new EventEmitter();
      let buf = "";
      const write = (obj: unknown) => {
        stdout.write(JSON.stringify(obj) + "\n");
      };
      stdin.on("data", (chunk: Buffer | string) => {
        buf += String(chunk);
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
          };
          if (msg.method === "initialize") {
            write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
          } else if (msg.method === "thread/start") {
            write({
              jsonrpc: "2.0",
              id: msg.id,
              result: { thread: { id: "t-empty" } },
            });
          } else if (msg.method === "turn/start") {
            write({
              jsonrpc: "2.0",
              id: msg.id,
              result: { turn: { id: "turn-e", status: "inProgress" } },
            });
            if (mode === "delta-only") {
              write({
                jsonrpc: "2.0",
                method: "item/agentMessage/delta",
                params: { delta: "Hello" },
              });
              write({
                jsonrpc: "2.0",
                method: "item/agentMessage/delta",
                params: { delta: " from deltas" },
              });
            } else if (mode === "tool-only") {
              write({
                jsonrpc: "2.0",
                method: "item/completed",
                params: {
                  item: {
                    type: "web_search",
                    query: "x",
                    action: { type: "search", query: "x" },
                  },
                },
              });
            } else {
              write({
                jsonrpc: "2.0",
                method: "item/agentMessage/delta",
                params: { delta: "DELTA_SHOULD_NOT_WIN" },
              });
              write({
                jsonrpc: "2.0",
                method: "item/completed",
                params: {
                  item: {
                    type: "agentMessage",
                    text: "COMPLETED_WINS",
                    phase: "final_answer",
                  },
                },
              });
            }
            write({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { turn: { id: "turn-e", status: "completed" } },
            });
          } else if (msg.id != null) {
            write({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
      });
      return {
        stdin,
        stdout,
        stderr,
        pid: 9001,
        killed: false,
        kill: () => {
          ee.emit("exit", 0, null);
          return true;
        },
        on: (e: string, l: (...a: unknown[]) => void) => ee.on(e, l),
        once: (e: string, l: (...a: unknown[]) => void) => ee.once(e, l),
      };
    };
  }

  it("falls back to streamed deltas when no completed agentMessage arrives", async () => {
    const client = new CodexAppServerClient({
      command: "codex",
      cwd: process.cwd(),
      restricted: false,
      spawnProcess: spawnMode("delta-only"),
    });
    await client.start();
    const { threadId } = await client.threadStart();
    const r = await client.turnStart(threadId, "hi");
    assert.equal(r.text, "Hello from deltas");
    await client.stop();
  });

  it("stays empty for tool-only turns (no invented assistant text)", async () => {
    const client = new CodexAppServerClient({
      command: "codex",
      cwd: process.cwd(),
      restricted: true,
      spawnProcess: spawnMode("tool-only"),
    });
    await client.start();
    const { threadId } = await client.threadStart();
    const r = await client.turnStart(threadId, "search something");
    assert.equal(r.text, "");
    assert.equal(r.webSearchCompleted, true);
    await client.stop();
  });

  it("prefers completed agentMessage over deltas", async () => {
    const client = new CodexAppServerClient({
      command: "codex",
      cwd: process.cwd(),
      restricted: false,
      spawnProcess: spawnMode("completed-wins"),
    });
    await client.start();
    const { threadId } = await client.threadStart();
    const r = await client.turnStart(threadId, "hi");
    assert.equal(r.text, "COMPLETED_WINS");
    assert.doesNotMatch(r.text, /DELTA/);
    await client.stop();
  });
});

describe("Codex registry transport selection", () => {
  it("defaults to oneshot CodexAdapter", () => {
    const cfg = defaultConfig();
    const adapter = createAdapter("codex", cfg);
    assert.equal(adapter.displayName, "Codex CLI");
  });

  it("selects app-server adapter when transport=app-server", () => {
    const cfg = defaultConfig();
    cfg.agents.codex.transport = "app-server";
    const adapter = createAdapter("codex", cfg);
    assert.ok(adapter instanceof CodexAppServerAdapter);
  });
});
