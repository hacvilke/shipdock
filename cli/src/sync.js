// ShipDock Studio synchronization (Phase 3, Milestone D) — incremental,
// bidirectional SCRIPT-SOURCE sync between a place file on disk and the
// live Studio place (via the ShipDock Bridge), with change tracking,
// conflict detection, and interrupted-operation recovery.
//
// Scope, honestly: script sources only. Instance-tree/property drift is
// NOT auto-synced in this milestone (the file index + forge_tree remain
// the tools for that); scripts are the surface with exact, hashable,
// whole-value transfer semantics on both sides.
//
// Evidence discipline (load-bearing): the file side is a STATIC snapshot
// (parsed from disk); the Studio side is RUNTIME-OBSERVED at snapshot
// time via the bridge. A script counted "synced" means: at the last
// completed sync, both sides held byte-identical source. Nothing here
// upgrades static facts to runtime-confirmed beyond the snapshot moment,
// and sync output always labels which side each fact came from.
//
// Mechanism (mirrors transactions.js philosophy):
//   • State journal per place file: .shipdock/sync/<slug>.json recording
//     per-script synced hashes + an optional `pending` operation.
//   • planSync classifies every script path by comparing file hash,
//     Studio hash, and last-synced hash (three-way). Both-changed and
//     deletions are CONFLICTS — never auto-overwritten; resolution needs
//     an explicit onConflict ("file-wins" | "studio-wins").
//   • applySync writes status "syncing" + pending BEFORE touching either
//     side, checkpoints Studio (best-effort, forge_checkpoint) before
//     pushes, executes pushes via the adapter, and applies pulls as ONE
//     transactions.js transaction on the file (backups + verify +
//     rollback included). A crash/failure mid-apply leaves the journal
//     "syncing"; recoverSync re-plans from fresh snapshots — completed
//     transfers now classify unchanged, the rest roll forward.
//   • Incremental: hashes are compared first; sources move only for
//     candidate scripts (Studio enumeration does carry sources — see the
//     bridge adapter in tools/sync.js for why and its size limits).
import fs from "node:fs";
import path from "node:path";
import { safeJoin } from "./paths.js";
import { randomUUID } from "node:crypto";
import { parsePlaceFile } from "./place/build.js";
import { walkAll, isScript, scriptSource, setProp, makeNode, linkParents } from "./place/model.js";
import { hashSource } from "./place/index.js";
import { applyTransaction } from "./transactions.js";

export const SYNC_DIRECTIONS = ["push", "pull", "both"];
export const SYNC_CONFLICT_POLICIES = ["file-wins", "studio-wins"];

// ------------------------------------------------------------------ state --

export function syncStatePath(cwd, placeRel) {
  const slug = String(placeRel).replace(/[\\/]/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(path.resolve(cwd), ".shipdock", "sync", `${slug}.json`);
}


export function loadSyncState(cwd, placeRel) {
  const file = syncStatePath(cwd, placeRel);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function saveSyncState(cwd, state) {
  const file = syncStatePath(cwd, state.placePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID().slice(0, 8)}`;
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function listSyncStates(cwd) {
  const dir = path.join(path.resolve(cwd), ".shipdock", "sync");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      out.push({
        placePath: s.placePath,
        status: s.status,
        lastSyncAt: s.lastSyncAt || null,
        scripts: Object.keys(s.scripts || {}).length,
        interrupted: s.status === "syncing",
      });
    } catch {
      out.push({ placePath: name.replace(/\.json$/, ""), status: "unreadable", lastSyncAt: null, scripts: 0, interrupted: false });
    }
  }
  return out;
}

function freshState(placePath) {
  return {
    placePath,
    status: "idle", // idle | syncing
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastSyncAt: null,
    pending: null, // {startedAt, direction, onConflict, ops:[{path,action}], checkpoint, done:[paths]}
    scripts: {}, // path -> {hash, className, syncedAt, direction}
  };
}

// --------------------------------------------------------------- snapshots --

// Static snapshot of a place file: path -> {source, className, hash}.
export function snapshotFile(placeAbs) {
  const model = parsePlaceFile(placeAbs);
  const map = new Map();
  walkAll(model.roots, (node, p) => {
    if (isScript(node)) {
      const source = scriptSource(node) ?? "";
      map.set(p, { source, className: node.className, hash: hashSource(source) });
    }
  });
  return map;
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new Error("no Studio adapter provided (bridge required for sync)");
  for (const m of ["listScripts", "writeScript"]) {
    if (typeof adapter[m] !== "function") throw new Error(`Studio adapter is missing ${m}() — sync requires the bridge tier`);
  }
}

// Runtime-observed snapshot of the live Studio place (via adapter).
export async function snapshotStudio(adapter) {
  validateAdapter(adapter);
  const list = await adapter.listScripts();
  const map = new Map();
  for (const e of list || []) {
    if (!e || typeof e.path !== "string") continue;
    if (typeof e.source !== "string") {
      throw new Error(`Studio adapter returned script ${e.path} without source text — sync requires full sources (hash-only enumeration would silently misclassify)`);
    }
    map.set(e.path, { source: e.source, className: String(e.className || "Script"), hash: hashSource(e.source) });
  }
  return map;
}

// ------------------------------------------------------------ classification --

// Pure three-way classification. fileMap/studioMap: Map path->{hash,...};
// synced: {path: hash} from the state journal ({} on first sync).
// Returns { candidates: [{path, action, className}], conflicts: [{path, kind, detail}], unchanged: [paths] }
// Actions: push | pull | push-create | pull-create | push-delete | pull-delete
// Conflict kinds: both-changed | first-sync | deleted-in-studio | deleted-in-file
export function classifySync(fileMap, studioMap, synced = {}) {
  const candidates = [];
  const conflicts = [];
  const unchanged = [];
  const paths = new Set([...fileMap.keys(), ...studioMap.keys()]);
  for (const p of paths) {
    const f = fileMap.get(p);
    const s = studioMap.get(p);
    const base = synced[p];
    if (f && s) {
      if (f.hash === s.hash) {
        unchanged.push(p);
      } else if (base === undefined) {
        conflicts.push({ path: p, kind: "first-sync", detail: "contents differ and there is no last-synced hash to tell which side changed" });
      } else if (f.hash === base) {
        candidates.push({ path: p, action: "pull", className: s.className });
      } else if (s.hash === base) {
        candidates.push({ path: p, action: "push", className: f.className });
      } else {
        conflicts.push({ path: p, kind: "both-changed", detail: "both file and Studio changed since the last sync" });
      }
    } else if (f && !s) {
      if (base !== undefined) {
        conflicts.push({ path: p, kind: "deleted-in-studio", detail: "synced before, now missing in Studio (deleted there, or never pushed)" });
      } else {
        candidates.push({ path: p, action: "push-create", className: f.className });
      }
    } else if (!f && s) {
      if (base !== undefined) {
        conflicts.push({ path: p, kind: "deleted-in-file", detail: "synced before, now missing in the file (deleted on disk, or never pulled)" });
      } else {
        candidates.push({ path: p, action: "pull-create", className: s.className });
      }
    }
  }
  const byPath = (a, b) => a.path.localeCompare(b.path);
  candidates.sort(byPath);
  conflicts.sort(byPath);
  unchanged.sort();
  return { candidates, conflicts, unchanged };
}

// Resolve conflicts under an explicit policy into candidates.
function resolveConflicts(conflicts, onConflict) {
  const out = [];
  for (const c of conflicts) {
    if (c.kind === "both-changed" || c.kind === "first-sync") {
      out.push({ path: c.path, action: onConflict === "file-wins" ? "push" : "pull", className: null, resolved: c.kind });
    } else if (c.kind === "deleted-in-studio") {
      // present in file, gone in Studio
      out.push({ path: c.path, action: onConflict === "file-wins" ? "push-create" : "pull-delete", className: null, resolved: c.kind });
    } else if (c.kind === "deleted-in-file") {
      out.push({ path: c.path, action: onConflict === "file-wins" ? "push-delete" : "pull-create", className: null, resolved: c.kind });
    }
  }
  return out;
}

function actionDirection(action) {
  return action.startsWith("push") ? "push" : "pull";
}

// --------------------------------------------------------------- plan/apply --

export async function planSync(cwd, { placePath, adapter, direction = "both" } = {}) {
  const root = path.resolve(cwd);
  const problems = [];
  if (!SYNC_DIRECTIONS.includes(direction)) problems.push(`unknown direction "${direction}" (push | pull | both)`);
  let fileMap = new Map();
  let studioMap = new Map();
  try {
    fileMap = snapshotFile(safeJoin(root, placePath));
  } catch (e) {
    problems.push(`cannot snapshot file ${placePath}: ${e.message}`);
  }
  try {
    studioMap = await snapshotStudio(adapter);
  } catch (e) {
    problems.push(`cannot snapshot Studio: ${e.message}`);
  }
  if (problems.length) return { ok: false, problems, plan: null };
  const state = loadSyncState(root, placePath);
  const synced = {};
  for (const [p, rec] of Object.entries(state?.scripts || {})) synced[p] = rec.hash;
  const { candidates, conflicts, unchanged } = classifySync(fileMap, studioMap, synced);
  const ops = [];
  const skipped = [];
  for (const c of candidates) {
    if (direction !== "both" && actionDirection(c.action) !== direction) {
      skipped.push({ ...c, reason: `direction is ${direction}` });
    } else {
      ops.push(c);
    }
  }
  const plan = {
    placePath,
    direction,
    at: new Date().toISOString(),
    ops,
    conflicts,
    skipped,
    unchangedCount: unchanged.length,
    fileScripts: fileMap.size,
    studioScripts: studioMap.size,
    hasState: Boolean(state),
  };
  return { ok: true, problems: [], plan, _fileMap: fileMap, _studioMap: studioMap };
}

export function renderSyncPlan(plan) {
  const lines = [
    `Sync plan — ${plan.placePath} (direction: ${plan.direction})`,
    `  file:   static snapshot, ${plan.fileScripts} script(s) (parsed from disk)`,
    `  studio: runtime-observed via bridge at plan time, ${plan.studioScripts} script(s)`,
    `  unchanged: ${plan.unchangedCount} · to transfer: ${plan.ops.length} · conflicts: ${plan.conflicts.length}${plan.skipped.length ? ` · skipped (direction): ${plan.skipped.length}` : ""}`,
  ];
  for (const op of plan.ops) {
    const arrow = actionDirection(op.action) === "push" ? "file → studio" : "studio → file";
    lines.push(`  ${arrow} ${op.action} ${op.path}${op.resolved ? ` (resolves ${op.resolved})` : ""}`);
  }
  for (const c of plan.conflicts) {
    lines.push(`  ! CONFLICT ${c.kind} ${c.path} — ${c.detail}`);
  }
  if (plan.conflicts.length) lines.push("  Resolve explicitly with onConflict (file-wins | studio-wins) — conflicts are never auto-overwritten.");
  if (!plan.ops.length && !plan.conflicts.length) lines.push("  Nothing to transfer — file and Studio script sources agree.");
  return lines.join("\n");
}

// Apply a sync. Re-plans from fresh snapshots internally (a stale plan is
// never executed blindly). Pushes go through the adapter (Studio
// checkpointed first, best-effort); pulls go through ONE transactions.js
// transaction on the file (backups + verify + rollback). Progress is
// journaled in the sync state before the first transfer; a failure leaves
// status "syncing" with pending ops recorded for recoverSync.
export async function applySync(cwd, { placePath, adapter, direction = "both", onConflict = null } = {}) {
  const root = path.resolve(cwd);
  const problems = [];
  if (onConflict !== null && !SYNC_CONFLICT_POLICIES.includes(onConflict)) {
    return { ok: false, stage: "args", problems: [`unknown onConflict "${onConflict}" (file-wins | studio-wins)`] };
  }
  const planned = await planSync(root, { placePath, adapter, direction });
  if (!planned.ok) return { ok: false, stage: "plan", problems: planned.problems };
  const { plan, _fileMap: fileMap, _studioMap: studioMap } = planned;

  let ops = [...plan.ops];
  const conflictLines = plan.conflicts.map((c) => `${c.path} (${c.kind}): ${c.detail}`);
  if (plan.conflicts.length) {
    if (!onConflict) {
      return { ok: false, stage: "conflicts", problems: conflictLines, plan };
    }
    const resolved = resolveConflicts(plan.conflicts, onConflict);
    for (const r of resolved) {
      if (direction !== "both" && actionDirection(r.action) !== direction) continue;
      // className from whichever side has the script
      const src = studioMap.get(r.path) || fileMap.get(r.path);
      ops.push({ ...r, className: src?.className || r.className });
    }
    ops.sort((a, b) => a.path.localeCompare(b.path));
  }
  if (!ops.length) {
    // Refresh the journal baseline ONLY for scripts whose sides already
    // agree — never mark untransferred differences as synced.
    const state = loadSyncState(root, placePath) || freshState(placePath);
    for (const [p, rec] of fileMap) {
      if (studioMap.get(p)?.hash === rec.hash) {
        state.scripts[p] = { hash: rec.hash, className: rec.className, syncedAt: new Date().toISOString(), direction: "both" };
      }
    }
    state.status = "idle";
    state.pending = null;
    state.lastSyncAt = new Date().toISOString();
    saveSyncState(root, state);
    return { ok: true, stage: "noop", results: [], plan, state };
  }

  const state = loadSyncState(root, placePath) || freshState(placePath);
  state.status = "syncing";
  state.pending = {
    startedAt: new Date().toISOString(),
    direction,
    onConflict,
    checkpoint: null,
    ops: ops.map((o) => ({ path: o.path, action: o.action })),
    done: [],
  };
  saveSyncState(root, state);
  // E-04: journal progress in batches instead of rewriting the whole
  // state file per op (O(n²) write amplification on large syncs). The
  // final save — and the failure exits below — persist the tail; a hard
  // crash loses at most BATCH-1 marks, and roll-forward re-applies
  // those ops idempotently.
  const JOURNAL_BATCH = 25;
  let marksSinceSave = 0;
  const markDone = (p) => {
    state.pending.done.push(p);
    if (++marksSinceSave >= JOURNAL_BATCH) {
      marksSinceSave = 0;
      saveSyncState(root, state);
    }
  };

  const results = [];
  const pushOps = ops.filter((o) => actionDirection(o.action) === "push");
  const pullOps = ops.filter((o) => actionDirection(o.action) === "pull");

  // Studio-side checkpoint before any push (best-effort: recorded, not fatal).
  if (pushOps.length && typeof adapter.checkpoint === "function") {
    const label = `shipdock-sync-${Date.now().toString(36)}`;
    try {
      await adapter.checkpoint(label);
      state.pending.checkpoint = label;
      saveSyncState(root, state);
    } catch {
      /* best-effort — the journal below still protects the file side */
    }
  }

  // Pushes (Studio writes), sequential + journaled per script.
  for (const op of pushOps) {
    try {
      if (op.action === "push-delete") {
        if (typeof adapter.deleteScript !== "function") throw new Error("adapter cannot delete scripts");
        await adapter.deleteScript(op.path);
      } else {
        const f = fileMap.get(op.path);
        if (!f) throw new Error(`${op.path} vanished from the file snapshot mid-sync`);
        await adapter.writeScript(op.path, f.source, { create: op.action === "push-create", className: op.className || f.className });
      }
      markDone(op.path);
      results.push({ path: op.path, action: op.action });
    } catch (e) {
      saveSyncState(root, state); // E-04: persist batched journal progress before bailing
      return { ok: false, stage: "push", problems: [`push ${op.path}: ${e.message}`, "sync left in 'syncing' state — run recover (roll-forward) or fix the cause and re-plan"], results, plan, state };
    }
  }

  // Pulls: ONE file transaction (backup + verify + rollback on the file side).
  if (pullOps.length) {
    const placeRel = placePath;
    const pullTxn = await applyTransaction(
      root,
      [
        {
          kind: "place",
          path: placeRel,
          description: `sync pull ${pullOps.length} script(s) from Studio`,
          mutate: async (model) => applyPullsToModel(model, pullOps, studioMap),
        },
      ],
      { title: `sync pull → ${placeRel}` }
    );
    if (!pullTxn.ok) {
      saveSyncState(root, state); // E-04: persist batched journal progress before bailing
      return {
        ok: false,
        stage: "pull",
        problems: [`pull transaction failed (${pullTxn.stage}): ${(pullTxn.problems || []).join("; ")}`, "pushes already applied remain in Studio (checkpoint recorded in sync state); state is 'syncing' — recover to retry"],
        results,
        plan,
        state,
      };
    }
    for (const op of pullOps) markDone(op.path);
    results.push(...pullOps.map((o) => ({ path: o.path, action: o.action })));
  }

  // Fold completed transfers into the synced baseline.
  const now = new Date().toISOString();
  for (const op of ops) {
    if (op.action === "push-delete" || op.action === "pull-delete") {
      delete state.scripts[op.path];
    } else if (actionDirection(op.action) === "push") {
      const f = fileMap.get(op.path);
      if (f) state.scripts[op.path] = { hash: f.hash, className: f.className, syncedAt: now, direction: op.action };
    } else {
      const s = studioMap.get(op.path);
      if (s) state.scripts[op.path] = { hash: s.hash, className: s.className, syncedAt: now, direction: op.action };
    }
  }
  state.status = "idle";
  state.pending = null;
  state.lastSyncAt = now;
  saveSyncState(root, state);
  return { ok: true, stage: "committed", results, plan, state };
}

// Apply pull operations to a parsed place model (inside a transaction):
// source replacements, script creations (with Folder chain creation when
// the parent path is missing — reported via the transaction preview), and
// deletions. Classes come from the Studio enumeration.
function applyPullsToModel(model, pullOps, studioMap) {
  const byPath = new Map();
  walkAll(model.roots, (node, p) => byPath.set(p, node));
  const ensureParent = (parts) => {
    // parts: dotted path segments; resolves/creates down to the parent node.
    let node = model.roots.find((r) => (r.name || r.className) === parts[0]) || null;
    if (!node) throw new Error(`root "${parts[0]}" not found in file model`);
    for (let i = 1; i < parts.length - 1; i++) {
      let child = node.children.find((c) => (c.name || c.className) === parts[i]);
      if (!child) {
        child = makeNode("Folder");
        child.name = parts[i];
        setProp(child, "Name", { name: "Name", tag: model.format === "xml" ? "string" : "String", value: parts[i], raw: undefined, dirty: true });
        node.children.push(child);
        byPath.set(parts.slice(0, i + 1).join("."), child);
      }
      node = child;
    }
    return node;
  };
  for (const op of pullOps) {
    if (op.action === "pull-delete") {
      const node = byPath.get(op.path);
      if (!node) continue; // already gone in file — converged
      const parent = node.parent;
      if (!parent) throw new Error(`${op.path}: cannot delete a root instance via sync`);
      parent.children = parent.children.filter((c) => c !== node);
      byPath.delete(op.path);
      continue;
    }
    const s = studioMap.get(op.path);
    if (!s) throw new Error(`${op.path}: pull source vanished from the Studio snapshot mid-sync`);
    const existing = byPath.get(op.path);
    if (existing) {
      setProp(existing, "Source", {
        name: "Source",
        tag: model.format === "xml" ? "ProtectedString" : "String",
        value: s.source,
        raw: undefined,
        dirty: true,
      });
    } else {
      const parts = op.path.split(".");
      const parent = ensureParent(parts);
      const node = makeNode(op.className || s.className || "Script");
      node.name = parts[parts.length - 1];
      setProp(node, "Name", { name: "Name", tag: model.format === "xml" ? "string" : "String", value: node.name, raw: undefined, dirty: true });
      setProp(node, "Source", {
        name: "Source",
        tag: model.format === "xml" ? "ProtectedString" : "String",
        value: s.source,
        raw: undefined,
        dirty: true,
      });
      parent.children.push(node);
      byPath.set(op.path, node);
    }
  }
  for (const r of model.roots) linkParents(r);
}

// Roll-forward recovery for a sync interrupted mid-apply: re-plans from
// fresh snapshots using the pending operation's recorded options.
// Completed transfers classify as unchanged; the rest execute.
export async function recoverSync(cwd, { placePath, adapter } = {}) {
  const root = path.resolve(cwd);
  const state = loadSyncState(root, placePath);
  if (!state) return { ok: true, recovered: false, problems: [`no sync state for ${placePath}`] };
  if (state.status !== "syncing" || !state.pending) {
    return { ok: true, recovered: false, problems: [], state };
  }
  const r = await applySync(root, {
    placePath,
    adapter,
    direction: state.pending.direction || "both",
    onConflict: state.pending.onConflict || null,
  });
  return { ...r, recovered: true, wasInterrupted: true };
}

export function renderSyncResult(r, placePath) {
  if (r.ok) {
    if (r.stage === "noop") return `Sync ${placePath}: already in agreement — baseline recorded, nothing transferred.`;
    const lines = [`Sync ${placePath}: committed ${r.results.length} transfer(s).`];
    for (const x of r.results) lines.push(`  ${actionDirection(x.action) === "push" ? "→ studio" : "→ file"} ${x.action} ${x.path}`);
    lines.push("Both sides now hold identical script sources for the transferred scripts (per the snapshots taken).");
    return lines.join("\n");
  }
  const lines = [`Sync ${placePath} FAILED at ${r.stage}:`];
  for (const p of r.problems || []) lines.push(`  - ${p}`);
  if (r.stage === "conflicts" && r.plan) lines.push(renderSyncPlan(r.plan));
  return lines.join("\n");
}

export function renderSyncStatus(state, placePath) {
  if (!state) {
    return `No sync state for ${placePath} yet. Run studio_sync_plan to preview the first sync (file = static snapshot; Studio = runtime-observed at snapshot time).`;
  }
  const lines = [
    `Sync state — ${state.placePath}: ${state.status}${state.lastSyncAt ? `, last completed ${state.lastSyncAt}` : ", never completed"}`,
    `  tracked scripts: ${Object.keys(state.scripts || {}).length}`,
  ];
  if (state.status === "syncing" && state.pending) {
    lines.push(`  INTERRUPTED sync since ${state.pending.startedAt} (direction ${state.pending.direction}${state.pending.onConflict ? `, onConflict ${state.pending.onConflict}` : ""}, ${state.pending.done?.length || 0}/${state.pending.ops?.length || 0} op(s) journaled done)`);
    if (state.pending.checkpoint) lines.push(`  Studio checkpoint recorded: ${state.pending.checkpoint} (forge_undo can roll Studio back to it manually)`);
    lines.push("  Run studio_sync_recover to roll forward from fresh snapshots.");
  }
  return lines.join("\n");
}
