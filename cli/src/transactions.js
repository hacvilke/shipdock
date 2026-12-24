// ShipDock multi-file transactions (Phase 3, Milestone C) — plan → preview
// → conflict-check → backup → apply → verify → commit, with automatic
// rollback on any failure and a write-ahead journal for crash recovery.
//
// Why: single-file writes (place_write_script, project_write) are immediate
// and unrecoverable. Parallel edits across several files (a script in the
// place + a module on disk + a config) need all-or-nothing semantics:
//   • PREVIEW first: place ops are built to a temp file and diffed against
//     the current file; nothing is written during planning.
//   • CONFLICTS abort before any write: every target's sha256 is recorded
//     at plan time and re-checked at apply time (and again per file right
//     before writing it — a file changed on disk mid-transaction aborts the
//     transaction and is left exactly as the outsider left it).
//   • BACKUPS: every overwritten file is copied to
//     .shipdock/backups/<txnId>/ before the first write.
//   • VERIFY: written place files are re-parsed and re-validated; new
//     warnings vs the plan-time baseline fail the transaction (same policy
//     as tasks.js verification).
//   • ROLLBACK: any failure restores every file this transaction touched
//     from its backup (created files are deleted). Committed transactions
//     can be rolled back later by id (refusing files modified since commit
//     unless forced).
//   • RECOVERY: the journal (.shipdock/transactions/x<N>.json) is written
//     BEFORE backups/writes and updated as it goes. A process killed
//     mid-apply leaves status "applying"; recoverTransactions() restores
//     from backups. A crash before any write is detected by hash and
//     treated as untouched.
//
// Ops (programmatic engine form):
//   { kind: "write", path, content: string|Buffer }
//   { kind: "place", path, mutate: async (model) => void }
// Both accept description? and dependsOn?: [other op paths] (applied after
// those). mutate may run more than once (preview + apply), each time on a
// freshly parsed model — keep it a pure function of the model + disk state
// it deliberately reads (e.g. packWorkdir reading an extract workdir).
//
// Serialisable descriptors (agent tools / JSON) are translated by
// opsFromDescriptors(): kinds "write", "place_script", "pack".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeJoin, isWithinRoot } from "./paths.js";
import { createHash, randomUUID } from "node:crypto";
import { parsePlaceFile, parsePlaceBuffer, buildPlaceFile, validateModel } from "./place/build.js";
import { buildPlaceIndex, diffIndexes } from "./place/index.js";
import { findByPath, isScript, setProp } from "./place/model.js";
import { packWorkdir } from "./place/extract.js";

const PLACE_EXT = /\.(rbxl|rbxlx|rbxm|rbxmx)$/i;

// ---------------------------------------------------------------- helpers --

export function txnDir(cwd) {
  return path.join(path.resolve(cwd), ".shipdock", "transactions");
}
export function backupDir(cwd, id) {
  return path.join(path.resolve(cwd), ".shipdock", "backups", id);
}
// D-03: a journal's backup path must resolve INSIDE that transaction's own
// backup directory. Anything else (crafted/corrupt journal) is refused —
// previously "../outside.txt" silently copied arbitrary readable files
// into the project during rollback/recovery.
function journalBackupAbs(root, journalId, backupRel) {
  if (typeof backupRel !== "string" || !backupRel) return null;
  const abs = path.resolve(root, backupRel);
  return isWithinRoot(backupDir(root, journalId), abs) ? abs : null;
}
function journalPath(cwd, id) {
  return path.join(txnDir(cwd), `${id}.json`);
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function hashFile(abs) {
  if (!fs.existsSync(abs)) return null;
  if (!fs.statSync(abs).isFile()) return null;
  return sha256(fs.readFileSync(abs));
}
function isPlacePath(p) {
  return PLACE_EXT.test(p);
}
function warningKey(w) {
  return `${w.level} ${w.path}: ${w.message}`;
}

// Atomic-ish file write: temp sibling + rename, so a crash never leaves a
// half-written target under its real name.
function writeFileAtomic(abs, buf) {
  const tmp = `${abs}.shipdock-tmp-${randomUUID().slice(0, 8)}`;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
}

function writeJournal(cwd, journal) {
  const file = journalPath(cwd, journal.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(journal, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function loadTransaction(cwd, id) {
  const file = journalPath(cwd, id);
  if (!/^[a-z0-9-]+$/i.test(String(id)) || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function listTransactions(cwd) {
  const dir = txnDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^x\d+\.json$/.test(name)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      out.push({
        id: j.id,
        title: j.title || "",
        status: j.status,
        taskId: j.taskId || null,
        createdAt: j.createdAt,
        files: (j.files || []).length,
        interrupted: j.status === "applying",
      });
    } catch {
      out.push({ id: name.replace(/\.json$/, ""), title: "(unreadable journal)", status: "unknown", files: 0, interrupted: false });
    }
  }
  out.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a.id.localeCompare(b.id));
  return out;
}

function nextTxnId(cwd) {
  let max = 0;
  for (const t of listTransactions(cwd)) {
    const m = /^x(\d+)$/.exec(t.id || "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `x${max + 1}`;
}

// ------------------------------------------------------- descriptor input --

// Translate serialisable op descriptors (agent tools) into engine ops.
// Throws Error with a precise message on malformed descriptors — callers
// surface it verbatim; nothing is half-translated.
export function opsFromDescriptors(cwd, descriptors) {
  const root = path.resolve(cwd);
  if (!Array.isArray(descriptors) || !descriptors.length) {
    throw new Error("ops must be a non-empty array");
  }
  return descriptors.map((d, i) => {
    const bad = (msg) => new Error(`op[${i}] (${d?.kind || "?"} ${d?.path || "?"}): ${msg}`);
    if (!d || typeof d !== "object") throw bad("descriptor is not an object");
    if (!d.path || typeof d.path !== "string") throw bad("missing path");
    const base = { path: d.path, description: d.description ? String(d.description) : "", dependsOn: Array.isArray(d.dependsOn) ? d.dependsOn.map(String) : [] };
    // D-01: capture the on-disk hash NOW (descriptor time). planTransaction
    // honors a caller-supplied expectedHashBefore instead of re-baselining
    // to whatever is on disk at apply time — external edits made between
    // planning and applying then abort as conflicts instead of being
    // silently overwritten.
    base.expectedHashBefore = hashFile(safeJoin(root, d.path));
    if (d.kind === "write") {
      if (typeof d.content !== "string") throw bad("write op requires string content");
      return { ...base, kind: "write", content: d.content };
    }
    if (d.kind === "place_script") {
      if (!d.instance || typeof d.source !== "string") throw bad("place_script op requires instance + source");
      const instance = String(d.instance);
      const source = String(d.source);
      return {
        ...base,
        kind: "place",
        description: base.description || `set Source of ${instance}`,
        mutate: async (model) => {
          const node = findByPath(model.roots, instance);
          if (!node) throw new Error(`no instance at ${instance} in ${d.path}`);
          if (!isScript(node)) throw new Error(`${instance} is a ${node.className}, not a script`);
          if (model.format === "binary") {
            if (node.referent === null || node.referent === undefined) throw new Error(`binary instance ${instance} has no referent`);
            model._stringEdits = model._stringEdits || new Map();
            if (!model._stringEdits.has(node.referent)) model._stringEdits.set(node.referent, new Map());
            model._stringEdits.get(node.referent).set("Source", source);
          }
          setProp(node, "Source", {
            name: "Source",
            tag: model.format === "xml" ? "ProtectedString" : "String",
            value: source,
            raw: undefined,
            dirty: true,
          });
        },
      };
    }
    if (d.kind === "pack") {
      if (!d.workdir || typeof d.workdir !== "string") throw bad("pack op requires workdir");
      const absWorkdir = safeJoin(root, d.workdir);
      if (!fs.existsSync(absWorkdir)) throw bad(`workdir not found: ${d.workdir} (extract first)`);
      const prune = Boolean(d.prune);
      return {
        ...base,
        kind: "place",
        description: base.description || `pack ${d.workdir} into ${d.path}`,
        mutate: async (model) => {
          packWorkdir(model, absWorkdir, { prune });
        },
      };
    }
    throw bad(`unknown kind "${d.kind}" (expected write | place_script | pack)`);
  });
}

// ---------------------------------------------------------------- planning --

function topoOrder(files, problems) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const state = new Map(); // path -> 1 visiting | 2 done
  const order = [];
  const visit = (f, trail) => {
    const s = state.get(f.path);
    if (s === 2) return;
    if (s === 1) {
      problems.push(`dependency cycle: ${[...trail, f.path].join(" -> ")}`);
      return;
    }
    state.set(f.path, 1);
    for (const dep of f.dependsOn || []) {
      const target = byPath.get(dep);
      if (!target) {
        problems.push(`${f.path}: dependsOn "${dep}" is not another op in this transaction`);
        continue;
      }
      visit(target, [...trail, f.path]);
    }
    state.set(f.path, 2);
    order.push(f);
  };
  for (const f of files) visit(f, []);
  return order;
}

function baselineFor(absPath, relPath, exists, problems) {
  if (!exists) return { instances: 0, errors: [], warnings: [], index: null };
  if (!isPlacePath(relPath)) return null;
  try {
    const model = parsePlaceFile(absPath);
    const index = buildPlaceIndex(model);
    return {
      instances: index.counts.instances,
      errors: validateModel(model).errors,
      warnings: index.warnings.map(warningKey),
      index,
    };
  } catch (e) {
    problems.push(`${relPath}: cannot baseline (parse failed): ${e.message}`);
    return null;
  }
}

// Verify a built place buffer/file against a baseline. Returns problems[].
function verifyPlaceBytesOrFile(target, baseline, problems, label) {
  let model;
  try {
    model = typeof target === "string" ? parsePlaceFile(target) : parsePlaceBuffer(target);
  } catch (e) {
    problems.push(`${label}: written file does not re-parse: ${e.message}`);
    return null;
  }
  const { errors } = validateModel(model);
  for (const e of errors) problems.push(`${label}: validation: ${e}`);
  if (baseline) {
    const index = buildPlaceIndex(model);
    const base = new Set(baseline.warnings || []);
    for (const w of index.warnings.map(warningKey)) {
      if (!base.has(w)) problems.push(`${label}: new warning vs baseline: ${w}`);
    }
    if (baseline.instances > 0 && index.counts.instances === 0) {
      problems.push(`${label}: place now parses to zero instances (baseline had ${baseline.instances})`);
    }
    return index;
  }
  return null;
}

// Produce the new bytes for one op (preview or apply). For place ops this
// parses a FRESH model, mutates, and builds to `stagingPath`.
async function produceBytes(file, cwd, stagingPath) {
  if (file.kind === "write") {
    return Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? ""), "utf8");
  }
  const model = parsePlaceFile(file.absPath);
  await file.mutate(model);
  const built = await buildPlaceFile(model, stagingPath);
  if (!built.ok) {
    throw new Error(`build failed: ${built.report.errors.join("; ")}`);
  }
  return fs.readFileSync(stagingPath);
}

// Plan a transaction: validate ops, order them, hash + baseline targets,
// and build full previews (place ops are really built to temp files and
// diffed/verified). Never writes to the project. Returns
// { ok, problems, plan } where plan.files[i] (applied order) carries
// preview summary lines and (for place ops) preview bytes are NOT retained
// (apply re-produces them after conflict checks).
export async function planTransaction(cwd, ops, { title = "Untitled transaction", taskId = null } = {}) {
  const root = path.resolve(cwd);
  const problems = [];
  if (!Array.isArray(ops) || !ops.length) {
    return { ok: false, problems: ["no operations"], plan: null };
  }

  const files = [];
  const seenPaths = new Set();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    let absPath;
    try {
      if (!op || typeof op !== "object") throw new Error(`op[${i}] is not an object`);
      if (!op.path || typeof op.path !== "string") throw new Error(`op[${i}] has no path`);
      absPath = safeJoin(root, op.path);
      if (op.kind !== "write" && op.kind !== "place") throw new Error(`op[${i}] (${op.path}) has unknown kind "${op.kind}"`);
      if (op.kind === "write" && op.content === undefined) throw new Error(`op[${i}] (${op.path}) is a write op without content`);
      if (op.kind === "place" && typeof op.mutate !== "function") throw new Error(`op[${i}] (${op.path}) is a place op without a mutate function`);
    } catch (e) {
      problems.push(e.message);
      continue;
    }
    const rel = path.relative(root, absPath).split(path.sep).join("/");
    if (seenPaths.has(rel)) {
      problems.push(`${rel}: duplicate op in one transaction (merge the edits into a single op)`);
      continue;
    }
    seenPaths.add(rel);
    const exists = fs.existsSync(absPath) && fs.statSync(absPath).isFile();
    if (fs.existsSync(absPath) && !fs.statSync(absPath).isFile()) {
      problems.push(`${rel}: target is a directory`);
      continue;
    }
    if (op.kind === "place" && !exists) {
      problems.push(`${rel}: place op target does not exist`);
      continue;
    }
    files.push({
      path: rel,
      absPath,
      kind: op.kind,
      description: op.description ? String(op.description) : "",
      dependsOn: Array.isArray(op.dependsOn) ? op.dependsOn.map(String) : [],
      content: op.content,
      mutate: op.mutate,
      exists,
      hashBefore: op.expectedHashBefore !== undefined ? op.expectedHashBefore : hashFile(absPath),
      baseline: null,
      preview: [],
    });
  }
  if (problems.length) return { ok: false, problems, plan: null };

  const ordered = topoOrder(files, problems);
  if (problems.length) return { ok: false, problems, plan: null };

  // Baselines + previews (in applied order).
  const previewDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-txn-preview-"));
  try {
    for (let i = 0; i < ordered.length; i++) {
      const f = ordered[i];
      f.baseline = baselineFor(f.absPath, f.path, f.exists, problems);
      if (f.baseline === null && problems.length) continue;
      if (f.kind === "write" && !isPlacePath(f.path)) {
        const before = f.exists ? fs.readFileSync(f.absPath) : Buffer.alloc(0);
        const after = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ""), "utf8");
        const lines = (b) => String(b).split("\n").length;
        f.preview = [
          f.exists
            ? `${f.path}: overwrite, ${before.length} → ${after.length} bytes (~${lines(after)} lines)`
            : `${f.path}: create, ${after.length} bytes (~${lines(after)} lines)`,
        ];
        if (isPlacePath(f.path)) {
          // unreachable (place ext handled below) — kept for clarity
        }
        continue;
      }
      // place op, or write op onto a place file: build + verify preview
      const staging = path.join(previewDir, `${i}-${path.basename(f.absPath)}`);
      let bytes;
      try {
        bytes = await produceBytes(f, root, staging);
      } catch (e) {
        problems.push(`${f.path}: preview failed: ${e.message}`);
        continue;
      }
      const idx = verifyPlaceBytesOrFile(bytes, f.baseline, problems, f.path);
      if (idx && f.baseline?.index) {
        const d = diffIndexes(f.baseline.index, idx);
        const bits = [`instances ${d.instancesBefore} → ${d.instancesAfter}`];
        if (d.changedScripts.length) bits.push(`~${d.changedScripts.length} script(s) changed (${d.changedScripts.join(", ")})`);
        if (d.addedScripts.length) bits.push(`+${d.addedScripts.length} script(s) (${d.addedScripts.join(", ")})`);
        if (d.removedScripts.length) bits.push(`-${d.removedScripts.length} script(s) (${d.removedScripts.join(", ")})`);
        if (d.warningsAfter !== d.warningsBefore) bits.push(`warnings ${d.warningsBefore} → ${d.warningsAfter}`);
        f.preview = [`${f.path}: ${bits.join("; ")}`];
      } else if (idx) {
        f.preview = [`${f.path}: new place file, ${idx.counts.instances} instances`];
      } else {
        f.preview = [`${f.path}: preview built (${bytes.length} bytes)`];
      }
    }
  } finally {
    fs.rmSync(previewDir, { recursive: true, force: true });
  }
  if (problems.length) return { ok: false, problems, plan: null };

  const plan = {
    title: String(title || "Untitled transaction"),
    taskId: taskId ? String(taskId) : null,
    files: ordered.map((f) => ({
      path: f.path,
      kind: f.kind,
      description: f.description,
      dependsOn: f.dependsOn,
      exists: f.exists,
      hashBefore: f.hashBefore,
      preview: f.preview,
    })),
    _ops: ordered, // internal: engine ops with mutate/content + baselines
  };
  return { ok: true, problems: [], plan };
}

export function renderPlan(plan) {
  const lines = [`Transaction plan — ${plan.title}${plan.taskId ? ` (task ${plan.taskId})` : ""}`];
  for (const f of plan.files) {
    lines.push(`  ${f.preview[0] || f.path}`);
    if (f.description) lines.push(`    ${f.description}`);
  }
  lines.push("Preview only — nothing has been written. Apply re-checks every file hash before writing.");
  return lines.join("\n");
}

// ---------------------------------------------------------------- applying --

function journalFilesFromPlan(plan) {
  return plan.files.map((f) => ({
    path: f.path,
    kind: f.kind,
    description: f.description,
    existsBefore: f.exists,
    hashBefore: f.hashBefore,
    hashAfter: null,
    backup: null,
    applied: false,
  }));
}

// Restore files this transaction already wrote (reverse order). Files never
// written by us are NOT touched (an outsider's mid-transaction change to a
// not-yet-written file is preserved and reported as the conflict).
function rollbackApplied(cwd, journal, problems) {
  const done = [];
  for (let i = journal.files.length - 1; i >= 0; i--) {
    const f = journal.files[i];
    if (!f.applied) continue;
    const abs = safeJoin(cwd, f.path);
    try {
      if (!f.existsBefore) {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } else {
        const bak = path.resolve(cwd, f.backup);
        if (!fs.existsSync(bak)) throw new Error("backup missing");
        writeFileAtomic(abs, fs.readFileSync(bak));
      }
      f.applied = false;
      done.push(f.path);
    } catch (e) {
      problems.push(`${f.path}: rollback failed: ${e.message}`);
    }
  }
  return done;
}

// Apply a transaction atomically-ish: plan (with previews) → journal →
// conflict re-check → backups → per-file write+verify (with per-file hash
// re-check immediately before writing) → commit. Any failure after writes
// began rolls back every touched file. Returns
// { ok, txnId, stage, problems, results?, journal? }.
export async function applyTransaction(cwd, ops, { title = "Untitled transaction", taskId = null } = {}) {
  const root = path.resolve(cwd);
  const planned = await planTransaction(root, ops, { title, taskId });
  if (!planned.ok) {
    return { ok: false, stage: "plan", problems: planned.problems, txnId: null };
  }
  const plan = planned.plan;
  const id = nextTxnId(root);
  const journal = {
    id,
    title: plan.title,
    taskId: plan.taskId,
    status: "applying",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    files: journalFilesFromPlan(plan),
    problems: [],
  };
  const save = () => {
    journal.updatedAt = new Date().toISOString();
    writeJournal(root, journal);
  };
  save();

  const fail = (stage, problems) => {
    journal.problems = [...(journal.problems || []), ...problems];
    return { ok: false, stage, problems, txnId: id, journal };
  };

  // Up-front conflict re-check (files changed between plan and now).
  const conflicts = [];
  for (const f of plan._ops) {
    const now = hashFile(f.absPath);
    if (now !== f.hashBefore) conflicts.push(`${f.path}: changed on disk since planning`);
  }
  if (conflicts.length) {
    journal.status = "aborted";
    save();
    return fail("conflict", conflicts);
  }

  // Backups for every file that exists.
  const bDir = backupDir(root, id);
  fs.mkdirSync(bDir, { recursive: true });
  const stagingDir = path.join(bDir, ".staging");
  fs.mkdirSync(stagingDir, { recursive: true });
  for (let i = 0; i < journal.files.length; i++) {
    const jf = journal.files[i];
    if (!jf.existsBefore) continue;
    const bakName = `${String(i).padStart(4, "0")}-${path.basename(jf.path)}`;
    fs.copyFileSync(safeJoin(root, jf.path), path.join(bDir, bakName));
    jf.backup = path.relative(root, path.join(bDir, bakName)).split(path.sep).join("/");
  }
  save();

  const results = [];
  try {
    for (let i = 0; i < plan._ops.length; i++) {
      const f = plan._ops[i];
      const jf = journal.files[i];
      // Per-file conflict re-check immediately before writing this file.
      const nowHash = hashFile(f.absPath);
      if (nowHash !== f.hashBefore) {
        throw Object.assign(
          new Error(`${f.path}: changed on disk during the transaction (conflict) — aborting; files written so far were rolled back, this file was left as-is`),
          { conflict: true }
        );
      }
      const staging = path.join(stagingDir, `${i}-${path.basename(f.absPath)}`);
      const bytes = await produceBytes(f, root, staging);
      writeFileAtomic(f.absPath, bytes);
      jf.applied = true;
      jf.hashAfter = sha256(bytes);
      save();
      if (isPlacePath(f.path)) {
        const vProblems = [];
        verifyPlaceBytesOrFile(f.absPath, f.baseline, vProblems, f.path);
        if (vProblems.length) throw new Error(vProblems.join("; "));
      }
      results.push({ path: f.path, bytes: bytes.length, verified: isPlacePath(f.path) });
    }
  } catch (e) {
    const problems = [e.message];
    const restored = rollbackApplied(root, journal, problems);
    journal.status = "rolled-back";
    journal.problems = problems;
    save();
    if (restored.length) problems.push(`rolled back: ${restored.join(", ")}`);
    return { ok: false, stage: e.conflict ? "conflict" : "apply", problems, txnId: id, journal, restored };
  } finally {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  journal.status = "committed";
  journal.committedAt = new Date().toISOString();
  save();
  return { ok: true, txnId: id, results, journal };
}

export function renderApplyResult(r) {
  if (r.ok) {
    const lines = [`Transaction ${r.txnId} committed: ${r.results.length} file(s) written and verified.`];
    for (const f of r.results) lines.push(`  ${f.path} (${f.bytes} bytes${f.verified ? ", re-parsed + validated" : ""})`);
    lines.push(`Backups: .shipdock/backups/${r.txnId}/ — undo anytime with txn_rollback {id: "${r.txnId}"}.`);
    return lines.join("\n");
  }
  const head = r.txnId
    ? `Transaction ${r.txnId} FAILED at ${r.stage} and was ${r.stage === "conflict" && !r.restored?.length ? "aborted without writes" : "rolled back"}.`
    : `Transaction FAILED at ${r.stage} — nothing was written.`;
  const lines = [head, ...(r.problems || []).map((p) => `  - ${p}`)];
  if (r.txnId) lines.push(`Journal: .shipdock/transactions/${r.txnId}.json`);
  return lines.join("\n");
}

// ------------------------------------------------------- rollback / recover --

export function rollbackTransaction(cwd, id, { force = false } = {}) {
  const root = path.resolve(cwd);
  const journal = loadTransaction(root, id);
  if (!journal) return { ok: false, problems: [`no such transaction: ${id}`] };
  if (journal.status === "rolled-back" || journal.status === "recovered") {
    return { ok: true, already: true, problems: [], journal };
  }
  if (journal.status === "applying") {
    return { ok: false, problems: [`transaction ${id} is mid-apply (interrupted?) — use recover instead of rollback`], journal };
  }
  if (journal.status !== "committed") {
    return { ok: false, problems: [`transaction ${id} has status "${journal.status}" — only committed transactions can be rolled back`], journal };
  }
  if (!Array.isArray(journal.files)) {
    return { ok: false, problems: [`transaction ${id}: journal has no files[] — cannot roll back`], journal };
  }
  const problems = [];
  const conflicts = [];
  for (const f of journal.files) {
    let abs;
    try {
      abs = safeJoin(root, f.path);
    } catch (e) {
      conflicts.push(`${f.path}: ${e.message}`);
      continue;
    }
    const now = hashFile(abs);
    if (now === f.hashBefore) continue; // already original / never materialized (idempotent)
    if (now !== null && now === f.hashAfter) continue; // exactly as committed — clean to restore or delete
    conflicts.push(`${f.path}: modified since ${id} committed (current hash ≠ committed hash)`);
  }
  if (conflicts.length && !force) {
    return { ok: false, problems: [...conflicts, "refusing to overwrite newer work — pass force:true to restore anyway"], journal };
  }
  for (let i = journal.files.length - 1; i >= 0; i--) {
    const f = journal.files[i];
    try {
      const abs = safeJoin(root, f.path);
      if (!f.existsBefore) {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } else {
        if (!f.backup) throw new Error("no backup recorded");
        const bak = journalBackupAbs(root, journal.id, f.backup);
        if (!bak) throw new Error(`backup path escapes the transaction backup directory: ${f.backup}`);
        if (!fs.existsSync(bak)) throw new Error(`backup missing: ${f.backup}`);
        writeFileAtomic(abs, fs.readFileSync(bak));
      }
      f.applied = false;
    } catch (e) {
      problems.push(`${f.path}: ${e.message}`);
    }
  }
  if (problems.length) {
    journal.problems = [...(journal.problems || []), ...problems];
    journal.updatedAt = new Date().toISOString();
    writeJournal(root, journal);
    return { ok: false, problems, journal };
  }
  journal.status = "rolled-back";
  journal.rolledBackAt = new Date().toISOString();
  if (conflicts.length) journal.problems = [...(journal.problems || []), ...conflicts.map((c) => `forced over: ${c}`)];
  journal.updatedAt = new Date().toISOString();
  writeJournal(root, journal);
  return { ok: true, problems: [], journal, forced: conflicts.length > 0 };
}

// Crash recovery: journals stuck at "applying" mean a previous process died
// mid-transaction. Restore every touched file from backup (files still at
// their plan-time hash were never written and are skipped). Created files
// are deleted. Anything that cannot be restored is reported, never hidden.
export function recoverTransactions(cwd, onlyId = null) {
  const root = path.resolve(cwd);
  const reports = [];
  for (const summary of listTransactions(root)) {
    if (onlyId && summary.id !== onlyId) continue;
    if (summary.status !== "applying") continue;
    const journal = loadTransaction(root, summary.id);
    if (!journal) continue;
    const problems = [];
    const restored = [];
    const untouched = [];
    if (!Array.isArray(journal.files)) {
      // D-03: a corrupt/hand-edited journal must report, never throw.
      problems.push(`${journal.id}: journal has no files[] — cannot recover automatically; inspect ${journalPath(root, journal.id)} manually`);
    }
    for (let i = (journal.files?.length || 0) - 1; i >= 0; i--) {
      const f = journal.files[i];
      let abs;
      try {
        abs = safeJoin(root, f.path);
      } catch (e) {
        problems.push(`${f.path}: ${e.message}`);
        continue;
      }
      const now = hashFile(abs);
      if (now === f.hashBefore) {
        untouched.push(f.path);
        continue;
      }
      try {
        if (!f.existsBefore) {
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
          restored.push(f.path);
        } else if (f.backup) {
          const bakAbs = journalBackupAbs(root, journal.id, f.backup);
          if (bakAbs && fs.existsSync(bakAbs)) {
            writeFileAtomic(abs, fs.readFileSync(bakAbs));
            restored.push(f.path);
          } else if (!bakAbs) {
            problems.push(`${f.path}: no usable backup recorded — backup path ${JSON.stringify(f.backup)} escapes the transaction backup directory (refusing to read outside it)`);
          } else {
            problems.push(`${f.path}: no usable backup recorded — restore manually (expected hash ${String(f.hashBefore).slice(0, 12)}…)`);
          }
        } else {
          problems.push(`${f.path}: no usable backup recorded — restore manually (expected hash ${String(f.hashBefore).slice(0, 12)}…)`);
        }
      } catch (e) {
        problems.push(`${f.path}: recovery restore failed: ${e.message}`);
      }
    }
    journal.status = "recovered";
    journal.recoveredAt = new Date().toISOString();
    journal.problems = [...(journal.problems || []), ...problems];
    journal.updatedAt = new Date().toISOString();
    writeJournal(root, journal);
    reports.push({ id: journal.id, restored, untouched, problems, journal });
  }
  return reports;
}

export function renderTransaction(journal) {
  const lines = [
    `${journal.id} [${journal.status}] ${journal.title || "(untitled)"}${journal.taskId ? ` (task ${journal.taskId})` : ""} — created ${journal.createdAt}`,
  ];
  for (const f of journal.files || []) {
    lines.push(`  ${f.path} (${f.kind})${f.backup ? ` backup: ${f.backup}` : f.existsBefore ? " (no backup!)" : " (created by txn)"}`);
  }
  for (const p of journal.problems || []) lines.push(`  ! ${p}`);
  if (journal.status === "applying") lines.push("  INTERRUPTED mid-apply — run txn_recover to restore from backups.");
  return lines.join("\n");
}

export function renderTransactionList(cwd) {
  const list = listTransactions(cwd);
  if (!list.length) return "No transactions yet. Batch edits with txn_apply to create one (backups land in .shipdock/backups/).";
  return list
    .map(
      (t) =>
        `${t.id} [${t.status}] ${t.title || "(untitled)"}${t.taskId ? ` (task ${t.taskId})` : ""} — ${t.files} file(s), ${t.createdAt}` +
        (t.interrupted ? "\n  INTERRUPTED — run txn_recover" : "")
    )
    .join("\n");
}
