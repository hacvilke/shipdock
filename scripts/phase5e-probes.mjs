// Phase 5 Milestone E evidence probes (preserved evidence; disposable tmp
// fixtures, controlled sizes, deterministic generation — no randomness).
// Re-run: node scripts/phase5e-probes.mjs
// E0 context · E1 Phase-3 baseline re-run · E2 place scaling · E3 binary
// scaling · E4 depth cliff · E5 many-file txn · E6 sync scaling + state
// write counting · E7 vault latency · E8 server login/stall · E9 rate
// limiter growth · E10 url_fetch buffering memory · E11 extract/pack +
// index/intel at scale · E12 findByPath worst case · E13 tasks/memory scale
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const CLI = pathToFileURL(path.join(ROOT, "cli", "src") + "/").href;
const FIX = path.join(ROOT, "cli", "test", "fixtures");
const imp = (p) => import(new URL(p, CLI).href);
const log = (...a) => console.log(...a);
async function attempt(label, fn) {
  const t0 = performance.now();
  try {
    const r = await fn();
    log(`${label}: OK (${Math.round(performance.now() - t0)}ms) ${r ? `— ${String(r).slice(0, 900)}` : ""}`);
    return { ok: true, value: r };
  } catch (e) {
    log(`${label}: THREW ${e.constructor.name} (${Math.round(performance.now() - t0)}ms) — ${String(e.message || e).slice(0, 300)}`);
    return { ok: false, error: e };
  }
}
const now = () => performance.now();
const ms = (t0) => Math.round((now() - t0) * 10) / 10;
function median(arr) { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function timedRuns(fn, runs) {
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) { const t0 = now(); last = fn(); times.push(now() - t0); }
  return { medianMs: Math.round(median(times) * 10) / 10, minMs: Math.round(Math.min(...times) * 10) / 10, last };
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5e-"));
log(`== E0 context: node ${process.version}, ${os.platform()}/${os.arch()}, ${os.cpus().length} cores (${os.cpus()[0]?.model || "?"}), totalmem ${(os.totalmem() / 1073741824).toFixed(1)}GiB, fixtures at ${base}`);

const { parsePlaceFile, buildPlaceFile } = await imp("place/build.js");
const { walkAll, findByPath, scriptSource } = await imp("place/model.js");
const { extractPlace, packWorkdir } = await imp("place/extract.js");
const { buildPlaceIndex } = await imp("place/index.js");
const { buildIntelGraph } = await imp("intel.js");
const { opsFromDescriptors, applyTransaction, rollbackTransaction } = await imp("transactions.js");
const { planSync, applySync, snapshotFile } = await imp("sync.js");
const { loadTasks, saveTasks, createTask } = await imp("tasks.js");
const { loadMemory, memoryFilePath, renderMemorySummary } = await imp("memory.js");

function countInstances(model) { let n = 0; walkAll(model.roots, () => n++); return n; }
const SRC = "-- synthetic module\nlocal M = {}\n" + "-- padding line to widen the source payload for realistic sizes\n".repeat(6) + "function M.f(x) return x + 1 end\nreturn M\n";
function genPlace(scriptCount, folderCount = 8) {
  let ref = 0;
  const items = [];
  for (let f = 0; f < folderCount; f++) {
    const inner = [];
    const per = Math.ceil(scriptCount / folderCount);
    for (let i = 0; i < per && scriptCount > 0; i++, scriptCount--) {
      inner.push(`<Item class="ModuleScript" referent="${ref++}"><Properties><string name="Name">Mod_${f}_${i}</string><string name="Source"><![CDATA[${SRC}]]></string></Properties></Item>`);
    }
    items.push(`<Item class="Folder" referent="${ref++}"><Properties><string name="Name">Folder_${f}</string></Properties>${inner.join("")}</Item>`);
  }
  return `<roblox version="4">\n${items.join("\n")}\n</roblox>\n`;
}
function genDeep(depth) {
  let inner = `<Item class="Folder" referent="${depth}"><Properties><string name="Name">Leaf</string></Properties></Item>`;
  for (let d = depth - 1; d >= 0; d--) {
    inner = `<Item class="Folder" referent="${d}"><Properties><string name="Name">L${d}</string></Properties>${inner}</Item>`;
  }
  return `<roblox version="4">\n${inner}\n</roblox>\n`;
}

// ------------------------------------------------------------------ E1 --
log("\n-- E1: Phase 3 perf baseline re-run (identical methodology) --");
await attempt("E1 phase3-perf.mjs re-run", async () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "phase3-perf.mjs")], { encoding: "utf8", timeout: 120000 });
  const lines = String(r.stdout || "").split("\n").filter((l) => l.trim());
  return `exit=${r.status}\n    ${lines.join("\n    ")}`;
});

// ------------------------------------------------------------------ E2 --
log("\n-- E2: synthetic .rbxlx scaling (parse / xml build / reparse) --");
const synthFiles = {};
await attempt("E2 parse+build scaling 200/2k/10k/30k scripts", async () => {
  const outs = [];
  for (const n of [200, 2000, 10000, 30000]) {
    const xml = genPlace(n);
    const file = path.join(base, `synth-${n}.rbxlx`);
    fs.writeFileSync(file, xml);
    synthFiles[n] = file;
    const bytes = fs.statSync(file).size;
    let t0 = now(); const model = parsePlaceFile(file); const tParse = timedRuns(() => parsePlaceFile(file), n <= 2000 ? 5 : 1);
    const tParseOnce = ms(t0) / (n <= 2000 ? 5 : 1);
    const inst = countInstances(model);
    t0 = now();
    const out = path.join(base, `synth-${n}-out.rbxlx`);
    const built = await buildPlaceFile(model, out);
    const tBuild = ms(t0);
    const inst2 = countInstances(parsePlaceFile(out));
    outs.push(`n=${n} fileMB=${(bytes / 1048576).toFixed(2)} instances=${inst} parseMedianMs=${tParse.medianMs} (perParse~${Math.round(tParseOnce * 10) / 10}) xmlBuildMs=${tBuild} via=${built.report.via} reparseInstances=${inst2} warnings=${built.report.warnings.length}`);
  }
  return outs.join("\n    ");
});

// ------------------------------------------------------------------ E3 --
log("\n-- E3: binary scaling (build .rbxl lz4 from 10k model, reparse) --");
await attempt("E3 binary build+parse at 10k", async () => {
  const model = parsePlaceFile(synthFiles[10000]);
  let t0 = now();
  const out = path.join(base, "synth-10000.rbxl");
  const built = await buildPlaceFile(model, out, { compression: "lz4" });
  const tBuild = ms(t0);
  t0 = now();
  const reparsed = parsePlaceFile(out);
  const tParse = ms(t0);
  return `ok=${built.ok} via=${built.report.via} binMB=${(fs.statSync(out).size / 1048576).toFixed(2)} buildMs=${tBuild} parseMs=${tParse} instances=${countInstances(reparsed)} warnings=${built.report.warnings.length} ${built.report.warnings.slice(0, 1).join("").slice(0, 120)}`;
});

// ------------------------------------------------------------------ E4 --
log("\n-- E4: nesting-depth cliff (4096 cap: generation in tmp, parse attempts) --");
await attempt("E4 deep nesting parse/walk", async () => {
  const outs = [];
  for (const depth of [400, 1200, 2400, 3200, 4000]) {
    const file = path.join(base, `deep-${depth}.rbxlx`);
    fs.writeFileSync(file, genDeep(depth));
    const t0 = now();
    try {
      const model = parsePlaceFile(file);
      const tParse = ms(t0);
      let walkInfo = "";
      const tw = now();
      try { const c = countInstances(model); walkInfo = `walkAll ok (${c} nodes, ${ms(tw)}ms)`; }
      catch (e) { walkInfo = `walkAll THREW ${e.constructor.name} after ${ms(tw)}ms`; }
      outs.push(`depth=${depth} parse ok ${tParse}ms; ${walkInfo}`);
    } catch (e) {
      outs.push(`depth=${depth} parse THREW ${e.constructor.name} after ${ms(t0)}ms: ${String(e.message).slice(0, 80)}`);
    }
  }
  return outs.join("\n    ");
});

// ------------------------------------------------------------------ E5 --
log("\n-- E5: many-file transaction (300 files apply + rollback) --");
await attempt("E5 txn 300 files", async () => {
  const dir = path.join(base, "e5-txn"); fs.mkdirSync(dir, { recursive: true });
  const descriptors = [];
  for (let i = 0; i < 300; i++) descriptors.push({ kind: "write", path: `f${String(i).padStart(3, "0")}.txt`, content: `-- file ${i}\n` + "payload line\n".repeat(20) });
  let t0 = now();
  const ops = opsFromDescriptors(dir, descriptors);
  const tOps = ms(t0);
  t0 = now();
  const applied = await applyTransaction(dir, ops, { title: "bulk300" });
  const tApply = ms(t0);
  let verified = 0;
  for (let i = 0; i < 300; i++) { if (fs.readFileSync(path.join(dir, `f${String(i).padStart(3, "0")}.txt`), "utf8").includes(`-- file ${i}\n`)) verified++; }
  t0 = now();
  const rb = applied.journal ? rollbackTransaction(dir, applied.journal.id, { force: true }) : { ok: false };
  const tRollback = ms(t0);
  const remaining = fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).length;
  return `opsFromDescriptors=${tOps}ms apply=${tApply}ms ok=${applied.ok} verified=${verified}/300 rollback=${tRollback}ms ok=${rb.ok} txtRemainingAfterRollback=${remaining} journalFiles=${applied.journal?.files?.length}`;
});

// ------------------------------------------------------------------ E6 --
log("\n-- E6: sync scaling + state-write counting (240-script place, fake adapter) --");
await attempt("E6 sync apply 240 scripts", async () => {
  const dir = path.join(base, "e6-sync"); fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(synthFiles[2000], path.join(dir, "big.rbxlx")); // 2000 scripts — bigger than needed; snapshot cost measured too
  const tSnap = timedRuns(() => snapshotFile(path.join(dir, "big.rbxlx")), 3);
  // Count sync-state writes/bytes during applySync by patching fs.
  const realWrite = fs.writeFileSync; const realRename = fs.renameSync;
  let stateWrites = 0, stateBytes = 0;
  fs.writeFileSync = function (p, data, ...rest) {
    const s = String(p);
    if (s.includes(`${path.sep}.shipdock${path.sep}sync${path.sep}`)) { stateWrites++; stateBytes += Buffer.byteLength(Buffer.isBuffer(data) ? data : String(data)); }
    return realWrite.call(fs, p, data, ...rest);
  };
  let adapterWrites = 0;
  const adapter = { listScripts: async () => [], writeScript: async () => { adapterWrites++; } };
  try {
    const t0 = now();
    const r = await applySync(dir, { placePath: "big.rbxlx", adapter, direction: "push" });
    const tApply = ms(t0);
    const t1 = now();
    const plan = await planSync(dir, { placePath: "big.rbxlx", adapter });
    const tPlan = ms(t1);
    fs.writeFileSync = realWrite; fs.renameSync = realRename;
    return `snapshotFile(2000 scripts) medianMs=${tSnap.medianMs} | applySync push: ${tApply}ms ok=${r.ok} adapterWrites=${adapterWrites} stateFileWrites=${stateWrites} stateBytesWritten=${stateBytes} (${(stateBytes / 1048576).toFixed(2)}MiB) | planSync after: ${tPlan}ms ok=${plan.ok} ops=${plan.ops?.length ?? "?"}`;
  } finally {
    fs.writeFileSync = realWrite; fs.renameSync = realRename;
  }
});

// ------------------------------------------------------------------ E7 --
log("\n-- E7: vault latency (plain vs passphrase/scrypt) --");
await attempt("E7 vault ops latency", async () => {
  const creds = await imp("credentials.js");
  const runSet = (label, dir, n) => {
    const prev = process.env.ROFORGE_CONFIG_DIR; process.env.ROFORGE_CONFIG_DIR = dir;
    try {
      const t0 = now();
      for (let i = 0; i < n; i++) creds.setCredential("generic", `k${i}`, `v${i}`);
      const tSet = ms(t0);
      const t1 = now();
      for (let i = 0; i < n; i++) creds.getCredential("generic", `k${i}`);
      const tGet = ms(t1);
      return `${label}: set avg=${(tSet / n).toFixed(2)}ms get avg=${(tGet / n).toFixed(2)}ms (n=${n})`;
    } finally {
      if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR; else process.env.ROFORGE_CONFIG_DIR = prev;
    }
  };
  const plain = runSet("plain", path.join(base, "e7-plain"), 40);
  const prevPass = process.env.SHIPDOCK_VAULT_PASSPHRASE;
  process.env.SHIPDOCK_VAULT_PASSPHRASE = "probe-e7-passphrase";
  let enc;
  try { enc = runSet("passphrase(scrypt)", path.join(base, "e7-enc"), 12); }
  finally {
    if (prevPass === undefined) delete process.env.SHIPDOCK_VAULT_PASSPHRASE; else process.env.SHIPDOCK_VAULT_PASSPHRASE = prevPass;
  }
  return `${plain} · ${enc}`;
});

// ------------------------------------------------------------------ E8 --
log("\n-- E8: server login cost + event-loop stall (spawned loopback server) --");
await attempt("E8 server scrypt stall", async () => {
  const dataDir = path.join(base, "e8-data"); fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [path.join(ROOT, "server", "src", "index.js")], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", ROFORGE_DATA_DIR: dataDir, ROFORGE_SECRET: "probe-e8" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const rssOf = () => {
    try {
      const s = fs.readFileSync(`/proc/${child.pid}/status`, "utf8");
      const m = /VmRSS:\s+(\d+) kB/.exec(s); return m ? Math.round(Number(m[1]) / 1024) : -1;
    } catch { return -1; }
  };
  try {
    const B = await new Promise((resolve, reject) => {
      let buf = ""; const timer = setTimeout(() => reject(new Error("no listen: " + buf)), 15000);
      child.stdout.on("data", (d) => { buf += String(d); const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buf); if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); } });
      child.once("error", reject);
    });
    const login = (u, p) => fetch(`${B}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) }).then((r) => r.status);
    const health = async () => { const t0 = now(); const r = await fetch(`${B}/health`); await r.text().catch(() => {}); return Math.round((now() - t0) * 10) / 10; };
    await login("benchuser", "bench-password-1");
    const rss0 = rssOf();
    const hIdle = await health();
    const seqTimes = [];
    for (let i = 0; i < 12; i++) { const t0 = now(); await login("benchuser", `wrong-password-${i}`); seqTimes.push(now() - t0); }
    const seqAvg = Math.round((seqTimes.reduce((a, b) => a + b, 0) / seqTimes.length) * 10) / 10;
    // Parallel burst: 12 wrong logins at once; sample /health during it.
    const burstP = Promise.all(Array.from({ length: 12 }, (_, i) => login("benchuser", `burst-wrong-${i}`)));
    const healthDuring = [];
    for (let i = 0; i < 3; i++) { healthDuring.push(await health()); await new Promise((r) => setTimeout(r, 30)); }
    const tb = now();
    const burstResults = await burstP;
    const burstWall = Math.round(ms(tb));
    const rss1 = rssOf();
    return `sequential wrong-login avg=${seqAvg}ms (n=12, scrypt per attempt) | parallel burst of 12 wall=${burstWall}ms statuses=${[...new Set(burstResults)].join(",")} (~12x${seqAvg}ms if serialized by sync scrypt) | /health idle=${hIdle}ms during-burst=[${healthDuring.join(", ")}]ms | server RSS ${rss0}MB -> ${rss1}MB`;
  } finally {
    try { child.kill("SIGTERM"); } catch { /* gone */ }
  }
});

// ------------------------------------------------------------------ E9 --
log("\n-- E9: rate-limiter memory retention (in-process module measure) --");
await attempt("E9 ratelimit heap growth", async () => {
  const { checkRate, _reset } = await import(pathToFileURL(path.join(ROOT, "server", "src", "ratelimit.js")).href);
  _reset();
  global.gc?.();
  const h0 = process.memoryUsage().heapUsed;
  const t0 = now();
  const N = 30000;
  for (let i = 0; i < N; i++) checkRate(`1.2.3.4:user${i}`, 5, 1_700_000_000_000);
  const tFill = ms(t0);
  global.gc?.();
  const h1 = process.memoryUsage().heapUsed;
  // Access every key again after the window expires: arrays prune, keys stay?
  for (let i = 0; i < N; i++) checkRate(`1.2.3.4:user${i}`, 5, 1_700_000_000_000 + 61000);
  global.gc?.();
  const h2 = process.memoryUsage().heapUsed;
  _reset();
  global.gc?.();
  const h3 = process.memoryUsage().heapUsed;
  const mb = (n) => Math.round((n / 1048576) * 10) / 10;
  return `${N} distinct keys filled in ${tFill}ms; heap delta after fill=${mb(h1 - h0)}MB (${Math.round((h1 - h0) / N)}B/key); after expiry re-access=${mb(h2 - h0)}MB (keys retained if ~unchanged); after _reset=${mb(h3 - h0)}MB`;
});

// ----------------------------------------------------------------- E10 --
log("\n-- E10: url_fetch buffering memory (counting stub fetch, both impls) --");
await attempt("E10 fetchUrl materialization", async () => {
  const { fetchUrl: cliFetch } = await imp("tools/web.js");
  const srv = await import(pathToFileURL(path.join(ROOT, "server", "src", "tools", "urlfetch.js")).href);
  const srvFetch = srv.fetchUrl || srv.fetchURL || srv.default;
  const realFetch = globalThis.fetch;
  const countingFetch = (size, counter) => async () => {
    counter.bytes = size;
    const buf = Buffer.alloc(size, 0x61);
    return {
      status: 200, ok: true,
      headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "text/plain" : null) },
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };
  const heapMB = () => Math.round((process.memoryUsage().heapUsed / 1048576) * 10) / 10;
  const run = async (label, fn, size) => {
    const counter = { bytes: 0 };
    globalThis.fetch = countingFetch(size, counter);
    global.gc?.();
    const h0 = heapMB();
    const t0 = now();
    let outcome = "";
    try { const r = await fn("http://93.184.216.34/big.txt"); outcome = `returned len=${String(r?.text ?? r).length}`; }
    catch (e) { outcome = `threw "${String(e.message).slice(0, 50)}"`; }
    const dt = ms(t0);
    global.gc?.();
    const h1 = heapMB();
    return `${label} ${(size / 1048576)}MiB body: materialized=${(counter.bytes / 1048576)}MiB elapsed=${dt}ms heapDelta=${Math.round((h1 - h0) * 10) / 10}MB ${outcome}`;
  };
  const outs = [];
  try {
    outs.push(await run("CLI", cliFetch, 1 * 1024 * 1024));
    outs.push(await run("CLI", cliFetch, 8 * 1024 * 1024));
    outs.push(await run("CLI", cliFetch, 32 * 1024 * 1024));
    if (typeof srvFetch === "function") outs.push(await run("server", srvFetch, 8 * 1024 * 1024));
    else outs.push(`server urlfetch export not found (exports: ${Object.keys(srv).join(",")})`);
  } finally {
    globalThis.fetch = realFetch;
  }
  return outs.join("\n    ");
});

// ----------------------------------------------------------------- E11 --
log("\n-- E11: extract/pack + index/intel at 10k instances --");
await attempt("E11 extract/pack/index/intel 10k", async () => {
  const model = parsePlaceFile(synthFiles[10000]);
  const work = path.join(base, "e11-work");
  let t0 = now(); extractPlace(model, work); const tExtract = ms(t0);
  const model2 = parsePlaceFile(synthFiles[10000]);
  t0 = now(); packWorkdir(model2, work, {}); const tPack = ms(t0);
  t0 = now(); const idx = buildPlaceIndex(synthFiles[10000]); const tIdx = ms(t0);
  t0 = now(); const graph = buildIntelGraph(synthFiles[10000]); const tIntel = ms(t0);
  return `extract=${tExtract}ms pack=${tPack}ms sourcesEqualAfterPack=${scriptSource(findByPath(model2.roots, "Folder_0.Mod_0_0")) === SRC} buildPlaceIndex=${tIdx}ms (entries=${idx?.size ?? idx?.length ?? Object.keys(idx || {}).length}) buildIntelGraph=${tIntel}ms`;
});

// ----------------------------------------------------------------- E12 --
log("\n-- E12: findByPath worst case on 30k-instance tree --");
await attempt("E12 findByPath repeated worst-case lookups", async () => {
  const model = parsePlaceFile(synthFiles[30000]);
  const paths = [];
  walkAll(model.roots, (node, p) => paths.push(p));
  const lastPath = paths[paths.length - 1];
  const hit = timedRuns(() => findByPath(model.roots, lastPath), 20);
  const miss = timedRuns(() => findByPath(model.roots, "Folder_7.DoesNotExist"), 20);
  return `instances=${paths.length} lastPath=${lastPath} hitMedian=${hit.medianMs}ms/call missMedian=${miss.medianMs}ms/call (full-scan cost paid per tool call)`;
});

// ----------------------------------------------------------------- E13 --
log("\n-- E13: tasks + memory at scale --");
await attempt("E13 tasks/memory scaling", async () => {
  const dir = path.join(base, "e13"); fs.mkdirSync(dir, { recursive: true });
  const many = Array.from({ length: 5000 }, (_, i) => ({ id: `t${i}`, title: `task ${i}`, status: "open", items: [], createdAt: "2026-01-01T00:00:00.000Z" }));
  let t0 = now(); saveTasks(dir, many); const tSave = ms(t0);
  const tLoad = timedRuns(() => loadTasks(dir), 5);
  t0 = now(); createTask(dir, { title: "one more" }); const tCreate = ms(t0);
  // Memory journal with large arrays (schema per F1 raw shape).
  const memDir = path.join(base, "e13-mem");
  fs.mkdirSync(path.dirname(memoryFilePath(memDir)), { recursive: true });
  const bigMem = {
    version: 1, objective: "big", plan: [], inspectedFiles: Array.from({ length: 2000 }, (_, i) => `src/file-${i}.lua`),
    changedFiles: Array.from({ length: 500 }, (_, i) => `src/changed-${i}.lua`),
    findings: Array.from({ length: 2000 }, (_, i) => `finding ${i} with some text to render`),
    problems: [], lastSuccessfulOperation: null, toolActivity: {}, updatedAt: "2026-01-01T00:00:00.000Z",
  };
  fs.writeFileSync(memoryFilePath(memDir), JSON.stringify(bigMem));
  const memBytes = fs.statSync(memoryFilePath(memDir)).size;
  t0 = now(); const loaded = loadMemory(memDir); const tMemLoad = ms(t0);
  t0 = now(); const summary = renderMemorySummary(loaded, {}); const tRender = ms(t0);
  return `tasks(5000): save=${tSave}ms loadMedian=${tLoad.medianMs}ms createTask(rewrite-all)=${tCreate}ms | memory(${memBytes}B journal): load=${tMemLoad}ms renderSummary=${tRender}ms summaryLen=${String(summary).length}`;
});

log("\nDONE");
