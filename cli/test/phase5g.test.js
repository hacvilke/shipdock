// Phase 5 Milestone G regression tests (Final Fixes & Production
// Readiness). Each test pins a register finding to a FIXED behaviour:
// it failed before the fix and passes after. Findings are worked in
// severity order (Critical > High > Medium > Low > Info); unfixed
// findings are dispositioned in PHASE5_TEST_REPORT.md §G, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectTools } from "../src/tools/project.js";
import { loadTasks, saveTasks, renderTask, updateTaskItem, tasksFile } from "../src/tasks.js";
import { loadFileConfig, saveFileConfig, resolveConfig } from "../src/config.js";
import { parsePlaceFile, buildPlaceFile } from "../src/place/build.js";
import { opsFromDescriptors, applyTransaction } from "../src/transactions.js";
import { recordTurnMemory } from "../src/memory.js";
import { Session } from "../src/session.js";
import { fetchUrl } from "../src/tools/web.js";
import { validateManifest, pluginToolExecutor } from "../src/plugins.js";
import { classifyToolRisk, executeToolCalls, toolPolicyFor } from "../src/toolrun.js";
import { setCredential, readVault } from "../src/credentials.js";
import { spawn } from "node:child_process";
import { buildPlaceIndex } from "../src/place/index.js";
import { buildIntelGraph } from "../src/intel.js";
import { recoverTransactions, rollbackTransaction } from "../src/transactions.js";
import { publishPlaceFile } from "../src/place/publish.js";
import crypto from "node:crypto";
import { bridgeTools } from "../src/tools/studio.js";
import { createBridgeAdapter } from "../src/tools/sync.js";
import { BridgeServer } from "../src/bridge/server.js";
import { findByPath, scriptSource } from "../src/place/model.js";
import { fileURLToPath } from "node:url";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
function sseResponse(chunks) {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function textResponse(text) {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}
async function withStubbedFetch(t, impl) {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = orig;
  });
}
function uiStub(approve) {
  return {
    onText() {}, onInfo() {}, onWarn() {}, onStatus() {}, onToolStart() {}, onToolEnd() {}, onAssistantDone() {},
    promptApproval: async () => approve,
  };
}
const realWriteFileSync = fs.writeFileSync;
// Simulate process death mid-write: partial bytes land, then the write throws.
function tornWritesWhere(predicate) {
  fs.writeFileSync = function (p, data, ...rest) {
    if (predicate(String(p))) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
      realWriteFileSync.call(fs, p, buf.subarray(0, Math.max(1, Math.floor(buf.length * 0.3))));
      throw new Error("SIMULATED CRASH mid-write");
    }
    return realWriteFileSync.call(fs, p, data, ...rest);
  };
}
function restoreWrites() { fs.writeFileSync = realWriteFileSync; }
function withEnv(t, vars, fn) {
  const prev = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => {
    for (const [k, v] of prev) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  return fn();
}

function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-p5g-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}
const byName = (tools) => new Map(tools.map((tool) => [tool.name, tool]));

// --- A-01 (+A-16): symlink escapes through safeJoin -------------------------
test("phase5g A-01: symlinked file/dir/dangling-link escapes are refused", async (t) => {
  const base = tmpRoot(t);
  const proj = path.join(base, "proj");
  const outside = path.join(base, "outside");
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.lua"), "-- secret\n");
  fs.symlinkSync(path.join(outside, "secret.lua"), path.join(proj, "linkfile.lua"));
  fs.symlinkSync(outside, path.join(proj, "linkdir"), "dir");
  fs.symlinkSync(path.join(outside, "created.lua"), path.join(proj, "dangle.lua")); // dangling: target missing
  fs.writeFileSync(path.join(proj, "normal.lua"), "-- normal\n");

  const tools = byName(projectTools({ cwd: proj }));
  await assert.rejects(() => tools.get("project_read").execute({ path: "linkfile.lua" }), /escapes the project root/);
  await assert.rejects(
    () => tools.get("project_write").execute({ path: "linkdir/pwned.lua", content: "-- pwned\n" }),
    /escapes the project root/,
  );
  assert.equal(fs.existsSync(path.join(outside, "pwned.lua")), false, "write through symlinked dir must not land outside");
  await assert.rejects(
    () => tools.get("project_write").execute({ path: "dangle.lua", content: "-- pwned\n" }),
    /escapes the project root/,
  );
  assert.equal(fs.existsSync(path.join(outside, "created.lua")), false, "write through dangling symlink must not create the outside target");
  // Legitimate in-project access still works:
  assert.match(String(await tools.get("project_read").execute({ path: "normal.lua" })), /normal/);
});

test("phase5g A-01: a symlinked project root itself still works (no false positive)", async (t) => {
  const base = tmpRoot(t);
  const real = path.join(base, "real-proj");
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, "a.lua"), "-- a\n");
  const link = path.join(base, "link-proj");
  fs.symlinkSync(real, link, "dir");
  const tools = byName(projectTools({ cwd: link }));
  assert.match(String(await tools.get("project_read").execute({ path: "a.lua" })), /-- a/);
});

test("phase5g A-01: project_search does not read through symlinked files", async (t) => {
  const base = tmpRoot(t);
  const proj = path.join(base, "proj");
  const outside = path.join(base, "outside");
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.lua"), "-- TOPSECRET_G\n");
  fs.symlinkSync(path.join(outside, "secret.lua"), path.join(proj, "secretlink.lua"));
  fs.writeFileSync(path.join(proj, "ok.lua"), "-- TOPSECRET_G is mentioned here legitimately\n");
  const tools = byName(projectTools({ cwd: proj }));
  const out = String(await tools.get("project_search").execute({ pattern: "TOPSECRET_G" }));
  assert.ok(out.includes("ok.lua"), "in-project hit must be found");
  assert.ok(!out.includes("secretlink.lua"), "symlinked outside file must not be searched");
});

// --- A-02: luau_analyze shell injection -------------------------------------
test("phase5g A-02: luau_analyze passes the filename as argv, never through a shell", async (t) => {
  const base = tmpRoot(t);
  const proj = path.join(base, "proj");
  fs.mkdirSync(proj, { recursive: true });
  const captureFile = path.join(base, "argv-capture.txt");
  const fakeAnalyzer = path.join(base, "fake-analyze");
  fs.writeFileSync(
    fakeAnalyzer,
    "#!/usr/bin/env node\nrequire(\"fs\").writeFileSync(process.env.FAKE_ANALYZE_CAPTURE, process.argv[2] || \"\");\n",
  );
  fs.chmodSync(fakeAnalyzer, 0o755);
  const prevCap = process.env.FAKE_ANALYZE_CAPTURE;
  process.env.FAKE_ANALYZE_CAPTURE = captureFile;
  t.after(() => {
    if (prevCap === undefined) delete process.env.FAKE_ANALYZE_CAPTURE;
    else process.env.FAKE_ANALYZE_CAPTURE = prevCap;
  });

  const tools = byName(projectTools({ cwd: proj, luauAnalyzePath: fakeAnalyzer }));
  const evilNames = [
    "evil$(touch PWNED1).lua",
    'evil";touch PWNED2;.lua',
    "evil`touch PWNED3`.lua",
  ];
  for (const name of evilNames) {
    const abs = path.join(proj, name);
    fs.writeFileSync(abs, "-- x\n");
    fs.rmSync(captureFile, { force: true });
    await tools.get("luau_analyze").execute({ path: name });
    assert.equal(fs.readFileSync(captureFile, "utf8"), abs, `analyzer must receive the literal path for ${name}`);
  }
  for (const marker of ["PWNED1", "PWNED2", "PWNED3"]) {
    assert.equal(fs.existsSync(path.join(proj, marker)), false, `shell injection marker ${marker} must not exist`);
    assert.equal(fs.existsSync(path.join(base, marker)), false);
  }
});

// --- A-03: atomic writes + corrupt-store quarantine -------------------------
test("phase5g A-03: torn tasks save leaves the original store intact", async (t) => {
  const dir = tmpRoot(t);
  saveTasks(dir, [{ id: "t1", title: "keep-me", status: "open", items: [] }]);
  tornWritesWhere((p) => p.includes("tasks.json"));
  try {
    assert.throws(() => saveTasks(dir, [{ id: "t2", title: "x".repeat(2000), status: "open", items: [] }]), /SIMULATED CRASH/);
  } finally { restoreWrites(); }
  const loaded = loadTasks(dir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].title, "keep-me");
});

test("phase5g A-03: corrupt tasks.json is quarantined (bytes preserved), loader fails soft", (t) => {
  const dir = tmpRoot(t);
  fs.mkdirSync(path.dirname(tasksFile(dir)), { recursive: true });
  fs.writeFileSync(tasksFile(dir), '{"tasks":[{"id":"t1","title":"keep"');
  assert.deepEqual(loadTasks(dir), []);
  const siblings = fs.readdirSync(path.dirname(tasksFile(dir)));
  const quarantined = siblings.find((f) => f.startsWith("tasks.json.corrupt-"));
  assert.ok(quarantined, `expected a quarantine file, saw: ${siblings.join(",")}`);
  assert.match(fs.readFileSync(path.join(path.dirname(tasksFile(dir)), quarantined), "utf8"), /keep/);
});

test("phase5g B-08: junk task entries are sanitized instead of crashing consumers", (t) => {
  const dir = tmpRoot(t);
  fs.mkdirSync(path.dirname(tasksFile(dir)), { recursive: true });
  fs.writeFileSync(tasksFile(dir), JSON.stringify({ tasks: [{ id: "t9" }, { id: "t10", title: "x", items: "nope", status: "open" }, null, 42] }));
  const loaded = loadTasks(dir);
  assert.equal(loaded.length, 2);
  assert.doesNotThrow(() => renderTask(loaded[0]));
  assert.doesNotThrow(() => renderTask(loaded[1]));
  const updated = updateTaskItem(dir, "t9", { text: "new item" });
  assert.equal(updated.items.length, 1);
});

test("phase5g A-03/D-05: corrupt config is quarantined; malformed bridge shapes never throw", async (t) => {
  const dir = tmpRoot(t);
  const cfgDir = path.join(dir, "cfg");
  fs.mkdirSync(cfgDir, { recursive: true });
  await withEnv(t, { ROFORGE_CONFIG_DIR: cfgDir, ROFORGE_BRIDGE_PORT: undefined, ROFORGE_BRIDGE_TOKEN: undefined }, () => {});
  fs.writeFileSync(path.join(cfgDir, "config.json"), '{"bridge":{"token":"abc');
  assert.deepEqual(loadFileConfig(), {});
  const quarantined = fs.readdirSync(cfgDir).find((f) => f.startsWith("config.json.corrupt-"));
  assert.ok(quarantined, "corrupt config must be quarantined, not silently dropped");
  for (const bad of ['{"bridge":null}', '{"bridge":"x"}', '{"bridge":{"port":"abc","token":123}}', "[]", '"hello"']) {
    fs.writeFileSync(path.join(cfgDir, "config.json"), bad);
    const cfg = resolveConfig();
    assert.equal(typeof cfg.bridge, "object");
    assert.equal(typeof cfg.bridge.token, "string");
    assert.equal(typeof cfg.bridge.port, "number");
  }
  // And a torn saveFileConfig must not destroy the previous config:
  saveFileConfig({ bridge: { token: "tok-original-123" } });
  tornWritesWhere((p) => p.includes("config.json") && !p.includes("corrupt"));
  try {
    assert.throws(() => saveFileConfig({ bridge: { token: "t".repeat(2000) } }), /SIMULATED CRASH/);
  } finally { restoreWrites(); }
  assert.equal(loadFileConfig()?.bridge?.token, "tok-original-123");
});

test("phase5g A-03: torn server users.json write never silently resets accounts", async (t) => {
  const dir = tmpRoot(t);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const prevEnv = { d: process.env.ROFORGE_DATA_DIR, s: process.env.ROFORGE_SECRET };
  process.env.ROFORGE_DATA_DIR = dataDir;
  process.env.ROFORGE_SECRET = "probe-g-users";
  t.after(() => {
    if (prevEnv.d === undefined) delete process.env.ROFORGE_DATA_DIR; else process.env.ROFORGE_DATA_DIR = prevEnv.d;
    if (prevEnv.s === undefined) delete process.env.ROFORGE_SECRET; else process.env.ROFORGE_SECRET = prevEnv.s;
  });
  const authUrl = new URL("../../server/src/auth.js", import.meta.url).href + `?g=${Date.now()}`;
  const auth = await import(authUrl);
  const first = await auth.login("victim1", "correct-password-1"); // login() is async since A-06
  assert.ok(first.token);
  const usersFile = path.join(dataDir, "users.json");
  // Simulate a torn store (as a crash mid-save would leave it):
  fs.writeFileSync(usersFile, fs.readFileSync(usersFile, "utf8").slice(0, 40));
  let threw = false;
  try {
    const relogin = await auth.login("victim1", "correct-password-1");
    assert.ok(!relogin?.token, "corrupt store must fail closed, not issue a fresh account/token");
  } catch { threw = true; }
  assert.ok(threw, "login against a corrupt user store must throw, not silently reset");
  const quarantined = fs.readdirSync(dataDir).find((f) => f.startsWith("users.json.corrupt-"));
  assert.ok(quarantined, "corrupt users.json must be quarantined for operator recovery");
});

test("phase5g A-03: torn project_write and place build leave originals intact", async (t) => {
  const dir = tmpRoot(t);
  const proj = path.join(dir, "proj");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "doc.lua"), "-- original\n");
  const tools = byName(projectTools({ cwd: proj }));
  tornWritesWhere((p) => p.includes("doc.lua"));
  try {
    await assert.rejects(
      () => tools.get("project_write").execute({ path: "doc.lua", content: "-- replaced\n".repeat(200) }),
      /SIMULATED CRASH/,
    );
  } finally { restoreWrites(); }
  assert.equal(fs.readFileSync(path.join(proj, "doc.lua"), "utf8"), "-- original\n");

  const model = parsePlaceFile(path.join(FIXTURES, "game.rbxlx"));
  const out = path.join(dir, "torn-out.rbxlx");
  fs.writeFileSync(out, "ORIGINAL-BYTES");
  tornWritesWhere((p) => p.includes("torn-out"));
  try {
    await assert.rejects(buildPlaceFile(model, out), /SIMULATED CRASH/);
  } finally { restoreWrites(); }
  assert.equal(fs.readFileSync(out, "utf8"), "ORIGINAL-BYTES");
});

// --- D-01: transaction apply must revalidate against descriptor-time hash --
test("phase5g D-01: external edit between descriptors and apply aborts the transaction", async (t) => {
  const dir = tmpRoot(t);
  fs.writeFileSync(path.join(dir, "doc.txt"), "base\n");
  const ops = opsFromDescriptors(dir, [{ kind: "write", path: "doc.txt", content: "agent-version\n" }]);
  fs.writeFileSync(path.join(dir, "doc.txt"), "EXTERNAL-EDIT\n"); // someone else edits after planning
  const r = await applyTransaction(dir, ops, { title: "probe" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "conflict");
  assert.equal(fs.readFileSync(path.join(dir, "doc.txt"), "utf8"), "EXTERNAL-EDIT\n");
});

test("phase5g D-01: second apply of stale descriptors aborts instead of overwriting", async (t) => {
  const dir = tmpRoot(t);
  const opsA = opsFromDescriptors(dir, [{ kind: "write", path: "race.txt", content: "AAAA\n" }]);
  const opsB = opsFromDescriptors(dir, [{ kind: "write", path: "race.txt", content: "BBBB\n" }]);
  const rA = await applyTransaction(dir, opsA, { title: "A" });
  assert.equal(rA.ok, true);
  const rB = await applyTransaction(dir, opsB, { title: "B" });
  assert.equal(rB.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, "race.txt"), "utf8"), "AAAA\n");
});

// --- F-01: memory summary must reach the provider payload -------------------
test("phase5g F-01: seeded memory objective appears in the during-send provider payload", async (t) => {
  const cwd = tmpRoot(t);
  recordTurnMemory(cwd, { objective: "SEEDED-OBJECTIVE-G1 write hello.lua", assistantText: "done", calls: [] });
  const bodies = [];
  await withStubbedFetch(t, async (url, init) => {
    bodies.push(String(init?.body || ""));
    return textResponse("ok");
  });
  const cfg = {
    provider: "openai", openaiKey: "fake-openai-key-f", openaiBaseUrl: "https://api.openai.com",
    studioMode: "bridge", maxIterations: 2, fallbacks: [],
  };
  const session = new Session({ cfg, cwd, bridgeServer: undefined, ui: uiStub(true) });
  await session.init();
  await session.send("a brand new request with no shared words");
  assert.ok((bodies[0] || "").includes("SEEDED-OBJECTIVE-G1"), "memory section must be injected into the first provider payload");
});

// --- A-04/B-03: url_fetch must enforce its size cap while streaming ---------
test("phase5g A-04: url_fetch stops reading once the byte cap is exceeded", async (t) => {
  let produced = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (produced >= 8 * 1024 * 1024) { controller.close(); return; }
      const chunk = new Uint8Array(64 * 1024).fill(120);
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  await withStubbedFetch(t, async () => new Response(stream, { status: 200, headers: { "content-type": "text/plain" } }));
  await assert.rejects(fetchUrl("https://93.184.216.34/big.txt", { maxBytes: 512 * 1024 }), /too large/i);
  // One chunk of lookahead is inherent to streams (high-water mark);
  // the contract is "stop near the cap", not "read the whole 8MiB body".
  assert.ok(produced <= 512 * 1024 + 2 * 64 * 1024, `stream must stop near the cap, produced=${produced}`);
});

// --- A-10: SSRF guard covers CGNAT/benchmark/reserved + mapped-IPv6 forms --
test("phase5g A-10: extended private/reserved ranges and hex mapped-IPv6 are refused pre-fetch", async (t) => {
  let fetched = 0;
  await withStubbedFetch(t, async () => { fetched++; return new Response("x", { status: 200 }); });
  const blocked = [
    "http://100.64.0.1/",          // CGNAT shared address space
    "http://198.18.0.1/",          // benchmarking
    "http://240.0.0.1/",           // reserved
    "http://192.0.2.1/",           // TEST-NET-1 documentation
    "http://[::ffff:7f00:1]/",     // hex-form IPv4-mapped loopback
    "http://[::ffff:7f00:0001]/",
    "http://[fe9a::1]/",           // link-local fe80::/10 beyond fe80:
    "http://[fd00::1]/",           // unique-local
  ];
  for (const u of blocked) {
    await assert.rejects(fetchUrl(u), /Blocked/, `${u} must be refused`);
  }
  assert.equal(fetched, 0, "blocked hosts must never reach fetch");
});

// --- A-07: plugin command tools must always-confirm (never yolo/headless) ---
function pluginManifestWith(action) {
  return {
    name: "test-plugin",
    version: "1.0.0",
    description: "test plugin",
    tools: [{
      name: "plug_act",
      description: "does a thing",
      input_schema: {
        type: "object",
        properties: { v: { type: "string", description: "x" } },
        required: ["v"],
        additionalProperties: false,
      },
      action,
    }],
  };
}

test("phase5g A-07: plugin command/non-GET tools are always-confirm; core write tools are not", () => {
  const cmd = validateManifest(pluginManifestWith({ type: "command", command: "echo", args: ["{{v}}"] }), ["echo"]);
  assert.ok(cmd.ok, cmd.error);
  assert.equal(cmd.manifest.tools[0].alwaysConfirm, true);
  assert.equal(classifyToolRisk(cmd.manifest.tools[0], { v: "x" }), "destructive");
  const get = validateManifest(pluginManifestWith({ type: "http", method: "GET", url: "https://example.com/api" }), ["echo"]);
  assert.ok(get.ok, get.error);
  assert.notEqual(classifyToolRisk(get.manifest.tools[0], {}), "destructive");
  // Core requiresApproval tools (project_write etc.) stay write-class:
  // yolo continues to cover them, exactly as before.
  assert.equal(classifyToolRisk({ name: "project_write", requiresApproval: true }, {}), "write");
});

test("phase5g A-07: yolo-style auto-approve declines rather than executes always-confirm tools", async () => {
  let executed = false;
  const tool = {
    name: "plug_act",
    description: "plugin",
    inputSchema: { type: "object", properties: { v: { type: "string" } }, required: ["v"], additionalProperties: false },
    requiresApproval: true,
    alwaysConfirm: true,
    execute: async () => { executed = true; return "ran"; },
  };
  const results = await executeToolCalls(
    [{ id: "c1", name: "plug_act", input: { v: "x" } }],
    {
      toolsByName: new Map([[tool.name, tool]]),
      baseCtx: { cfg: {}, history: [], iter: 1 },
      policy: toolPolicyFor({}),
      // Session yolo semantics: auto-approve everything non-destructive.
      approve: (name, args, opts) => !opts.destructive,
    }
  );
  assert.equal(executed, false);
  assert.equal(results[0].status, "declined");
});

test("phase5g A-07: a model value cannot inject an option into a bare argv slot", async () => {
  const exec = pluginToolExecutor({}, {
    name: "plug_act",
    action: { kind: "command", command: "echo", args: ["{{v}}"], outputMax: 8000 },
  });
  const bad = await exec({ v: "--evil-flag" });
  assert.match(bad, /^ERROR:.*option/i);
  const good = await exec({ v: "hello" });
  assert.equal(good.trim(), "hello");
});

// --- D-02: concurrent vault writers must not lose updates -------------------
test("phase5g D-02: 120 concurrent cross-process vault writes all survive", async (t) => {
  const dir = tmpRoot(t);
  const filePath = path.join(dir, "vault.json");
  const credUrl = new URL("../src/credentials.js", import.meta.url).href;
  const children = [];
  for (let c = 0; c < 12; c++) {
    const script = `
      import { setCredential } from ${JSON.stringify(credUrl)};
      for (let i = 0; i < 10; i++) {
        setCredential("generic", "k${c}-" + i, "v${c}-" + i, { filePath: ${JSON.stringify(filePath)}, mode: "plain" });
      }`;
    children.push(new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child ${c} exit ${code}: ${err.slice(0, 400)}`))));
    }));
  }
  await Promise.all(children);
  const { namespaces } = readVault({ filePath });
  assert.equal(Object.keys(namespaces.generic).length, 120, "no concurrent update may be lost");
});

test("phase5g D-02: a stale vault lock from a dead process does not wedge writers", async (t) => {
  const dir = tmpRoot(t);
  const filePath = path.join(dir, "vault.json");
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, "stale\n");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(lockPath, past, past); // simulate a crashed lock holder
  setCredential("generic", "survivor", "yes", { filePath, mode: "plain" });
  assert.equal(readVault({ filePath }).namespaces.generic.survivor, "yes");
  assert.equal(fs.existsSync(lockPath), false, "lock is released after the write");
});

// --- E-01/E-03: index+intel must not be quadratic in script count ---------
// Two synthetic shapes, both measured quadratic pre-fix at n=6000:
//  (a) every script requires a flat sibling (per-script findByPath scans +
//      a loop-invariant flatMap recomputed per script in warnings);
//  (b) no requires at all (unused-module mention scan: fresh RegExp per pair).
test("phase5g E-01: index+intel over 6000 scripts stays near-linear in both shapes", async (t) => {
  const dir = tmpRoot(t);
  const N = 6000;
  const genModel = (withRequires) => {
    const items = [];
    for (let i = 0; i < N; i++) {
      const src = (withRequires ? `local dep = require(game.ReplicatedStorage.Mod_${(i + 1) % N})\n` : "")
        + `local M = {}\nfunction M.f(x) return x + 1 end\nreturn M\n`;
      items.push(`<Item class="ModuleScript" referent="${i}"><Properties><string name="Name">Mod_${i}</string><string name="Source"><![CDATA[${src}]]></string></Properties></Item>`);
    }
    const file = path.join(dir, withRequires ? "req.rbxlx" : "noreq.rbxlx");
    fs.writeFileSync(file, `<roblox version="4">\n<Item class="Folder" referent="${N}"><Properties><string name="Name">ReplicatedStorage</string></Properties>${items.join("")}</Item>\n</roblox>\n`);
    return parsePlaceFile(file); // parse excluded from timing (linear)
  };
  const t0 = Date.now();
  const indexA = buildPlaceIndex(genModel(true));
  buildIntelGraph(genModel(true));
  const indexB = buildPlaceIndex(genModel(false));
  const graphB = buildIntelGraph(genModel(false));
  const elapsed = Date.now() - t0;
  assert.equal(indexA.scripts.length, N);
  assert.ok(indexA.scripts.every((s) => s.requires.some((r) => r.resolved)), "every sibling require still resolves");
  assert.equal(indexB.scripts.length, N);
  assert.equal(graphB.findings.unusedModules.length, N, "all modules unused when nothing requires them");
  assert.ok(graphB.findings.unusedModules.every((u) => u.mentionedIn.length === 0), "no phantom mentions");
  assert.ok(elapsed < 4000, `index+intel must be near-linear (pre-fix quadratics measured ~5.7s + ~17s), took ${elapsed}ms`);
});

// --- D-03: journal recovery/rollback must not throw or follow crafted paths -
function writeJournalFile(root, id, journal) {
  const dir = path.join(root, ".shipdock", "transactions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(journal));
}
const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

test("phase5g D-03: applying journal without files[] is reported, not a TypeError", async (t) => {
  const dir = tmpRoot(t);
  writeJournalFile(dir, "x9", { id: "x9", title: "broken", status: "applying", createdAt: new Date().toISOString() });
  const reports = recoverTransactions(dir); // must not throw
  assert.equal(reports.length, 1);
  assert.match(reports[0].problems.join("\n"), /files/);
});

test("phase5g D-03: rollback refuses a backup path escaping the backups dir", async (t) => {
  const dir = tmpRoot(t);
  const root = path.join(dir, "proj");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(dir, "outside-secret.txt"), "EXFIL-CONTENT\n");
  fs.writeFileSync(path.join(root, "victim.txt"), "committed\n");
  writeJournalFile(root, "x3", {
    id: "x3", title: "crafted", status: "committed", createdAt: new Date().toISOString(),
    files: [{
      path: "victim.txt", kind: "write", existsBefore: true,
      hashBefore: sha256hex("original\n"), hashAfter: sha256hex("committed\n"),
      backup: "../outside-secret.txt",
    }],
  });
  const r = rollbackTransaction(root, "x3"); // must not throw, must not copy secret in
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /victim\.txt/);
  assert.equal(fs.readFileSync(path.join(root, "victim.txt"), "utf8"), "committed\n");
});

test("phase5g D-03: rollback with an escaping file path refuses cleanly (no throw)", async (t) => {
  const dir = tmpRoot(t);
  writeJournalFile(dir, "x4", {
    id: "x4", title: "crafted", status: "committed", createdAt: new Date().toISOString(),
    files: [{
      path: "../evil.txt", kind: "write", existsBefore: true,
      hashBefore: sha256hex("a"), hashAfter: sha256hex("b"), backup: ".shipdock/backups/x4/0000-evil.txt",
    }],
  });
  const r = rollbackTransaction(dir, "x4"); // must not throw
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /evil\.txt/);
});

// --- C-01: publish must not auto-follow redirects ---------------------------
test("phase5g C-01: publishPlaceFile sends redirect:manual", async () => {
  let seenInit = null;
  const r = await publishPlaceFile(path.join(FIXTURES, "game.rbxl"), {
    cfg: { robloxOpenCloudKey: "fake-pub-key-123" },
    universeId: "555", placeId: "777", versionType: "Saved",
    fetchImpl: async (url, init) => {
      seenInit = init;
      return { ok: true, status: 200, json: async () => ({ versionNumber: 42 }) };
    },
  });
  assert.equal(r.versionNumber, 42);
  assert.equal(seenInit.redirect, "manual");
});

// --- F-02: bridge job timeout must come from server config, not hardcoded --
test("phase5g F-02: studio bridge tools use the server jobTimeoutMs", async () => {
  let captured = null;
  const fake = {
    jobTimeoutMs: 400,
    submit: async (tool, args, opts) => { captured = opts; return { ok: true, result: "done" }; },
  };
  const tools = bridgeTools(fake);
  const out = await tools[0].execute({});
  assert.equal(out, "done");
  assert.equal(captured?.timeoutMs, 400, "configured 400ms must reach submit (pre-fix hardcoded 60000)");
});

test("phase5g F-02: sync adapter keeps its 120s floor but honors a larger configured timeout", async () => {
  const seen = [];
  const mkFake = (jobTimeoutMs) => ({
    jobTimeoutMs,
    submit: async (tool, args, opts) => { seen.push(opts?.timeoutMs); return { ok: true, result: "ok" }; },
  });
  await createBridgeAdapter(mkFake(400)).checkpoint("a");
  await createBridgeAdapter(mkFake(300000)).checkpoint("b");
  assert.deepEqual(seen, [120000, 300000]);
});

// --- B-05: CDATA content must not be entity-decoded -------------------------
test("phase5g B-05: entity-like literals inside CDATA survive parsing verbatim", async (t) => {
  const dir = tmpRoot(t);
  const literal = `local a = "&amp;"\nlocal b = "&lt;tag&gt;"\nlocal c = "&#65;"\n`;
  const xml = `<roblox version="4">\n<Item class="Folder" referent="0"><Properties><string name="Name">ReplicatedStorage</string></Properties><Item class="ModuleScript" referent="1"><Properties><string name="Name">Mod</string><string name="Source"><![CDATA[${literal}]]></string></Properties></Item></Item>\n</roblox>\n`;
  const file = path.join(dir, "cdata.rbxlx");
  fs.writeFileSync(file, xml);
  const model = parsePlaceFile(file);
  assert.equal(scriptSource(findByPath(model.roots, "ReplicatedStorage.Mod")), literal);
});

// --- A-08: oversized bridge payloads must say so, not "bad json" ------------
test("phase5g A-08: >16MiB studio result resolves with an explicit too-large error", async (t) => {
  const server = new BridgeServer({ port: 0, host: "127.0.0.1", token: "tok-g-a08" });
  await server.start();
  t.after(() => { try { server.stop(); } catch { /* gone */ } });
  const B = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: "Bearer tok-g-a08" };
  const ping = await fetch(`${B}/v1/bridge/ping`, { headers: auth });
  assert.equal(ping.status, 200);
  const jobP = server.submit("forge_tree", {});
  let jobId = null;
  for (let i = 0; i < 40 && !jobId; i++) {
    const r = await fetch(`${B}/v1/bridge/jobs`, { headers: auth });
    const j = await r.json().catch(() => ({}));
    if (Array.isArray(j.jobs) && j.jobs.length) jobId = j.jobs[0].id;
    else await new Promise((res) => setTimeout(res, 25));
  }
  assert.ok(jobId, "job must be claimable");
  const big = JSON.stringify({ result: "x".repeat(17 * 1024 * 1024) });
  const post = await fetch(`${B}/v1/bridge/jobs/${jobId}/result`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: big,
  });
  assert.equal(post.status, 200);
  const out = await jobP;
  assert.equal(out.ok, false);
  assert.match(out.error, /too large/i);
});

test("phase5g A-08: >1MiB enqueue body is an explicit 413, not a silent drop", async (t) => {
  const server = new BridgeServer({ port: 0, host: "127.0.0.1", token: "tok-g-a08b" });
  await server.start();
  t.after(() => { try { server.stop(); } catch { /* gone */ } });
  const B = `http://127.0.0.1:${server.port}`;
  const body = JSON.stringify({ pad: "y".repeat(1024 * 1024 + 1024), tool: "forge_tree", args: {} });
  const r = await fetch(`${B}/v1/bridge/jobs/enqueue`, {
    method: "POST",
    headers: { Authorization: "Bearer tok-g-a08b", "content-type": "application/json" },
    body,
  });
  assert.equal(r.status, 413);
  const j = await r.json();
  assert.match(j.error, /too large/i);
});
