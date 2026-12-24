// Phase 4 Milestone F: Open Cloud publishing — local validation (incl. the
// documented 10 MiB limit), request shape, confirmed-success-only results,
// typed credential-free HTTP errors, and timeout handling. All HTTP is
// mocked; no live Roblox calls, no real credentials (fake strings only).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PUBLISH_SIZE_LIMIT_BYTES,
  PublishError,
  findUnsupportedPublishClasses,
  publishConfig,
  publishPlaceFile,
  validatePublishFile,
} from "../src/place/publish.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");
const XML_FILE = path.join(FIX, "game.rbxlx");
const BIN_FILE = path.join(FIX, "game.rbxl");
const FAKE_KEY = "fake-test-key-do-not-log";
const CFG = { robloxOpenCloudKey: FAKE_KEY, robloxUniverseId: "111", robloxPlaceId: "222" };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-publish-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Fake fetch that records calls and returns a canned response. `headers`
// mimics the Fetch Headers get() subset publish.js uses.
function fakeFetch(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const okResponse = (versionNumber = 7) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({ versionNumber }),
});

const errResponse = (status, body = { message: "server detail" }, headerValue = null) => ({
  ok: false,
  status,
  headers: { get: () => headerValue },
  json: async () => body,
});

test("publish: Published sends xml+key correctly and returns the confirmed version", async () => {
  const fetchImpl = fakeFetch(okResponse(42));
  const r = await publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl });
  assert.equal(r.versionNumber, 42);
  assert.equal(r.versionType, "Published");
  assert.equal(r.universeId, "111");
  assert.equal(r.placeId, "222");
  assert.ok(r.bytes > 1000);
  assert.deepEqual(r.warnings, [], "fixture has no unsupported classes");
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, "https://apis.roblox.com/universes/v1/111/places/222/versions?versionType=Published");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["x-api-key"], FAKE_KEY);
  assert.equal(init.headers["Content-Type"], "application/xml");
  assert.ok(Buffer.isBuffer(init.body) && init.body.length === r.bytes);
});

test("publish: Saved sends binary as octet-stream with versionType=Saved", async () => {
  const fetchImpl = fakeFetch(okResponse(8));
  const r = await publishPlaceFile(BIN_FILE, { cfg: CFG, versionType: "Saved", fetchImpl });
  assert.equal(r.versionType, "Saved");
  assert.equal(r.versionNumber, 8);
  const { url, init } = fetchImpl.calls[0];
  assert.match(url, /versionType=Saved$/);
  assert.equal(init.headers["Content-Type"], "application/octet-stream");
});

test("publish: missing key / ids / non-numeric ids fail before any request", async () => {
  const fetchImpl = fakeFetch(okResponse());
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: {}, fetchImpl }),
    (e) => e instanceof PublishError && e.kind === "not-configured" && /Open Cloud API key/.test(e.message)
  );
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: { robloxOpenCloudKey: FAKE_KEY }, fetchImpl }),
    (e) => e.kind === "not-configured" && /required/.test(e.message)
  );
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: CFG, universeId: "abc", fetchImpl }),
    (e) => e.kind === "invalid-request" && /must be numeric ids/.test(e.message)
  );
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: CFG, versionType: "Live", fetchImpl }),
    (e) => e.kind === "invalid-request" && /versionType must be/.test(e.message)
  );
  assert.equal(fetchImpl.calls.length, 0, "no request was attempted");
});

test("validation: extension, missing, empty, unparseable files refused locally", async (t) => {
  const dir = tmpDir(t);
  const fetchImpl = fakeFetch(okResponse());

  const txt = path.join(dir, "place.txt");
  fs.writeFileSync(txt, "hello");
  assert.throws(() => validatePublishFile(txt), (e) => e.kind === "invalid-file" && /refusing to publish/.test(e.message));

  assert.throws(
    () => validatePublishFile(path.join(dir, "nope.rbxlx")),
    (e) => e.kind === "invalid-file" && /no such file/.test(e.message)
  );

  const empty = path.join(dir, "empty.rbxlx");
  fs.writeFileSync(empty, "");
  assert.throws(() => validatePublishFile(empty), (e) => e.kind === "invalid-file" && /empty/.test(e.message));

  const garbage = path.join(dir, "garbage.rbxlx");
  fs.writeFileSync(garbage, "this is not xml at all");
  assert.throws(
    () => validatePublishFile(garbage),
    (e) => e.kind === "invalid-file" && /does not parse/.test(e.message)
  );

  await assert.rejects(() => publishPlaceFile(garbage, { cfg: CFG, fetchImpl }), /does not parse/);
  assert.equal(fetchImpl.calls.length, 0, "invalid files never reach the network");
});

test("validation: documented 10 MiB limit enforced locally; exactly-at-limit passes the size gate", async (t) => {
  const dir = tmpDir(t);
  const fetchImpl = fakeFetch(okResponse());

  const oversized = path.join(dir, "oversized.rbxlx");
  fs.writeFileSync(oversized, Buffer.alloc(PUBLISH_SIZE_LIMIT_BYTES + 1, 0x61));
  assert.throws(
    () => validatePublishFile(oversized),
    (e) => e.kind === "invalid-file" && /10 MiB|10,485,760/.test(e.message)
  );
  await assert.rejects(() => publishPlaceFile(oversized, { cfg: CFG, fetchImpl }), /10,485,760/);
  assert.equal(fetchImpl.calls.length, 0, "oversized file was never uploaded");

  // Exactly at the limit the SIZE gate passes (this filler then fails the
  // parse gate instead — proving the boundary is inclusive).
  const atLimit = path.join(dir, "atlimit.rbxlx");
  fs.writeFileSync(atLimit, Buffer.alloc(PUBLISH_SIZE_LIMIT_BYTES, 0x61));
  assert.throws(() => validatePublishFile(atLimit), /does not parse/);
});

test("publish: HTTP errors map to typed, credential-free messages", async () => {
  const cases = [
    [400, "invalid-request", /400/],
    [401, "unauthorized", /401.*universe-places:write|401.*API key/s],
    [403, "forbidden", /403/],
    [404, "not-found", /404.*111|404/],
    [409, "conflict", /409/],
    [500, "server", /500/],
  ];
  for (const [status, kind, pattern] of cases) {
    const fetchImpl = fakeFetch(errResponse(status));
    await assert.rejects(
      () => publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl }),
      (e) => {
        assert.equal(e.status, status, `status for ${status}`);
        assert.equal(e.kind, kind, `kind for ${status}`);
        assert.match(e.message, pattern);
        assert.ok(!e.message.includes(FAKE_KEY), "key never appears in errors");
        return true;
      },
      `HTTP ${status}`
    );
  }

  // Even if a (hypothetical) server echoes the key back, it is redacted.
  const echoFetch = fakeFetch(errResponse(401, { message: `rejected key ${FAKE_KEY}!!` }));
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl: echoFetch }),
    (e) => !e.message.includes(FAKE_KEY) && e.message.includes("[redacted]")
  );

  // Nested errors[] payloads (current Roblox error shape) are surfaced.
  const nestedFetch = fakeFetch(errResponse(400, { errors: [{ code: 0, message: "upstream request timeout" }] }));
  await assert.rejects(() => publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl: nestedFetch }), /upstream request timeout/);
});

test("publish: a 200 without versionNumber is UNCONFIRMED, never success", async () => {
  const fetchImpl = fakeFetch({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) });
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl }),
    (e) => e.kind === "bad-response" && /UNCONFIRMED/.test(e.message)
  );
  assert.equal(fetchImpl.calls.length, 1, "the upload was attempted exactly once");
});

test("publish: hanging upload is bounded by the timeout", async () => {
  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
    });
  await assert.rejects(
    () => publishPlaceFile(XML_FILE, { cfg: CFG, fetchImpl: hangingFetch, timeoutMs: 60 }),
    (e) => e instanceof PublishError && e.kind === "timeout" && /timed out after 60ms/.test(e.message)
  );
});

test("validation: unsupported-class detection is pure and reported as warnings", () => {
  assert.deepEqual(findUnsupportedPublishClasses({ Part: 9, BaseWrap: 2, EditableMesh: 1 }), [
    { className: "BaseWrap", count: 2 },
    { className: "EditableMesh", count: 1 },
  ]);
  assert.deepEqual(findUnsupportedPublishClasses({ Part: 3 }), []);

  const v = validatePublishFile(XML_FILE);
  assert.equal(v.format, "xml");
  assert.equal(v.instanceCount, 12);
  assert.deepEqual(v.unsupported, []);
  assert.deepEqual(v.warnings, []);

  const vb = validatePublishFile(BIN_FILE);
  assert.equal(vb.format, "binary");
  assert.ok(vb.bytes > 0);
});

test("publishConfig: cfg (vault-resolved) wins, env is the fallback, ids resolve alike", async (t) => {
  const savedKey = process.env.ROBLOX_OPEN_CLOUD_API_KEY;
  const savedUniverse = process.env.ROBLOX_UNIVERSE_ID;
  t.after(() => {
    if (savedKey === undefined) delete process.env.ROBLOX_OPEN_CLOUD_API_KEY;
    else process.env.ROBLOX_OPEN_CLOUD_API_KEY = savedKey;
    if (savedUniverse === undefined) delete process.env.ROBLOX_UNIVERSE_ID;
    else process.env.ROBLOX_UNIVERSE_ID = savedUniverse;
  });
  delete process.env.ROBLOX_OPEN_CLOUD_API_KEY;
  delete process.env.ROBLOX_UNIVERSE_ID;
  assert.deepEqual(publishConfig({}), { apiKey: "", universeId: "", placeId: "" });

  process.env.ROBLOX_OPEN_CLOUD_API_KEY = "env-key";
  process.env.ROBLOX_UNIVERSE_ID = "999";
  assert.equal(publishConfig({}).apiKey, "env-key");
  assert.equal(publishConfig({}).universeId, "999");
  assert.equal(publishConfig({ robloxOpenCloudKey: "cfg-key" }).apiKey, "cfg-key", "resolved cfg beats raw env");
});

test("publish_place tool: Saved reads staged/not-live, Published reads LIVE, warnings pass through", async (t) => {
  const { placeTools } = await import("../src/tools/place.js");
  const dir = tmpDir(t);
  fs.copyFileSync(XML_FILE, path.join(dir, "game.rbxlx"));
  const tool = placeTools({ cwd: dir }).find((candidate) => candidate.name === "publish_place");
  assert.ok(tool, "publish_place registered");
  assert.equal(tool.requiresApproval, true, "tool stays approval-gated (destructive under D)");

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers["x-api-key"], FAKE_KEY);
    return okResponse(7);
  };
  try {
    const saved = await tool.execute({ path: "game.rbxlx", versionType: "Saved" }, { cfg: CFG });
    assert.match(saved, /Saved staged version 7/);
    assert.match(saved, /NOT live/);

    const live = await tool.execute({ path: "game.rbxlx", versionType: "Published" }, { cfg: CFG });
    assert.match(live, /Published LIVE/);
    assert.match(live, /version 7/);

    const unconfigured = await tool.execute({ path: "game.rbxlx" }, { cfg: {} });
    assert.match(unconfigured, /^ERROR: Open Cloud publishing is not configured/);
    assert.ok(!unconfigured.includes(FAKE_KEY), "no key material in tool errors");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
