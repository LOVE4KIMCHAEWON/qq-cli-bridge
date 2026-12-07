import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { downloadImageSafely } from "../dist/media/download.js";
import { tryCreatePinterestProvider } from "../dist/media/providers/pinterest.js";

if (process.env.QQBRIDGE_PINTEREST_AUTHORIZED !== "1") {
  throw new Error("The Pinterest smoke test requires express authorization and QQBRIDGE_PINTEREST_AUTHORIZED=1");
}

const requests = [];
const provider = tryCreatePinterestProvider({
  enabled: true, authorized: true, sdkPath: process.env.QQBRIDGE_PINTEREST_SDK_PATH,
}, async (url, init) => {
  const start = performance.now();
  const response = await fetch(url, init);
  requests.push({ method: init?.method ?? "GET", status: response.status, ms: Math.round(performance.now() - start) });
  return response;
});
assert.ok(provider, "Point QQBRIDGE_PINTEREST_SDK_PATH to the pinned SDK's installed dist/index.js");

const query = process.argv[2] || "Kim Chaewon";
const search = { queries: [query], pageSize: 16, maxQueries: 1, timeoutMs: 8_000 };
try {
  const first = await provider.search(search);
  assert.ok(first.length > 0, "Guest search yielded no usable pin images");
  const next = await provider.search(search);
  assert.ok(next.length > 0, "Bookmark did not produce a new usable image");
  const ids = new Set(first.map((hit) => hit.id));
  assert.ok(next.every((hit) => !ids.has(hit.id)), "Repeated pin on bookmark page");
  assert.deepEqual(requests.map((request) => request.method), ["GET", "GET", "POST"]);
  const samples = [];
  for (const ext of [/\.(?:jpe?g)$/i, /\.webp$/i]) {
    const hit = [...first, ...next].find((item) => ext.test(new URL(item.url).pathname));
    if (!hit) continue;
    const downloaded = await downloadImageSafely(hit.url, {
      maxBytes: 5 * 1024 * 1024, timeoutMs: 5_000,
      async fetchImpl(url, init) {
        const response = await fetch(url, init);
        if ([301, 302, 303, 307, 308, 401, 403, 429].includes(response.status)) {
          await response.body?.cancel();
          throw new Error(`Stop on Pinterest CDN HTTP ${response.status}`);
        }
        return response;
      },
    });
    samples.push({ pinId: hit.pinId, type: downloaded.contentType, bytes: downloaded.byteLength });
  }
  console.log(JSON.stringify({ query, firstPage: first.length, newNextPage: next.length, requests, samples }));
} catch (error) {
  console.error(JSON.stringify({ query, requests, error: error.message }));
  process.exitCode = 1;
}
