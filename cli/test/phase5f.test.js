// Phase 5 Milestone F regression tests (Integration & End-to-End).
// All flows are MOCK transport (stubbed fetch / fetchImpl) or LOCAL
// integration (loopback bridge, spawned CLI, real Rojo binary) — no live
// provider, Roblox, or DataStore calls. Two F findings are deliberately
// NOT locked in as expectations (documented in PHASE5_TEST_REPORT.md
// for the Milestone G fix pass):
//   F-01 the persistent-memory summary never reaches the provider in the
//        normal send() path (guard vs push ordering in session.js) — the
//        _memorySection test below guards only the component contract.
//   F-02 bridge tools hardcode a 60s job timeout, ignoring
//        BridgeServer.jobTimeoutMs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Session } from "../src/session.js";
import { loadMemory, recordTurnMemory } from "../src/memory.js";
import { BridgeServer } from "../src/bridge/server.js";
import { buildTools } from "../src/tools/index.js";
import { publishPlaceFile } from "../src/place/publish.js";
import { parsePlaceFile } from "../src/place/build.js";
import { extractPlace } from "../src/place/extract.js";
import { countInstances, findByPath, scriptSource } from "../src/place/model.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const FIXTURES = path.join(HERE, "fixtures");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-p5f-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}
function sseResponse(chunks) {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function toolCallResponse(name, argsObj) {
  return sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(argsObj) } }] }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}
function textResponse(text) {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}
function sessionCfg() {
  return {
    provider: "openai", openaiKey: "fake-openai-key-f", openaiBaseUrl: "https://api.openai.com",
    studioMode: "bridge", maxIterations: 4, fallbacks: [],
  };
}
function uiStub(approve) {
  return {
    onText() {}, onInfo() {}, onWarn() {}, onStatus() {}, onToolStart() {}, onToolEnd() {}, onAssistantDone() {},
    promptApproval: async () => approve,
  };
}
async function withStubbedFetch(t, stub) {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  t.after(() => { globalThis.fetch = real; });
}

test("phase5f: Session E2E turn writes via real tools and records memory (mock provider)", async (t) => {
  const cwd = tmpDir(t);
  let calls = 0;
  await withStubbedFetch(t, async () => {
    calls++;
    return calls === 1
      ? toolCallResponse("project_write", { path: "hello.lua", content: "-- greeting\nreturn { msg = \"hi\" }\n" })
      : textResponse("wrote hello.lua");
  });
  const session = new Session({ cfg: sessionCfg(), cwd, bridgeServer: undefined, ui: uiStub(true) });
  await session.init();
  await session.send("please write hello.lua with a greeting module");
  assert.equal(fs.readFileSync(path.join(cwd, "hello.lua"), "utf8"), "-- greeting\nreturn { msg = \"hi\" }\n");
  assert.equal(loadMemory(cwd)?.objective, "please write hello.lua with a greeting module");
  assert.equal(calls, 2);
});

test("phase5f: declined approval blocks the write and the turn still finishes", async (t) => {
  const cwd = tmpDir(t);
  let calls = 0;
  await withStubbedFetch(t, async () => {
    calls++;
    return calls === 1
      ? toolCallResponse("project_write", { path: "declined.lua", content: "-- nope\n" })
      : textResponse("understood, skipping");
  });
  const session = new Session({ cfg: sessionCfg(), cwd, bridgeServer: undefined, ui: uiStub(false) });
  await session.init();
  await session.send("please write declined.lua");
  assert.equal(fs.existsSync(path.join(cwd, "declined.lua")), false);
});

test("phase5f: _memorySection renders seeded memory for a fresh session (component contract)", async (t) => {
  const cwd = tmpDir(t);
  recordTurnMemory(cwd, { objective: "seeded-objective-xyz", assistantText: "done", calls: [] });
  const session = new Session({ cfg: sessionCfg(), cwd, bridgeServer: undefined, ui: uiStub(true) });
  await session.init();
  assert.match(session._memorySection(), /seeded-objective-xyz/);
});

test("phase5f: bridge roundtrip — fake Studio claims and answers a forge_tree job", async (t) => {
  const cwd = tmpDir(t);
  const token = "probe-bridge-token-f";
  const server = new BridgeServer({ port: 0, host: "127.0.0.1", token });
  await server.start();
  t.after(() => { try { server.stop(); } catch { /* gone */ } });
  const B = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const { tools } = await buildTools({ cfg: {}, cwd, bridgeServer: server });
  const forgeTree = tools.find((tool) => tool.name === "forge_tree");
  assert.ok(forgeTree, "forge_tree tool must exist when a bridgeServer is configured");
  // Fake-Studio keepalive first: bridge tools fast-fail while the bridge
  // has never seen the plugin (lastSeenAt unset), so ping before submit.
  const ping = await fetch(`${B}/v1/bridge/ping`, { headers: auth });
  assert.equal(ping.status, 200);
  const jobP = forgeTree.execute({});
  let claimed = null;
  for (let i = 0; i < 40 && !claimed; i++) {
    const r = await fetch(`${B}/v1/bridge/jobs`, { headers: auth });
    const j = await r.json().catch(() => ({}));
    claimed = j.jobs?.[0] || null;
    if (!claimed) await sleep(25);
  }
  assert.ok(claimed, "fake Studio must be able to claim the pending job");
  assert.equal(claimed.tool, "forge_tree");
  await fetch(`${B}/v1/bridge/jobs/${claimed.id}/result`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ result: "FAKE-STUDIO-TREE" }),
  });
  const out = await jobP;
  assert.match(String(out?.text ?? out), /FAKE-STUDIO-TREE/);
  const noToken = await fetch(`${B}/v1/bridge/jobs`).then((r) => r.status);
  assert.equal(noToken, 401);
});

test("phase5f: publish success maps versionNumber; 401 error never leaks the API key", async (t) => {
  tmpDir(t); // cleanup anchor (no files of our own besides the fixture read)
  const seen = [];
  const okFetch = async (url, init) => {
    seen.push({ url: String(url), method: init?.method, key: init?.headers?.["x-api-key"], bytes: init?.body?.length });
    return new Response(JSON.stringify({ versionNumber: 42 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const r = await publishPlaceFile(path.join(FIXTURES, "game.rbxl"), {
    cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777", versionType: "Saved", fetchImpl: okFetch,
  });
  assert.equal(r.versionNumber, 42);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].key, "fake-pub-key-123");
  assert.match(seen[0].url, /universes\/v1\/555\/places\/777\/versions\?versionType=Saved/);
  const badFetch = async () => new Response(JSON.stringify({ message: "bad key fake-pub-key-123" }), { status: 401, headers: { "content-type": "application/json" } });
  await assert.rejects(
    publishPlaceFile(path.join(FIXTURES, "game.rbxl"), { cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777", fetchImpl: badFetch }),
    (e) => e.kind === "unauthorized" && !String(e.message).includes("fake-pub-key-123"),
  );
});

test("phase5f: publish preflight rejects oversize files with zero network calls", async (t) => {
  const dir = tmpDir(t);
  const bigFile = path.join(dir, "big-place.rbxl");
  fs.writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
  let calls = 0;
  await assert.rejects(
    publishPlaceFile(bigFile, {
      cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777",
      fetchImpl: async () => { calls++; return new Response("{}", { status: 200 }); },
    }),
    (e) => e.kind === "invalid-file",
  );
  assert.equal(calls, 0);
});

const ROJO = path.join(process.env.HOME || "", ".local", "bin", "rojo");
const hasRojo = fs.existsSync(ROJO);
test("phase5f: Rojo interop — extract -> rojo build -> ShipDock parse preserves counts and sources",
  { skip: !hasRojo && "rojo binary not available in this environment" },
  async (t) => {
    const dir = tmpDir(t);
    const model = parsePlaceFile(path.join(FIXTURES, "game2.rbxlx"));
    const before = countInstances(model.roots);
    const work = path.join(dir, "work");
    extractPlace(model, work);
    const outFile = path.join(dir, "built.rbxlx");
    const r = spawnSync(ROJO, ["build", path.join(work, "default.project.json"), "-o", outFile], { encoding: "utf8", timeout: 60000, cwd: work });
    assert.equal(r.status, 0, `rojo build failed: ${String(r.stderr || "").slice(0, 300)}`);
    const rebuilt = parsePlaceFile(outFile);
    assert.equal(countInstances(rebuilt.roots), before);
    assert.equal(
      scriptSource(findByPath(rebuilt.roots, "ReplicatedStorage.InventoryModule")),
      scriptSource(findByPath(model.roots, "ReplicatedStorage.InventoryModule")),
    );
  });

test("phase5f: spawned `doctor` exits 0 and never prints the fake configured key", async (t) => {
  const dir = tmpDir(t);
  const cfgDir = path.join(dir, "cfg"); fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ geminiKey: "fake-gemini-secret-123" }));
  const env = { ...process.env, ROFORGE_CONFIG_DIR: cfgDir };
  delete env.GEMINI_API_KEY; delete env.OPENAI_API_KEY; delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(process.execPath, [path.join(ROOT, "cli", "bin", "shipdock.js"), "doctor"], { cwd: dir, encoding: "utf8", timeout: 30000, env });
  assert.equal(r.status, 0, String(r.stderr || "").slice(0, 300));
  assert.match(r.stdout, /configured/i);
  assert.ok(!String(r.stdout).includes("fake-gemini-secret-123"), "doctor must not print key material");
});
