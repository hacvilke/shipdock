// Phase 5 Milestone D evidence probes (preserved evidence; fake secrets
// only, disposable tmp fixtures). Re-run: node scripts/phase5d-probes.mjs
// D1 torn writes (patched fs) · D2 corrupt loaders + server users race
// D3 txn journal tamper · D4 txn concurrency · D5 sync SIGKILL/recover
// D6 txn SIGKILL/recover · D7 lost-update races · D8 ProfileStore Mock
// outage scenarios (Luau, fake DS only) · D9 rbxlx source integrity
import fs from "node:fs";
import assert from "node:assert";
import os from "node:os";
import path from "node:path";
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
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`${label}: OK (${Date.now() - t0}ms) ${r ? `— ${String(r).slice(0, 900)}` : ""}`);
    return { ok: true, value: r };
  } catch (e) {
    log(`${label}: THREW ${e.constructor.name} (${Date.now() - t0}ms) — ${String(e.message || e).slice(0, 260)}`);
    return { ok: false, error: e };
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const byName = (tools) => new Map(tools.map((t) => [t.name, t]));

// One-shot torn write: the next writeFileSync matching pred writes only a
// prefix of the buffer, then throws — simulating process death mid-write.
const realWriteFileSync = fs.writeFileSync;
function tornNextWrite(pred, fraction) {
  fs.writeFileSync = function (p, data, ...rest) {
    if (pred(String(p))) {
      fs.writeFileSync = realWriteFileSync;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
      realWriteFileSync.call(fs, p, buf.subarray(0, Math.floor(buf.length * fraction)));
      throw new Error("SIMULATED CRASH mid-write");
    }
    return realWriteFileSync.call(fs, p, data, ...rest);
  };
}
function restoreWrites() { fs.writeFileSync = realWriteFileSync; }

const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5d-"));
const proj = path.join(base, "proj");
fs.mkdirSync(path.join(proj, ".shipdock"), { recursive: true });
fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(proj, "game.rbxlx"));
fs.copyFileSync(path.join(FIX, "game.rbxl"), path.join(proj, "game.rbxl"));
fs.copyFileSync(path.join(FIX, "game2.rbxlx"), path.join(proj, "game2.rbxlx"));
log(`== fixtures at ${base}`);

const { projectTools } = await imp("tools/project.js");
const { placeTools } = await imp("tools/place.js");
const { parsePlaceFile } = await imp("place/build.js");
const { buildPlaceFile } = await imp("place/build.js");
const { findByPath, scriptSource, walkAll, isScript, setProp } = await imp("place/model.js");
const { loadTasks, saveTasks, createTask, renderTask, updateTaskItem, tasksFile } = await imp("tasks.js");
const { loadFileConfig, saveFileConfig, resolveConfig, configFile } = await imp("config.js");
const { loadSyncState, syncStatePath, planSync, renderSyncStatus, snapshotFile } = await imp("sync.js");
const {
  txnDir, backupDir, loadTransaction, listTransactions, opsFromDescriptors,
  applyTransaction, rollbackTransaction, recoverTransactions, planTransaction,
} = await imp("transactions.js");
const { loadMemory, memoryFilePath, recordTurnMemory } = await imp("memory.js");
const { extractPlace, packWorkdir } = await imp("place/extract.js");
const projTools = byName(projectTools({ cwd: proj }));
const placeT = byName(placeTools({ cwd: proj }));

function scriptMapOf(model) {
  const map = {};
  walkAll(model.roots, (node, p) => { if (isScript(node)) map[p] = scriptSource(node); });
  return map;
}
function countInstances(model) {
  let n = 0; walkAll(model.roots, () => n++); return n;
}

// --------------------------------------------------------------- D1 torn --
log("\n-- D1: torn writes via one-shot patched fs.writeFileSync --");
await attempt("D1.1 tasks.json torn save -> loader + next create", async () => {
  const dir = path.join(base, "d1-tasks"); fs.mkdirSync(path.join(dir, ".shipdock"), { recursive: true });
  saveTasks(dir, [{ id: "t1", title: "keep-me", status: "open", items: [] }]);
  tornNextWrite((p) => p.endsWith("tasks.json"), 0.4);
  try { saveTasks(dir, [{ id: "t2", title: "x".repeat(4000), status: "open", items: [] }]); }
  catch (e) { /* simulated crash */ }
  restoreWrites();
  const loaded = loadTasks(dir);
  let next = "";
  try { const c = createTask(dir, { title: "after-crash" }); next = `createTask ok id=${c.id} totalNow=${loadTasks(dir).length}`; }
  catch (e) { next = `createTask THREW ${e.constructor.name}: ${e.message}`; }
  return `afterTornWrite loadTasks len=${loaded.length} (history t1 silently gone if 0); ${next}`;
});
await attempt("D1.2 config.json torn save -> loader", async () => {
  const dir = path.join(base, "d1-config");
  const prev = process.env.ROFORGE_CONFIG_DIR;
  process.env.ROFORGE_CONFIG_DIR = dir;
  try {
    saveFileConfig({ bridge: { token: "tok-original" }, geminiKey: "fake-key-keep" });
    tornNextWrite((p) => p.endsWith("config.json"), 0.3);
    try { saveFileConfig({ bridge: { token: "t".repeat(3000) } }); } catch { /* simulated crash */ }
    restoreWrites();
    const loaded = loadFileConfig();
    return `loadFileConfig keys=${Object.keys(loaded).join(",") || "(empty)"} bridgeTokenSurvived=${loaded?.bridge?.token === "tok-original"}`;
  } finally {
    if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR; else process.env.ROFORGE_CONFIG_DIR = prev;
  }
});
await attempt("D1.3 users.json torn register -> silent account reset", async () => {
  const dataDir = path.join(base, "d1-users");
  fs.mkdirSync(dataDir, { recursive: true });
  const prevEnv = process.env.ROFORGE_DATA_DIR;
  process.env.ROFORGE_DATA_DIR = dataDir;
  process.env.ROFORGE_SECRET = process.env.ROFORGE_SECRET || "probe-d5";
  // Fresh module graph for server auth/config with the tmp data dir.
  const auth = await import(new URL("auth.js", pathToFileURL(path.join(ROOT, "server", "src") + "/")).href + `?d1=${Date.now()}`);
  try {
    const first = auth.login("victim1", "correct-password-1");
    const usersFile = path.join(dataDir, "users.json");
    const intact = JSON.parse(fs.readFileSync(usersFile, "utf8"));
    tornNextWrite((p) => p.endsWith("users.json"), 0.35);
    let crashInfo = "";
    try { auth.login("user2", "password-user2"); crashInfo = "no crash (unexpected)"; }
    catch (e) { crashInfo = `register user2 threw ${e.message}`; }
    restoreWrites();
    const tornRaw = fs.readFileSync(usersFile, "utf8");
    // victim1's pre-crash token now authenticates against an unparseable store:
    let afterInfo = "";
    try {
      const again = auth.login("victim1", "correct-password-1");
      afterInfo = `victim1 re-login issued fresh token=${Boolean(again.token)} (account silently reset if store was lost)`;
    } catch (e) { afterInfo = `victim1 re-login THREW ${e.code || e.message}`; }
    let hijackInfo = "";
    try {
      const evil = auth.login("victim1", "attacker-chosen-9");
      hijackInfo = `login with attacker-chosen password -> token=${Boolean(evil.token)} (reset/hijack if 200 after reset)`;
    } catch (e) { hijackInfo = `attacker login rejected ${e.code}`; }
    return `seededUsers=${Object.keys(intact).join(",")} | ${crashInfo} | tornFileBytes=${tornRaw.length} parses=${(()=>{try{JSON.parse(tornRaw);return true;}catch{return false;}})()} | ${afterInfo} | ${hijackInfo}`;
  } finally {
    if (prevEnv === undefined) delete process.env.ROFORGE_DATA_DIR; else process.env.ROFORGE_DATA_DIR = prevEnv;
  }
});
await attempt("D1.4 project_write torn -> partial source left behind", async () => {
  const target = path.join(proj, "src/big.lua");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  tornNextWrite((p) => p.endsWith("big.lua"), 0.3);
  let threw = "";
  try { await projTools.get("project_write").execute({ path: "src/big.lua", content: "-- line\n".repeat(2000) }); }
  catch (e) { threw = e.message; }
  restoreWrites();
  const onDisk = fs.readFileSync(target, "utf8");
  return `threw="${threw}" bytesOnDisk=${onDisk.length} (expected 16000) partialPrefixOnly=${onDisk.length < 16000}`;
});
await attempt("D1.5 place_write_script torn on .rbxlx -> truncated XML left, parses partial?", async () => {
  const target = path.join(proj, "torn.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), target);
  const instancesBefore = countInstances(parsePlaceFile(target));
  tornNextWrite((p) => path.resolve(String(p)) === target, 0.4);
  let threw = "";
  try {
    await placeT.get("place_write_script").execute({ path: "torn.rbxlx", instance: "ServerScriptService.GameMain", source: "-- edited\n".repeat(50) });
  } catch (e) { threw = `${e.constructor.name}: ${String(e.message).slice(0, 60)}`; }
  restoreWrites();
  let parseInfo = "";
  try {
    const m = parsePlaceFile(target);
    parseInfo = `PARSES as partial model: instances=${countInstances(m)} (was ${instancesBefore}) roots=${m.roots.length}`;
  } catch (e) { parseInfo = `parse throws ${e.constructor.name}: ${String(e.message).slice(0, 70)}`; }
  return `threw="${threw}" fileBytes=${fs.statSync(target).size}; ${parseInfo}`;
});
await attempt("D1.6 place_write_script torn on .rbxl (binary surgery) -> corrupt binary left?", async () => {
  const target = path.join(proj, "torn.rbxl");
  fs.copyFileSync(path.join(FIX, "game.rbxl"), target);
  const instancesBefore = countInstances(parsePlaceFile(target));
  tornNextWrite((p) => path.resolve(String(p)) === target, 0.4);
  let threw = "";
  try {
    await placeT.get("place_write_script").execute({ path: "torn.rbxl", instance: "ServerScriptService.GameMain", source: "-- edited\n".repeat(50) });
  } catch (e) { threw = `${e.constructor.name}: ${String(e.message).slice(0, 60)}`; }
  restoreWrites();
  let parseInfo = "";
  try {
    const m = parsePlaceFile(target);
    parseInfo = `PARSES: instances=${countInstances(m)} (was ${instancesBefore})`;
  } catch (e) { parseInfo = `parse throws ${e.constructor.name}: ${String(e.message).slice(0, 70)}`; }
  return `threw="${threw}" fileBytes=${fs.statSync(target).size} (orig ${fs.statSync(path.join(FIX, "game.rbxl")).size}); ${parseInfo}`;
});

// ------------------------------------------------------------ D2 loaders --
log("\n-- D2: corrupt-loader matrix (tasks/config/sync/memory) --");
await attempt("D2.1 tasks entries with missing fields -> downstream ops", async () => {
  const dir = path.join(base, "d2-tasks"); fs.mkdirSync(path.join(dir, ".shipdock"), { recursive: true });
  fs.writeFileSync(tasksFile(dir), JSON.stringify({ tasks: [{ id: "t9" }, { id: "t10", title: "x", items: "nope", status: "open" }] }));
  const outs = [];
  try { outs.push(`renderTask(t9): ${renderTask(loadTasks(dir)[0]).slice(0, 40).replace(/\n/g, " ")}`); }
  catch (e) { outs.push(`renderTask THREW ${e.constructor.name}: ${e.message}`); }
  try { const u = updateTaskItem(dir, "t9", { text: "new item" }); outs.push(`updateTaskItem(t9) ok items=${JSON.stringify(u.items)}`); }
  catch (e) { outs.push(`updateTaskItem THREW ${e.constructor.name}: ${e.message}`); }
  return outs.join(" · ");
});
await attempt("D2.2 config shapes -> resolveConfig + doctor-style access", async () => {
  const outs = [];
  for (const [label, content] of [
    ["bridge-null", '{"bridge":null}'],
    ["bridge-string", '{"bridge":"x"}'],
    ["top-array", "[]"],
    ["top-string", '"hello"'],
    ["bridge-port-string", '{"bridge":{"port":"abc","token":123}}'],
    ["mcpUrl-number", '{"mcpUrl":42}'],
  ]) {
    const dir = path.join(base, `d2-config-${label}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), content);
    const prev = process.env.ROFORGE_CONFIG_DIR;
    process.env.ROFORGE_CONFIG_DIR = dir;
    try {
      const cfg = resolveConfig();
      let access = "";
      try { access = `cfg.bridge.port=${cfg.bridge?.port} cfg.bridge.tokenType=${typeof cfg.bridge?.token}`; }
      catch (e) { access = `ACCESS THREW ${e.message}`; }
      outs.push(`${label}: bridge=${JSON.stringify(cfg.bridge)?.slice(0, 40)} mcpUrlType=${typeof cfg.mcpUrl} ${access}`);
    } catch (e) {
      outs.push(`${label}: resolveConfig THREW ${e.constructor.name}: ${String(e.message).slice(0, 60)}`);
    } finally {
      if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR; else process.env.ROFORGE_CONFIG_DIR = prev;
    }
  }
  return outs.join(" · ");
});
await attempt("D2.3 sync state shapes -> planSync + renderSyncStatus", async () => {
  const adapter = { listScripts: async () => [], writeScript: async () => {} };
  const outs = [];
  for (const [label, content] of [
    ["number", "42"], ["array", "[]"], ["scripts-string", '{"scripts":"nope"}'],
    ["scripts-array", '{"scripts":[]}'], ["scripts-badhash", '{"scripts":{"a":{"hash":123}}}'], ["bogus", '{"bogus":true}'],
  ]) {
    const dir = path.join(base, `d2-sync-${label}`);
    fs.mkdirSync(path.join(dir, ".shipdock", "sync"), { recursive: true });
    fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(dir, "game.rbxlx"));
    fs.writeFileSync(syncStatePath(dir, "game.rbxlx"), content);
    try {
      const r = await planSync(dir, { placePath: "game.rbxlx", adapter });
      outs.push(`${label}: planSync ok=${r.ok} problems=${JSON.stringify(r.problems).slice(0, 60)}`);
    } catch (e) { outs.push(`${label}: planSync THREW ${e.constructor.name}: ${e.message}`); }
    try {
      const st = loadSyncState(dir, "game.rbxlx");
      const rendered = renderSyncStatus(st, "game.rbxlx");
      outs.push(`  renderStatus(${label}) ok len=${String(rendered).length}`);
    } catch (e) { outs.push(`  renderStatus(${label}) THREW ${e.constructor.name}: ${e.message}`); }
  }
  return outs.join("\n    ");
});
await attempt("D2.4 memory journal shapes -> loadMemory", async () => {
  const outs = [];
  for (const [label, content] of [
    ["missing", null], ["truncated", '{"turns":[{"objective":"x"'], ["array", "[]"],
    ["turns-string", '{"turns":"nope"}'], ["turns-junk", '{"turns":[null,42,{"objective":"ok"}]}'],
  ]) {
    const dir = path.join(base, `d2-mem-${label}`);
    fs.mkdirSync(path.dirname(memoryFilePath(dir)), { recursive: true });
    if (content !== null) fs.writeFileSync(memoryFilePath(dir), content);
    try {
      const m = loadMemory(dir);
      outs.push(`${label}: -> ${m === null ? "null" : `object turns=${Array.isArray(m.turns) ? m.turns.length : typeof m.turns}`}`);
    } catch (e) { outs.push(`${label}: THREW ${e.constructor.name}: ${e.message}`); }
  }
  // recordTurnMemory on a junk-loaded journal: does saving heal or crash?
  try {
    const dir = path.join(base, "d2-mem-turns-junk");
    recordTurnMemory(dir, { objective: "after junk", assistantText: "done", calls: [] });
    outs.push(`recordAfterJunk ok turns=${loadMemory(dir)?.turns?.length}`);
  } catch (e) { outs.push(`recordAfterJunk THREW ${e.constructor.name}: ${e.message}`); }
  return outs.join(" · ");
});

// ------------------------------------------------------------- D3 journals -
log("\n-- D3: transaction journal tamper matrix --");
function craftJournal(dir, id, journal) {
  fs.mkdirSync(txnDir(dir), { recursive: true });
  fs.writeFileSync(path.join(txnDir(dir), `${id}.json`), typeof journal === "string" ? journal : JSON.stringify(journal, null, 2));
}
await attempt("D3.1 torn x9 journal listed as unreadable; recover is a no-op for it", async () => {
  const dir = path.join(base, "d3-torn"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "keep.txt"), "keep\n");
  craftJournal(dir, "x9", '{"id":"x9","status":"applying","files":[{"path":"keep.txt"');
  const listed = listTransactions(dir);
  const reports = recoverTransactions(dir);
  return `listed=${JSON.stringify(listed)} recoverReports=${reports.length} keepStill=${fs.readFileSync(path.join(dir, "keep.txt"), "utf8").trim()}`;
});
await attempt("D3.2 applying journal WITHOUT files[] -> recoverTransactions", async () => {
  const dir = path.join(base, "d3-nofiles"); fs.mkdirSync(dir, { recursive: true });
  craftJournal(dir, "x10", { id: "x10", status: "applying", title: "crafted" });
  try {
    const reports = recoverTransactions(dir);
    return `recover returned reports=${reports.length} problems=${JSON.stringify(reports[0]?.problems || [])}`;
  } catch (e) { return `recover THREW ${e.constructor.name}: ${e.message}`; }
});
await attempt("D3.3 applying journal with missing backup file -> reported, file untouched", async () => {
  const dir = path.join(base, "d3-nobackup"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "victim.txt"), "half-applied\n");
  craftJournal(dir, "x11", {
    id: "x11", status: "applying", title: "crafted",
    files: [{ path: "victim.txt", existsBefore: true, hashBefore: sha(Buffer.from("original\n")), hashAfter: sha(Buffer.from("half-applied\n")), backup: ".shipdock/backups/x11/bak0", applied: true }],
  });
  const reports = recoverTransactions(dir);
  return `reports=${reports.length} problems=${JSON.stringify(reports[0]?.problems)} victimStill=${fs.readFileSync(path.join(dir, "victim.txt"), "utf8").trim()}`;
});
await attempt("D3.4 rollback: journal path traversal (../) -> refuse or escape?", async () => {
  const dir = path.join(base, "d3-trav", "proj"); fs.mkdirSync(dir, { recursive: true });
  const outsideFile = path.join(base, "d3-trav", "evil-out.txt");
  fs.writeFileSync(outsideFile, "EVIL-CURRENT\n");
  craftJournal(dir, "x12", {
    id: "x12", status: "committed", title: "crafted",
    files: [{ path: "../evil-out.txt", existsBefore: false, hashBefore: null, hashAfter: sha(Buffer.from("EVIL-CURRENT\n")), backup: null, applied: true }],
  });
  try {
    const r = rollbackTransaction(dir, "x12", { force: true });
    return `rollback ok=${r.ok} problems=${JSON.stringify(r.problems)} outsideStill=${fs.readFileSync(outsideFile, "utf8").trim()}`;
  } catch (e) {
    return `rollback THREW ${e.constructor.name}: ${e.message} (uncaught) outsideStill=${fs.readFileSync(outsideFile, "utf8").trim()}`;
  }
});
await attempt("D3.5 rollback: backup path traversal reads outside file into project", async () => {
  const dir = path.join(base, "d3-baktrav", "proj"); fs.mkdirSync(dir, { recursive: true });
  const secret = path.join(base, "d3-baktrav", "outside-secret.txt");
  fs.writeFileSync(secret, "EXFIL-CONTENT\n");
  fs.writeFileSync(path.join(dir, "target.txt"), "CUR\n");
  craftJournal(dir, "x13", {
    id: "x13", status: "committed", title: "crafted",
    files: [{ path: "target.txt", existsBefore: true, hashBefore: sha(Buffer.from("ORIG\n")), hashAfter: sha(Buffer.from("CUR\n")), backup: "../outside-secret.txt", applied: true }],
  });
  try {
    const r = rollbackTransaction(dir, "x13", { force: true });
    return `rollback ok=${r.ok} targetNow=${JSON.stringify(fs.readFileSync(path.join(dir, "target.txt"), "utf8"))} (EXFIL inside project if traversal read succeeded)`;
  } catch (e) {
    return `rollback THREW ${e.constructor.name}: ${e.message}; targetNow=${JSON.stringify(fs.readFileSync(path.join(dir, "target.txt"), "utf8"))}`;
  }
});

// ---------------------------------------------------------- D4 txn race --
log("\n-- D4: transaction concurrency / duplicate apply --");
await attempt("D4.1 double-apply same ops sequentially", async () => {
  const dir = path.join(base, "d4-double"); fs.mkdirSync(dir, { recursive: true });
  const ops = opsFromDescriptors(dir, [{ kind: "write", path: "twice.txt", content: "v1\n" }]);
  const r1 = await applyTransaction(dir, ops, { title: "first" });
  const r2 = await applyTransaction(dir, ops, { title: "second" });
  return `firstOk=${r1.ok} secondOk=${r2.ok} secondProblems=${JSON.stringify(r2.problems || [])} content=${JSON.stringify(fs.readFileSync(path.join(dir, "twice.txt"), "utf8"))} journals=${listTransactions(dir).map((j) => j.id + ":" + j.status).join(",")}`;
});
await attempt("D4.2 concurrent applies to the same target (Promise.all)", async () => {
  const dir = path.join(base, "d4-race"); fs.mkdirSync(dir, { recursive: true });
  const opsA = opsFromDescriptors(dir, [{ kind: "write", path: "race.txt", content: "AAAA\n" }]);
  const opsB = opsFromDescriptors(dir, [{ kind: "write", path: "race.txt", content: "BBBB\n" }]);
  const settled = await Promise.allSettled([
    applyTransaction(dir, opsA, { title: "A" }),
    applyTransaction(dir, opsB, { title: "B" }),
  ]);
  const summary = settled.map((s) => s.status === "fulfilled" ? `ok=${s.value.ok} probs=${JSON.stringify(s.value.problems || [])}` : `REJECTED ${s.reason?.message}`).join(" | ");
  const content = fs.existsSync(path.join(dir, "race.txt")) ? fs.readFileSync(path.join(dir, "race.txt"), "utf8").trim() : "(missing)";
  const journals = listTransactions(dir);
  const journalRaws = journals.map((j) => {
    try { JSON.parse(fs.readFileSync(path.join(txnDir(dir), `${j.id}.json`), "utf8")); return `${j.id}:parse-ok`; }
    catch { return `${j.id}:PARSE-FAIL`; }
  });
  return `${summary} finalContent=${content} journals=${journals.map((j) => `${j.id}:${j.status}`).join(",")} (${journalRaws.join(",")})`;
});
await attempt("D4.3 external change between plan and apply (replan overwrites?)", async () => {
  const dir = path.join(base, "d4-external"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.txt"), "base\n");
  const ops = opsFromDescriptors(dir, [{ kind: "write", path: "doc.txt", content: "agent-version\n" }]);
  const plan = await planTransaction(dir, ops, { title: "probe" });
  fs.writeFileSync(path.join(dir, "doc.txt"), "EXTERNAL-EDIT\n"); // someone else edits after planning
  const r = await applyTransaction(dir, ops, { title: "probe" });
  return `planOk=${plan.ok} applyOk=${r.ok} final=${JSON.stringify(fs.readFileSync(path.join(dir, "doc.txt"), "utf8"))} (EXTERNAL-EDIT lost if agent-version wins silently)`;
});
await attempt("D4.4 rollback twice (idempotence)", async () => {
  const dir = path.join(base, "d4-rb2"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "f.txt"), "orig\n");
  const ops = opsFromDescriptors(dir, [{ kind: "write", path: "f.txt", content: "new\n" }]);
  const applied = await applyTransaction(dir, ops, { title: "rb2" });
  const id = applied.journal.id;
  const rb1 = rollbackTransaction(dir, id);
  const rb2 = rollbackTransaction(dir, id);
  return `applied=${applied.ok} rb1 ok=${rb1.ok} already=${rb1.already} rb2 ok=${rb2.ok} already=${rb2.already} content=${JSON.stringify(fs.readFileSync(path.join(dir, "f.txt"), "utf8"))}`;
});

// ---------------------------------------------- D5/D6 kill -9 recovery --
log("\n-- D5/D6: real SIGKILL mid-apply, then recovery --");
function writeChildScript(name, body) {
  const file = path.join(base, name);
  fs.writeFileSync(file, body);
  return file;
}
async function killAfter(childCmd, delayMs) {
  const [script, ...args] = childCmd.split(" ");
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += String(d); });
  child.stderr.on("data", (d) => { out += String(d); });
  const exited = new Promise((r) => child.once("exit", (c) => r(c)));
  await sleep(delayMs);
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  const code = await Promise.race([exited, sleep(5000).then(() => "timeout")]);
  return { code, out };
}
await attempt("D6 txn SIGKILL x3 trials -> recoverTransactions atomicity", async () => {
  const results = [];
  const txnUrl = pathToFileURL(path.join(ROOT, "cli", "src", "transactions.js")).href;
  const buildUrl = pathToFileURL(path.join(ROOT, "cli", "src", "place", "build.js")).href;
  const modelUrl = pathToFileURL(path.join(ROOT, "cli", "src", "place", "model.js")).href;
  const childScript = writeChildScript("d6-child.mjs", `
import fs from "node:fs"; import path from "node:path";
const { opsFromDescriptors, applyTransaction } = await import(${JSON.stringify(txnUrl)});
const { parsePlaceFile } = await import(${JSON.stringify(buildUrl)});
const { walkAll, isScript, scriptSource } = await import(${JSON.stringify(modelUrl)});
const dir = process.argv[2];
const model = parsePlaceFile(path.join(dir, "f01.rbxlx"));
let inst = null; walkAll(model.roots, (n, p) => { if (!inst && isScript(n)) inst = p; });
const orig = scriptSource(model.roots.flatMap ? findFirst(model, inst) : null);
function findFirst(m, p) { let f = null; walkAll(m.roots, (n, pp) => { if (pp === p && !f) f = n; }); return f; }
const src = scriptSource(findFirst(model, inst));
const descriptors = [];
for (let i = 1; i <= 24; i++) descriptors.push({ kind: "place_script", path: "f" + String(i).padStart(2, "0") + ".rbxlx", instance: inst, source: src + "\\n-- D6MARKER\\n" });
const ops = opsFromDescriptors(dir, descriptors);
const r = await applyTransaction(dir, ops, { title: "killprobe" });
console.log("APPLIED ok=" + r.ok + " id=" + (r.journal?.id || "?"));
`);
  for (const delay of [200, 500, 900]) {
    const dir = path.join(base, `d6-kill-${delay}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 24; i++) fs.copyFileSync(path.join(FIX, "game2.rbxlx"), path.join(dir, `f${String(i).padStart(2, "0")}.rbxlx`));
    const origHashes = new Map();
    for (let i = 1; i <= 24; i++) { const f = path.join(dir, `f${String(i).padStart(2, "0")}.rbxlx`); origHashes.set(f, sha(fs.readFileSync(f))); }
    const { code } = await killAfter(`${childScript} ${dir}`, delay);
    const journalsBefore = listTransactions(dir).map((j) => `${j.id}:${j.status}`).join(",");
    let reports = [];
    let recoverThrew = "";
    try { reports = recoverTransactions(dir); } catch (e) { recoverThrew = `THREW ${e.message}`; }
    let allOrig = true, allNew = true, counts = { orig: 0, marker: 0, other: 0 };
    for (let i = 1; i <= 24; i++) {
      const f = path.join(dir, `f${String(i).padStart(2, "0")}.rbxlx`);
      const text = fs.readFileSync(f);
      if (sha(text) === origHashes.get(f)) { counts.orig++; allNew = false; }
      else if (text.toString("utf8").includes("D6MARKER")) { counts.marker++; allOrig = false; }
      else { counts.other++; allOrig = false; allNew = false; }
    }
    results.push(`delay${delay}ms(exit=${code}) journalsBeforeRecover=[${journalsBefore}] recoverReports=${reports.length} ${recoverThrew} files: orig=${counts.orig} marker=${counts.marker} other=${counts.other} -> ${allOrig ? "ALL-ORIGINAL (atomic)" : allNew ? "ALL-NEW (committed)" : "MIXED!"}`);
  }
  return results.join("\n    ");
});
await attempt("D5 sync SIGKILL mid-push -> recoverSync rolls forward", async () => {
  const dir = path.join(base, "d5-sync-kill");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIX, "game2.rbxlx"), path.join(dir, "game2.rbxlx"));
  const receivedLog = path.join(dir, "received.txt");
  const syncUrl = pathToFileURL(path.join(ROOT, "cli", "src", "sync.js")).href;
  const childScript = writeChildScript("d5-child.mjs", `
import fs from "node:fs";
const { applySync } = await import(${JSON.stringify(syncUrl)});
const dir = process.argv[2]; const logFile = process.argv[3];
const adapter = {
  listScripts: async () => [],
  writeScript: async (p, s) => { await new Promise((r) => setTimeout(r, 400)); fs.appendFileSync(logFile, p + "\\n"); },
};
const r = await applySync(dir, { placePath: "game2.rbxlx", adapter, direction: "push" });
console.log("SYNCED ok=" + r.ok);
`);
  fs.writeFileSync(receivedLog, "");
  const { code } = await killAfter(`${childScript} ${dir} ${receivedLog}`, 700);
  const preState = loadSyncState(dir, "game2.rbxlx");
  const preReceived = fs.readFileSync(receivedLog, "utf8").trim().split("\n").filter(Boolean);
  const { recoverSync } = await imp("sync.js");
  const received2 = [];
  const adapter2 = {
    listScripts: async () => preReceived.map((p) => ({ path: p, source: "", className: "Script" })),
    writeScript: async (p) => { received2.push(p); },
  };
  // recoverSync re-snapshots Studio via listScripts; give it the pre-kill received set + file snapshot consistency by using sources from disk:
  const fileScripts = snapshotFile(path.join(dir, "game2.rbxlx"));
  adapter2.listScripts = async () => preReceived.map((p) => ({ path: p, source: fileScripts.get(p)?.source ?? "", className: fileScripts.get(p)?.className || "Script" }));
  let recInfo = "";
  try {
    const rec = await recoverSync(dir, { placePath: "game2.rbxlx", adapter: adapter2 });
    recInfo = `recover ok=${rec.ok} stage=${rec.stage} results=${JSON.stringify(rec.results || rec.problems || "").slice(0, 120)}`;
  } catch (e) { recInfo = `recover THREW ${e.constructor.name}: ${e.message}`; }
  const postState = loadSyncState(dir, "game2.rbxlx");
  return `killed(exit=${code}) preState=${preState?.status} pendingDone=${preState?.pending?.done?.length ?? "?"} receivedBeforeKill=${preReceived.length} fileScripts=${fileScripts.size} | ${recInfo} | postState=${postState?.status} pending=${JSON.stringify(postState?.pending)} recoveredWrites=${received2.length}`;
});

// ------------------------------------------------------------ D7 races --
log("\n-- D7: lost-update races (cross-process) --");
await attempt("D7.1 vault cross-process race: 2 children x 12 keys", async () => {
  const dir = path.join(base, "d7-vault");
  const childScript = writeChildScript("d7-vault-child.mjs", `
const { setCredential } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "cli", "src", "credentials.js")).href)});
const prefix = process.argv[2];
for (let i = 0; i < 12; i++) { setCredential("generic", prefix + "key" + i, "val-" + prefix + i); await new Promise((r) => setTimeout(r, 2)); }
console.log("done");
`);
  const run = (prefix) => new Promise((resolve) => {
    const c = spawn(process.execPath, [childScript, prefix], { env: { ...process.env, ROFORGE_CONFIG_DIR: dir }, stdio: "ignore" });
    c.once("exit", resolve);
  });
  await Promise.all([run("p0-"), run("p1-")]);
  const prev = process.env.ROFORGE_CONFIG_DIR;
  process.env.ROFORGE_CONFIG_DIR = dir;
  try {
    const { listCredentials } = await imp("credentials.js");
    const entries = listCredentials().entries || [];
    return `persistedKeys=${entries.length} of 24 expected (${entries.length === 24 ? "no loss" : "LOST UPDATES: read-modify-write race"})`;
  } finally {
    if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR; else process.env.ROFORGE_CONFIG_DIR = prev;
  }
});
await attempt("D7.2 tasks cross-process race: 2 children x 10 createTask", async () => {
  const dir = path.join(base, "d7-tasks"); fs.mkdirSync(dir, { recursive: true });
  const childScript = writeChildScript("d7-tasks-child.mjs", `
const { createTask } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "cli", "src", "tasks.js")).href)});
const dir = process.argv[2]; const prefix = process.argv[3];
for (let i = 0; i < 10; i++) { createTask(dir, { title: prefix + "-" + i }); await new Promise((r) => setTimeout(r, 2)); }
console.log("done");
`);
  const run = (prefix) => new Promise((resolve) => {
    const c = spawn(process.execPath, [childScript, dir, prefix], { stdio: "ignore" });
    c.once("exit", resolve);
  });
  await Promise.all([run("alpha"), run("beta")]);
  const loaded = loadTasks(dir);
  const titles = loaded.map((t) => t.title);
  return `persistedTasks=${loaded.length} of 20 expected alpha=${titles.filter((x) => x.startsWith("alpha")).length} beta=${titles.filter((x) => x.startsWith("beta")).length} (${loaded.length === 20 ? "no loss" : "LOST UPDATES"})`;
});
await attempt("D7.3 server users race: 16 parallel registrations, wrong-password oracle", async () => {
  const dataDir = path.join(base, "d7-server-data");
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [path.join(ROOT, "server", "src", "index.js")], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", ROFORGE_DATA_DIR: dataDir, ROFORGE_SECRET: "probe-d7" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const B = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("no listen line: " + buf)), 15000);
      child.stdout.on("data", (d) => {
        buf += String(d);
        const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
        if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
      });
      child.once("error", reject);
    });
    const login = (u, p) => fetch(`${B}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    // Sequential control: 4 registrations, then wrong-password must be 401.
    for (let i = 0; i < 4; i++) await login(`sequser${i}`, `password-seq-${i}`);
    const seqResults = [];
    for (let i = 0; i < 4; i++) seqResults.push((await login(`sequser${i}`, `wrong-password-${i}`)).status);
    // Parallel blast: 16 distinct first-time registrations at once.
    await Promise.all(Array.from({ length: 16 }, (_, i) => login(`paruser${i}`, `password-par-${i}`)));
    const lost = [];
    for (let i = 0; i < 16; i++) {
      const r = await login(`paruser${i}`, `wrong-password-${i}`);
      if (r.status === 200) lost.push(`paruser${i}`);
    }
    const usersOnDisk = Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, "users.json"), "utf8"))).length;
    return `sequential wrongPassStatuses=${seqResults.join(",")} (401=persisted) | parallel: ${lost.length}/16 accounts LOST (wrong-password login returned 200 => account had vanished and was silently re-created) lost=[${lost.join(",")}] usersOnDiskNow=${usersOnDisk}`;
  } finally {
    try { child.kill("SIGTERM"); } catch { /* gone */ }
  }
});

// ------------------------------------------------------ D8 ProfileStore --
log("\n-- D8: ProfileStore glue outage scenarios (Luau CLI, fake DS only) --");
await attempt("D8.1 spec + D1-D4 outage checks (autosave fail, leave fail, steal fail, Mock isolation)", async () => {
  const luau = fs.existsSync(path.join(process.env.HOME || "", ".local", "bin", "luau")) ? path.join(process.env.HOME, ".local", "bin", "luau") : "luau";
  const TEMPLATE = path.join(ROOT, "cli", "templates", "profilestore");
  const ps = fs.readFileSync(path.join(TEMPLATE, "ProfileStore.luau"), "utf8");
  const glue = fs.readFileSync(path.join(TEMPLATE, "ProfileService.luau"), "utf8");
  const spec = fs.readFileSync(path.join(TEMPLATE, "ProfileService.spec.luau"), "utf8");
  const longString = (src) => {
    let lvl = 0;
    while (src.includes("]" + "=".repeat(lvl) + "]")) lvl++;
    return "[" + "=".repeat(lvl) + "[" + src + "]" + "=".repeat(lvl) + "]";
  };
  const dChecks = `
\t-- D1: autosave outage mid-session (live fake-DS path)
\tlocal svcD1 = makeService("SpecLiveD1", { studio = false })
\tlocal pD1 = fakePlayer(4242, "Dana")
\tsvcD1:HandlePlayerAdded(pD1)
\ttask.wait(2)
\tcheck(svcD1:IsLoaded(pD1), "D1 profile loads on live fake-DS path")
\tsvcD1:Update(pD1, function(data) data.CoinsCents = 5000 end)
\ttask.wait(305)
\tcheck(svcD1:ViewProfile(4242).CoinsCents == 5000, "D1 healthy autosave persisted 5000")
\tFAIL_STORES["SpecLiveD1"] = true
\tsvcD1:Update(pD1, function(data) data.CoinsCents = 6000 end)
\ttask.wait(400)
\tcheck(svcD1:IsLoaded(pD1) and svcD1:GetData(pD1).CoinsCents == 6000, "D1 profile remains loaded with in-memory 6000 during save outage")
\tFAIL_STORES["SpecLiveD1"] = nil
\ttask.wait(400)
\tcheck(svcD1:ViewProfile(4242).CoinsCents == 6000, "D1 healed autosave persisted 6000 without rejoin")
\tsvcD1:HandlePlayerRemoving(pD1)
\t-- D2: leave during outage — last mutation must not silently vanish
\tlocal svcD2 = makeService("SpecLiveD2", { studio = false })
\tlocal pD2 = fakePlayer(4343, "Eli")
\tsvcD2:HandlePlayerAdded(pD2)
\ttask.wait(2)
\tsvcD2:Update(pD2, function(data) data.CoinsCents = 5000 end)
\ttask.wait(305)
\tFAIL_STORES["SpecLiveD2"] = true
\tsvcD2:Update(pD2, function(data) data.CoinsCents = 7000 end)
\tsvcD2:HandlePlayerRemoving(pD2)
\ttask.wait(10)
\tFAIL_STORES["SpecLiveD2"] = nil
\ttask.wait(400)
\tlocal pD2b = fakePlayer(4343, "Eli")
\tsvcD2:HandlePlayerAdded(pD2b)
\ttask.wait(2)
\tcheck(svcD2:GetData(pD2b) ~= nil and svcD2:GetData(pD2b).CoinsCents == 7000, "D2 leave-during-outage mutation (7000) eventually persisted, not stale 5000")
\tsvcD2:HandlePlayerRemoving(pD2b)
\t-- D3: steal during outage — latest value must not regress to stale
\tlocal svcD3 = makeService("SpecLiveD3", { studio = false })
\tlocal pD3 = fakePlayer(4444, "Fay")
\tsvcD3:HandlePlayerAdded(pD3)
\ttask.wait(2)
\tsvcD3:Update(pD3, function(data) data.CoinsCents = 5000 end)
\ttask.wait(305)
\tsvcD3:Update(pD3, function(data) data.CoinsCents = 9000 end)
\tFAIL_STORES["SpecLiveD3"] = true
\tlocal rawD3 = ProfileStoreB.New("SpecLiveD3", TEMPLATE)
\tlocal profD3 = rawD3:StartSessionAsync("Player_4444")
\ttask.wait(10)
\tFAIL_STORES["SpecLiveD3"] = nil
\ttask.wait(400)
\tcheck(profD3 ~= nil and profD3:IsActive(), "D3 second server acquired profile despite outage during steal")
\tcheck(profD3 ~= nil and profD3.Data.CoinsCents == 9000, "D3 stolen session sees latest value 9000, not stale 5000")
\tcheck(#pD3.Kicks >= 1, "D3 displaced player kicked during outage steal")
\tif profD3 then profD3:EndSession() end
\t-- D4: Mock sessions never touch the (fake) live DataStore
\tlocal mockKeys = 0
\tlocal mockPref = "SpecMock\\0"
\tfor k in pairs(fakeData) do if string.sub(k, 1, #mockPref) == mockPref then mockKeys += 1 end end
\tcheck(mockKeys == 0, "D4 Mock sessions never wrote to fake live DataStore (SpecMock keys=" .. mockKeys .. ")")
`;
  const anchor = '\tprint(string.format("SPEC RESULT:';
  assert.ok(spec.includes(anchor), "spec anchor missing");
  const augmented = spec.replace(anchor, dChecks + anchor);
  const runner = `__SHIPDOCK_PROFILESTORE_SRC = ${longString(ps)}\n__SHIPDOCK_PROFILEGLUE_SRC = ${longString(glue)}\n${augmented}`;
  const runnerPath = path.join(base, "runner-d8.luau");
  fs.writeFileSync(runnerPath, runner);
  const r = spawnSync(luau, [runnerPath], { encoding: "utf8", timeout: 180000 });
  const lines = String(r.stdout || "").split("\n").filter((l) => /D[1-4] |FAIL|SPEC RESULT/.test(l));
  return `exit=${r.status} | ${lines.join(" | ").slice(0, 900)}${r.stderr ? ` stderr=${String(r.stderr).slice(0, 200)}` : ""}`;
});

// --------------------------------------------------------------- D9 rbxlx -
log("\n-- D9: rbxlx (XML) source integrity --");
await attempt("D9.1 script-source equivalence rbxlx vs rbxl fixtures", async () => {
  const pairs = [];
  for (const [xml, bin] of [["game.rbxlx", "game.rbxl"], ["game2.rbxlx", "game2.rbxl"]]) {
    const a = scriptMapOf(parsePlaceFile(path.join(FIX, xml)));
    const b = scriptMapOf(parsePlaceFile(path.join(FIX, bin)));
    pairs.push(`${xml}/${bin}: equal=${JSON.stringify(a) === JSON.stringify(b)} scripts=${Object.keys(a).length}`);
  }
  return pairs.join(" · ");
});
await attempt("D9.2 binary->rbxlx build: warnings surfaced, instances preserved (rich.rbxl)", async () => {
  const model = parsePlaceFile(path.join(FIX, "rich.rbxl"));
  const before = countInstances(model);
  const out = path.join(base, "rich-out.rbxlx");
  const built = await buildPlaceFile(model, out);
  let after = -1;
  try { after = countInstances(parsePlaceFile(out)); } catch { /* count stays -1 */ }
  return `ok=${built.ok} via=${built.report.via} instances ${before}->${after} warnings=${built.report.warnings.length} ${built.report.warnings.slice(0, 2).join(" | ").slice(0, 160)}`;
});
await attempt("D9.3 extract -> delete a script file -> pack: silent drop or error?", async () => {
  const work = path.join(base, "extract-torn");
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  extractPlace(model, work);
  const allFiles = [];
  const walk = (d, pre) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const rel = pre ? `${pre}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), rel); else allFiles.push(rel); } };
  walk(work, "");
  const luaFiles = allFiles.filter((f) => f.endsWith(".lua") || f.endsWith(".luau"));
  const victim = luaFiles.find((f) => f.includes("GameMain")) || luaFiles[0];
  fs.unlinkSync(path.join(work, victim));
  const model2 = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  let packInfo = "";
  try {
    packWorkdir(model2, work, {});
    const scripts = scriptMapOf(model2);
    packInfo = `pack returned; scriptsAfter=${Object.keys(scripts).length} victimPresent=${Object.keys(scripts).some((k) => k.includes("GameMain"))}`;
  } catch (e) { packInfo = `pack THREW ${e.constructor.name}: ${String(e.message).slice(0, 120)}`; }
  return `extractedFiles=${allFiles.length} luaFiles=${luaFiles.length} removed=${victim} | ${packInfo}`;
});
await attempt("D9.4 extract -> truncate a script file -> pack: empty source silently packed?", async () => {
  const work = path.join(base, "extract-empty");
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  extractPlace(model, work);
  const files = [];
  const walk = (d, pre) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const rel = pre ? `${pre}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), rel); else files.push(rel); } };
  walk(work, "");
  const victim = files.find((f) => f.includes("GameMain") && (f.endsWith(".lua") || f.endsWith(".luau")));
  if (!victim) return `no GameMain lua file among ${files.join(",")}`;
  fs.writeFileSync(path.join(work, victim), "");
  const model2 = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  try {
    packWorkdir(model2, work, {});
    const src = scriptSource(findByPath(model2.roots, "ServerScriptService.GameMain"));
    return `packed GameMain sourceBytes=${src.length} (0 = silently emptied)`;
  } catch (e) { return `pack THREW ${e.constructor.name}: ${String(e.message).slice(0, 120)}`; }
});
await attempt("D9.5 place_write_script lost-update: external edit between read and write", async () => {
  const target = path.join(proj, "stale.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), target);
  const nodePath = "ServerScriptService.GameMain";
  const asRead = scriptSource(findByPath(parsePlaceFile(target).roots, nodePath));
  // External editor changes the file on disk after our read:
  const extModel = parsePlaceFile(target);
  const extNode = findByPath(extModel.roots, nodePath);
  setProp(extNode, "Source", { name: "Source", tag: "ProtectedString", value: asRead + "\n-- EXTERNAL-EDIT\n", dirty: true });
  const extBuilt = await buildPlaceFile(extModel, target);
  // Agent now writes based on its stale read (no hash check in place_write_script):
  await placeT.get("place_write_script").execute({ path: "stale.rbxlx", instance: nodePath, source: asRead + "\n-- AGENT-EDIT\n" });
  const final = scriptSource(findByPath(parsePlaceFile(target).roots, nodePath));
  return `externalBuildOk=${extBuilt.ok} finalHasExternal=${final.includes("EXTERNAL-EDIT")} finalHasAgent=${final.includes("AGENT-EDIT")} (external lost silently if false/true)`;
});

log("\nDONE");
