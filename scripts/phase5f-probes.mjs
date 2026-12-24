// Phase 5 Milestone F evidence probes (preserved evidence; disposable tmp
// fixtures, fake secrets only). Re-run: node scripts/phase5f-probes.mjs
// F1 Session E2E turn (stubbed OpenAI SSE, real tools+memory) · F1b approval
// declined · F2 memory continuity across Sessions · F3 provider fallback
// (429 -> gemini) · F4 bridge roundtrip w/ fake Studio · F5 publish vs mock
// fetchImpl · F6 spawned CLI doctor · F7 Rojo interop (real rojo binary)
// Labels: F1/F2/F3 = mock provider + local-integration; F4/F6/F7 =
// local-integration; F5 = mock transport + real publish code. NO live calls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const CLI = pathToFileURL(path.join(ROOT, "cli", "src") + "/").href;
const FIX = path.join(ROOT, "cli", "test", "fixtures");
const imp = (p) => import(new URL(p, CLI).href);
const log = (...a) => console.log(...a);
async function attempt(label, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`${label}: OK (${Date.now() - t0}ms) ${r ? `— ${String(r).slice(0, 800)}` : ""}`);
    return { ok: true, value: r };
  } catch (e) {
    log(`${label}: THREW ${e.constructor.name} (${Date.now() - t0}ms) — ${String(e.message || e).slice(0, 300)}`);
    return { ok: false, error: e };
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5f-"));
const cfgDir = path.join(base, "cfg"); fs.mkdirSync(cfgDir, { recursive: true });
process.env.ROFORGE_CONFIG_DIR = cfgDir;
log(`== fixtures at ${base}`);

const { Session } = await imp("session.js");
const { loadMemory, memoryFilePath } = await imp("memory.js");
const { parsePlaceFile } = await imp("place/build.js");
const { extractPlace } = await imp("place/extract.js");
const { countInstances, findByPath, scriptSource } = await imp("place/model.js");
const { BridgeServer } = await imp("bridge/server.js");
const { buildTools } = await imp("tools/index.js");
const { publishPlaceFile, PublishError } = await imp("place/publish.js");

// ---- SSE stub helpers (mock provider transport) ----
function sseResponse(chunks) {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function openAiToolCallResponse(name, argsObj) {
  return sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(argsObj) } }] }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}
function openAiTextResponse(text) {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}
function geminiTextResponse(text) {
  const body = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] })}\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function makeUi(approve) {
  const warns = []; const texts = [];
  return {
    warns, texts,
    ui: {
      onText: (d) => texts.push(d),
      onInfo: () => {}, onStatus: () => {},
      onToolStart: () => {}, onToolEnd: () => {}, onAssistantDone: () => {},
      onWarn: (m) => warns.push(String(m)),
      promptApproval: async () => approve,
    },
  };
}
function baseCfg(extra = {}) {
  return {
    provider: "openai", openaiKey: "fake-openai-key-f", model: "fake-model",
    studioMode: "bridge", maxIterations: 6, fallbacks: [], ...extra,
  };
}

// ---------------------------------------------------------- F1/F1b/F2 --
log("\n-- F1/F2: Session E2E (mock provider transport, real tools+memory) --");
const projF1 = path.join(base, "f1-proj"); fs.mkdirSync(projF1, { recursive: true });
let f1Objective = "please write hello.lua with a greeting module";
await attempt("F1 session turn: tool call -> real project_write -> final text", async () => {
  const calls = [];
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body || "") });
    n++;
    if (n === 1) return openAiToolCallResponse("project_write", { path: "hello.lua", content: "-- greeting\nreturn { msg = \"hi\" }\n" });
    return openAiTextResponse("wrote hello.lua");
  };
  try {
    const { ui, warns } = makeUi(true);
    const session = new Session({ cfg: baseCfg(), cwd: projF1, bridgeServer: undefined, ui });
    await session.init();
    await session.send(f1Objective);
    const written = fs.existsSync(path.join(projF1, "hello.lua")) ? fs.readFileSync(path.join(projF1, "hello.lua"), "utf8") : "(missing)";
    const secondBody = calls[1]?.body || "";
    const mem = loadMemory(projF1);
    return `fetchCalls=${calls.length} urls=${calls.map((c) => c.url.split("/").slice(-2).join("/")).join(",")} fileWritten=${JSON.stringify(written.slice(0, 40))} toolResultReachedProvider=${secondBody.includes("hello.lua")} memoryObjective=${JSON.stringify(mem?.objective || mem)?.slice(0, 80)} warns=${warns.length}`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("F1b approval declined -> tool blocked, provider sees error, loop finishes", async () => {
  let n = 0; const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    bodies.push(String(init?.body || "")); n++;
    if (n === 1) return openAiToolCallResponse("project_write", { path: "declined.lua", content: "-- nope\n" });
    return openAiTextResponse("understood, skipping");
  };
  try {
    const { ui } = makeUi(false);
    const session = new Session({ cfg: baseCfg(), cwd: projF1, bridgeServer: undefined, ui });
    await session.init();
    await session.send("please write declined.lua");
    const exists = fs.existsSync(path.join(projF1, "declined.lua"));
    const sawError = /declin|not approv|denied|blocked/i.test(bodies[1] || "");
    return `fileCreated=${exists} (must be false) providerSawRefusal=${sawError} secondBodySnippet=${(bodies[1] || "").slice(0, 160).replace(/\s+/g, " ")}`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("F2 memory continuity: fresh Session payload carries turn-1 objective", async () => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { bodies.push(String(init?.body || "")); return openAiTextResponse("follow-up done"); };
  try {
    const { ui } = makeUi(true);
    const session2 = new Session({ cfg: baseCfg(), cwd: projF1, bridgeServer: undefined, ui });
    await session2.init();
    await session2.send("what did we do before in hello.lua?");
    const payload = bodies[0] || "";
    return `firstFetchBodyLen=${payload.length} containsTurn1Objective=${payload.includes(f1Objective)} containsHelloLua=${payload.includes("hello.lua")} (new Session history starts empty, so a hit = memory injection)`;
  } finally { globalThis.fetch = realFetch; }
});

// ------------------------------------------------------------------ F3 --
log("\n-- F3: provider fallback E2E (openai 429 -> gemini) --");
await attempt("F3 openai 429 switches to gemini fallback and completes", async () => {
  const proj = path.join(base, "f3-proj"); fs.mkdirSync(proj, { recursive: true });
  const seen = { openai: 0, gemini: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("openai")) { seen.openai++; return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), { status: 429, headers: { "content-type": "application/json" } }); }
    if (u.includes("generativelanguage")) { seen.gemini++; return geminiTextResponse("done via gemini fallback"); }
    return new Response("unexpected url", { status: 500 });
  };
  try {
    const { ui, warns, texts } = makeUi(true);
    const cfg = baseCfg({ geminiKey: "fake-gemini-key-f", fallbacks: ["gemini:gemini-2.5-flash"] });
    const session = new Session({ cfg, cwd: proj, bridgeServer: undefined, ui });
    await session.init();
    await session.send("say hello");
    return `openaiCalls=${seen.openai} geminiCalls=${seen.gemini} assistantText=${JSON.stringify(texts.join("").slice(0, 60))} switchWarns=${JSON.stringify(warns.filter((w) => w.includes("provider switched"))).slice(0, 160)}`;
  } finally { globalThis.fetch = realFetch; }
});

// ------------------------------------------------------------------ F4 --
log("\n-- F4: bridge E2E (fake Studio over real HTTP loopback) --");
await attempt("F4 bridge roundtrip + auth + oversize + timeout", async () => {
  const token = "probe-bridge-token-f";
  const server = new BridgeServer({ port: 0, host: "127.0.0.1", token, jobTimeoutMs: 60000 });
  await server.start();
  const port = server.port;
  const B = `http://127.0.0.1:${port}`;
  const proj = path.join(base, "f4-proj"); fs.mkdirSync(proj, { recursive: true });
  try {
    const { tools } = await buildTools({ cfg: {}, cwd: proj, bridgeServer: server });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const forgeTree = byName.get("forge_tree");
    if (!forgeTree) return `forge_tree NOT in tools (${[...byName.keys()].filter((k) => k.startsWith("forge")).join(",") || "none"})`;
    // Happy path: submit via tool, claim as Studio, post result.
    const auth = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
    const ping = await fetch(`${B}/v1/bridge/ping`, { headers: auth }).then((r) => r.status);
    const jobP = forgeTree.execute({});
    let claimed = null;
    for (let i = 0; i < 40 && !claimed; i++) {
      const r = await fetch(`${B}/v1/bridge/jobs`, { headers: auth });
      const j = await r.json().catch(() => ({}));
      claimed = j.jobs?.[0] || null;
      if (!claimed) await sleep(50);
    }
    let happy = "(no claim)";
    if (claimed) {
      await fetch(`${B}/v1/bridge/jobs/${claimed.id}/result`, { method: "POST", headers: auth, body: JSON.stringify({ result: "FAKE-STUDIO-TREE" }) });
      const out = await jobP;
      happy = `claimedTool=${claimed.tool} toolResult=${JSON.stringify(String(out?.text ?? out).slice(0, 60))}`;
    }
    // Auth failures.
    const noTokPoll = await fetch(`${B}/v1/bridge/jobs`).then((r) => r.status);
    const badTokPoll = await fetch(`${B}/v1/bridge/jobs`, { headers: { Authorization: "Bearer wrong-token" } }).then((r) => r.status);
    // Oversize result (>16MiB drops chunks -> bad json job error).
    const bigP = forgeTree.execute({});
    let bigJob = null;
    for (let i = 0; i < 40 && !bigJob; i++) {
      const r = await fetch(`${B}/v1/bridge/jobs`, { headers: auth });
      const j = await r.json().catch(() => ({}));
      bigJob = j.jobs?.[0] || null;
      if (!bigJob) await sleep(50);
    }
    let bigInfo = "(no claim)";
    if (bigJob) {
      await fetch(`${B}/v1/bridge/jobs/${bigJob.id}/result`, { method: "POST", headers: auth, body: JSON.stringify({ result: "x".repeat(17 * 1024 * 1024) }) });
      const out = await Promise.race([bigP.then((v) => `resolved:${String(v?.text ?? v).slice(0, 60)}`).catch((e) => `threw:${e.message.slice(0, 60)}`), sleep(5000).then(() => "TIMEOUT-5s")]);
      bigInfo = out;
    }
    return `ping=${ping} happy: ${happy} | pollNoToken=${noTokPoll} pollBadToken=${badTokPoll} (401 expected) | oversize17MiB -> ${bigInfo}`;
  } finally {
    try { server.stop(); } catch { /* gone */ }
  }
});
await attempt("F4b bridge job timeout (unclaimed job, 400ms timeout)", async () => {
  const server = new BridgeServer({ port: 0, host: "127.0.0.1", token: "probe-bridge-token-f", jobTimeoutMs: 400 });
  await server.start();
  const proj = path.join(base, "f4b-proj"); fs.mkdirSync(proj, { recursive: true });
  try {
    const { tools } = await buildTools({ cfg: {}, cwd: proj, bridgeServer: server });
    const forgeTree = tools.find((t) => t.name === "forge_tree");
    const t0 = Date.now();
    let outcome = "";
    try { const out = await forgeTree.execute({}); outcome = `resolved ${JSON.stringify(String(out?.text ?? out).slice(0, 80))}`; }
    catch (e) { outcome = `threw ${e.constructor.name}: ${String(e.message).slice(0, 90)}`; }
    return `${outcome} after ${Date.now() - t0}ms (nobody claimed the job)`;
  } finally {
    try { server.stop(); } catch { /* gone */ }
  }
});

// ------------------------------------------------------------------ F5 --
log("\n-- F5: publish vs mock fetchImpl (no network) --");
await attempt("F5 publish success + request shape", async () => {
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url: String(url), method: init?.method, key: init?.headers?.["x-api-key"], bodyBytes: init?.body?.length ?? init?.body?.byteLength });
    return new Response(JSON.stringify({ versionNumber: 42 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const r = await publishPlaceFile(path.join(FIX, "game.rbxl"), {
    cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777", versionType: "Saved", fetchImpl,
  });
  return `result=${JSON.stringify(r).slice(0, 120)} captured=${JSON.stringify(captured)} (bodyBytes should equal fixture ${fs.statSync(path.join(FIX, "game.rbxl")).size})`;
});
await attempt("F5b publish errors redact key; preflight rejects oversize/missing before fetch", async () => {
  const outs = [];
  for (const status of [401, 404, 500]) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ message: `upstream failed, key was fake-pub-key-123 (status ${status})` }), { status, headers: { "content-type": "application/json" } }); };
    try {
      await publishPlaceFile(path.join(FIX, "game.rbxl"), { cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777", fetchImpl });
      outs.push(`${status}: UNEXPECTED SUCCESS`);
    } catch (e) {
      outs.push(`${status}: kind=${e.kind} keyLeaked=${String(e.message).includes("fake-pub-key-123")} calls=${calls} msg=${String(e.message).slice(0, 70)}`);
    }
  }
  // Oversize preflight: >10MiB file must be rejected with ZERO fetch calls.
  const bigFile = path.join(base, "big-place.rbxl");
  fs.writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
  let bigCalls = 0;
  try {
    await publishPlaceFile(bigFile, { cfg: { robloxOpenCloudKey: "fake-pub-key-123" }, universeId: "555", placeId: "777", fetchImpl: async () => { bigCalls++; return new Response("{}", { status: 200 }); } });
    outs.push("oversize: UNEXPECTED SUCCESS");
  } catch (e) { outs.push(`oversize: kind=${e.kind} fetchCalls=${bigCalls} msg=${String(e.message).slice(0, 70)}`); }
  // Missing key: not-configured, zero fetches.
  let noKeyCalls = 0;
  try {
    await publishPlaceFile(path.join(FIX, "game.rbxl"), { cfg: {}, universeId: "555", placeId: "777", fetchImpl: async () => { noKeyCalls++; return new Response("{}", { status: 200 }); } });
    outs.push("nokey: UNEXPECTED SUCCESS");
  } catch (e) { outs.push(`nokey: kind=${e.kind} fetchCalls=${noKeyCalls}`); }
  return outs.join("\n    ");
});

// ------------------------------------------------------------------ F6 --
log("\n-- F6: spawned CLI doctor (process-level E2E) --");
await attempt("F6 doctor hygiene + unknown command exit", async () => {
  const proj = path.join(base, "f6-proj"); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ geminiKey: "fake-gemini-secret-123" }));
  const bin = path.join(ROOT, "cli", "bin", "roforge.js");
  const env = { ...process.env, ROFORGE_CONFIG_DIR: cfgDir };
  delete env.GEMINI_API_KEY; delete env.OPENAI_API_KEY; delete env.ANTHROPIC_API_KEY;
  const doc = spawnSync(process.execPath, [bin, "doctor"], { cwd: proj, encoding: "utf8", timeout: 30000, env });
  const bad = spawnSync(process.execPath, [bin, "frobnicate-xyz"], { cwd: proj, encoding: "utf8", timeout: 30000, env });
  return `doctor exit=${doc.status} mentionsGeminiConfigured=${/gemini/i.test(doc.stdout) && /configured/i.test(doc.stdout)} secretLeaked=${String(doc.stdout).includes("fake-gemini-secret-123")} stderrLen=${String(doc.stderr || "").length} | unknownCmd exit=${bad.status}`;
});

// ------------------------------------------------------------------ F7 --
log("\n-- F7: Rojo interop (ShipDock extract -> rojo build -> ShipDock parse) --");
await attempt("F7 rojo roundtrip on game2.rbxlx", async () => {
  const rojo = path.join(process.env.HOME || "", ".local", "bin", "rojo");
  const rojoBin = fs.existsSync(rojo) ? rojo : (spawnSync("which", ["rojo"], { encoding: "utf8" }).stdout || "").trim();
  if (!rojoBin || !fs.existsSync(rojoBin)) return "SKIPPED: rojo binary not found (local-integration unavailable in this env)";
  const model = parsePlaceFile(path.join(FIX, "game2.rbxlx"));
  const before = countInstances(model);
  const work = path.join(base, "f7-work");
  extractPlace(model, work);
  const outFile = path.join(base, "f7-out.rbxlx");
  const r = spawnSync(rojoBin, ["build", path.join(work, "default.project.json"), "-o", outFile], { encoding: "utf8", timeout: 60000, cwd: work });
  if (r.status !== 0) return `rojo build FAILED exit=${r.status} stderr=${String(r.stderr || "").slice(0, 300)}`;
  const rebuilt = parsePlaceFile(outFile);
  const after = countInstances(rebuilt);
  const srcBefore = scriptSource(findByPath(model.roots, "ReplicatedStorage.InventoryModule"));
  const srcAfterNode = findByPath(rebuilt.roots, "ReplicatedStorage.InventoryModule");
  const srcAfter = srcAfterNode ? scriptSource(srcAfterNode) : "(node missing)";
  return `rojo built ${path.basename(outFile)} (${fs.statSync(outFile).size}B) instances ${before}->${after} InventoryModule sourceEqual=${srcBefore === srcAfter} (rojo drops some $properties in binary/xml paths by design; counts+sources are the contract)`;
});

log("\nDONE");
