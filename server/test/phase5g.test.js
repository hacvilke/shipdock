import test from "node:test";
import assert from "node:assert/strict";

// Isolate data + secret BEFORE importing app code (config reads env at import).
delete process.env.HOST; // exercise the default bind (A-06)
process.env.ROFORGE_DATA_DIR = new URL("./tmp-data-phase5g", import.meta.url).pathname;
process.env.ROFORGE_SECRET = "unit-test-secret-g";

const { startServer } = await import("../src/index.js");
const { checkRate, _reset, _size } = await import("../src/ratelimit.js");
const { fetchUrl } = await import("../src/tools/urlfetch.js");

test("phase5g A-06: default bind is loopback, not 0.0.0.0", async (t) => {
  const server = await startServer(0);
  t.after(() => server.close());
  assert.equal(server.address().address, "127.0.0.1");
});

test("phase5g A-11: rate-limiter windows for stale keys are evicted", () => {
  _reset();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 5000; i++) checkRate(`stale-${i}`, 5, t0);
  assert.ok(_size() >= 5000);
  // A later call past the window triggers the sweep of expired keys.
  checkRate("fresh", 5, t0 + 120_000);
  assert.ok(_size() < 100, `stale keys must be evicted, size=${_size()}`);
});

test("phase5g A-06: login attempts are throttled (429 RATE_LIMITED)", async (t) => {
  _reset();
  const server = await startServer(0, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (u, p) =>
    fetch(`${base}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: p }),
    });
  const created = await post("victim1", "correct-horse-1");
  assert.equal(created.status, 200);
  let saw429 = false;
  for (let i = 0; i < 15; i++) {
    const r = await post("victim1", "wrong-password-x");
    if (r.status === 429) {
      saw429 = true;
      const j = await r.json();
      assert.equal(j.code, "RATE_LIMITED");
      break;
    }
    assert.equal(r.status, 401);
  }
  assert.ok(saw429, "wrong-password attempts must be throttled with 429");
});

// A-04/A-10 server mirror: streaming cap + completed SSRF ranges.
test("phase5g A-10: server url_fetch refuses mapped-IPv6/CGNAT pre-fetch", async (t) => {
  let fetched = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { fetched++; return new Response("x", { status: 200 }); };
  t.after(() => { globalThis.fetch = orig; });
  for (const u of ["http://[::ffff:7f00:1]/", "http://100.64.0.1/", "http://198.18.0.1/", "http://240.0.0.1/"]) {
    await assert.rejects(fetchUrl(u), (e) => e.code === "SSRF_BLOCKED", u);
  }
  assert.equal(fetched, 0);
});

test("phase5g A-04: server url_fetch stops reading at the byte cap", async (t) => {
  let produced = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (produced >= 8 * 1024 * 1024) { controller.close(); return; }
      const chunk = new Uint8Array(64 * 1024).fill(120);
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
  t.after(() => { globalThis.fetch = orig; });
  await assert.rejects(fetchUrl("https://93.184.216.34/big.txt"), (e) => e.code === "TOO_LARGE");
  assert.ok(produced <= 512 * 1024 + 2 * 64 * 1024, `stream must stop near the cap, produced=${produced}`);
});
