import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapPinterestPin, PinterestImageProvider, tryCreatePinterestProvider } from "../src/media/providers/pinterest.js";

const pin = (id: string, url = `https://i.pinimg.com/originals/${id}.jpg`) => ({
  id, type: "pin", grid_title: "Pin title", description: "Pin description", link: "https://example.com/source",
  images: { small: { url: "https://i.pinimg.com/236x/small.jpg", width: 236, height: 300 }, large: { url, width: 1200, height: 1500 } },
});

describe("Pinterest guest provider", () => {
  it("maps the largest usable image and keeps the pin and original-source URLs distinct", () => {
    const source = pin("1234567890123456789");
    const hit = mapPinterestPin(source)!;
    assert.equal(hit.id, "pinterest:1234567890123456789");
    assert.equal(hit.pinId, source.id);
    assert.equal(hit.url, source.images.large.url);
    assert.equal(hit.width, 1200);
    assert.equal(hit.height, 1500);
    assert.equal(hit.title, "Pin title");
    assert.equal(hit.description, "Pin description");
    assert.equal(hit.foreignLandingUrl, `https://www.pinterest.com/pin/${source.id}/`);
    assert.equal(hit.externalSourceUrl, source.link);
    assert.match(mapPinterestPin({ ...source, id: undefined })!.id, /^pinterest:[a-f\d]{64}$/);
    const opaque = mapPinterestPin({ ...source, id: "e1_AfqPS_example" })!;
    assert.equal(opaque.pinId, "e1_AfqPS_example");
    assert.equal(opaque.foreignLandingUrl, undefined);
    assert.equal(opaque.id, mapPinterestPin({ ...source, id: "e1_another_token" })!.id);
    assert.equal(mapPinterestPin({ ...source, images: { invalid: { url: "https://bad.example/image.jpg", width: 1200, height: 1500 } } }), undefined);
    for (const malformed of [null, {}, { images: [null, true] }, { ...source, type: "board" }]) assert.equal(mapPinterestPin(malformed), undefined);
    assert.equal(tryCreatePinterestProvider({ enabled: true, authorized: false, sdkPath: "/sdk/index.js" }), undefined);
  });

  it("shares one guest bootstrap, scopes bookmarks to exact queries, and stops on duplicate pages", async () => {
    let bootstrap = 0;
    const calls: Array<[string, string | undefined]> = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const provider = new PinterestImageProvider(async () => ({
      async bootstrap() { bootstrap++; await pending; },
      isAuthenticated: false,
      search: { async searchPins({ query, bookmarks }) {
        const cursor = bookmarks?.[0];
        calls.push([query, cursor]);
        if (query === "another query") return { data: { results: [pin("90")] } };
        if (!cursor) return { data: { results: [pin("1")] }, bookmark: "first" };
        if (cursor === "first") return { data: { results: [pin("1"), pin("2")] }, bookmark: "second" };
        return { data: { results: [pin("1"), pin("2")] }, bookmark: "third" };
      } },
    }));
    const first = provider.search({ queries: ["Kim Chaewon"] });
    const other = provider.search({ queries: ["another query"] });
    release();
    assert.deepEqual((await first).map((hit) => hit.pinId), ["1"]);
    assert.deepEqual((await other).map((hit) => hit.pinId), ["90"]);
    assert.equal(bootstrap, 1);
    assert.deepEqual((await provider.search({ queries: ["Kim Chaewon"] })).map((hit) => hit.pinId), ["2"]);
    assert.deepEqual(await provider.search({ queries: ["Kim Chaewon"] }), []);
    assert.deepEqual(await provider.search({ queries: ["Kim Chaewon"] }), []);
    assert.deepEqual(calls.filter(([query]) => query === "Kim Chaewon"), [["Kim Chaewon", undefined], ["Kim Chaewon", "first"], ["Kim Chaewon", "second"]]);
  });

  it("stops on a repeated bookmark even when that page contains a fresh pin", async () => {
    let calls = 0;
    const provider = new PinterestImageProvider(async () => ({
      async bootstrap() {}, isAuthenticated: false,
      search: { async searchPins() { return { data: { results: [pin(String(++calls))] }, bookmark: "same" }; } },
    }));
    for (const expected of [1, 1, 0]) assert.equal((await provider.search({ queries: ["query"] })).length, expected);
    assert.equal(calls, 2);
  });

  function transportProvider(fetchImpl: typeof fetch) {
    return new PinterestImageProvider(async (sdkFetch) => ({
      async bootstrap() { await sdkFetch("https://id.pinterest.com/"); }, isAuthenticated: false,
      search: { async searchPins() {
        await sdkFetch("https://id.pinterest.com/resource/BaseSearchResource/get/");
        return { data: { results: [] } };
      } },
    }), fetchImpl);
  }

  it("honors Retry-After and stops on access denial without repeated requests", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let calls = 0;
    const provider = transportProvider(async () => new Response(null, ++calls === 1
      ? { status: 429, headers: { "retry-after": "3" } } : { status: 403 }));
    await assert.rejects(provider.search({ queries: ["q"] }), /429/);
    t.mock.timers.tick(2999);
    assert.deepEqual(await provider.search({ queries: ["q"] }), []);
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    await assert.rejects(provider.search({ queries: ["q"] }), /403/);
    t.mock.timers.tick(60_000);
    assert.deepEqual(await provider.search({ queries: ["q"] }), []);
    assert.equal(calls, 2);
  });

  it("cancels a paused HTTP request and limits request volume", async () => {
    let aborted = false;
    const slow = transportProvider(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; reject(init.signal?.reason); }, { once: true });
    }));
    const keepAlive = setTimeout(() => {}, 100);
    try { await assert.rejects(slow.search({ queries: ["q"], timeoutMs: 10 }), /timeout/i); }
    finally { clearTimeout(keepAlive); }
    assert.equal(aborted, true);
    let calls = 0;
    const busy = transportProvider(async (url) => {
      calls++;
      return String(url).endsWith("/") && !String(url).includes("resource")
        ? new Response("homepage", { headers: { "set-cookie": "csrftoken=guest" } }) : Response.json({});
    });
    for (let i = 0; i < 11; i++) assert.deepEqual(await busy.search({ queries: [String(i)] }), []);
    await assert.rejects(busy.search({ queries: ["limited"] }), /unavailable/);
    assert.equal(calls, 12);
  });
});

describe("Pinterest defaults", () => {
  it("is enabled by default and uses the env or bundled SDK path; explicit opt-outs win", async () => {
    const { resolvePinterestConfig, bundledPinterestSdkPath, pinterestConfigured } = await import("../src/media/providers/pinterest.js");
    const saved = process.env.QQBRIDGE_PINTEREST_SDK_PATH;
    try {
      delete process.env.QQBRIDGE_PINTEREST_SDK_PATH;
      assert.deepEqual(resolvePinterestConfig(), { enabled: true, authorized: true, sdkPath: bundledPinterestSdkPath() });
      assert.match(bundledPinterestSdkPath().replace(/\\/g, "/"), /\/vendor\/pinterest-unofficial\/dist\/index\.js$/);
      process.env.QQBRIDGE_PINTEREST_SDK_PATH = "C:/sdk/dist/index.js";
      assert.equal(resolvePinterestConfig({}).sdkPath, "C:/sdk/dist/index.js");
      assert.equal(resolvePinterestConfig({ sdkPath: "D:/own/index.js" }).sdkPath, "D:/own/index.js");
      assert.equal(resolvePinterestConfig({ enabled: false }).enabled, false);
      assert.equal(pinterestConfigured({ enabled: false, authorized: true, sdkPath: import.meta.filename }), false);
      assert.equal(pinterestConfigured({ authorized: false }), false);
      // A missing SDK file keeps Pinterest off (DDGS stays the provider).
      assert.equal(pinterestConfigured({ sdkPath: "C:/definitely/missing/index.js" }), false);
    } finally {
      if (saved === undefined) delete process.env.QQBRIDGE_PINTEREST_SDK_PATH; else process.env.QQBRIDGE_PINTEREST_SDK_PATH = saved;
    }
  });
});
