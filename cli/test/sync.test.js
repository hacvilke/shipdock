// ShipDock Studio↔file script-sync tests (Phase 3, Milestone D): three-way
// classification, push/pull through a fake bridge adapter, conflicts that
// refuse without an explicit policy, journaled interruption + roll-forward
// recovery, and the agent tools. The Studio side here is a fake adapter —
// the real one (bridge tier) is exercised only against a live Studio.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { parsePlaceFile } from "../src/place/build.js";
import { findByPath, scriptSource } from "../src/place/model.js";
import {
  snapshotFile,
  snapshotStudio,
  classifySync,
  planSync,
  applySync,
  recoverSync,
  loadSyncState,
  renderSyncPlan,
} from "../src/sync.js";
import { syncTools } from "../src/tools/sync.js";
import { buildTools } from "../src/tools/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function tmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(FIX, "game.rbxl"), path.join(dir, "game.rbxl"));
  return dir;
}

function fakeAdapter(initial = []) {
  const store = new Map(initial.map((e) => [e.path, { ...e }]));
  const a = {
    store,
    writes: [],
    deletes: [],
    checkpoints: 0,
    failOnWrite: -1,
    _writeCount: 0,
    async listScripts() {
      return [...store.values()].map((e) => ({ ...e }));
    },
    async writeScript(p, source, opts = {}) {
      a._writeCount++;
      if (a._writeCount === a.failOnWrite) throw new Error("simulated bridge drop mid-push");
      a.writes.push([p, source]);
      store.set(p, { path: p, className: opts.className || store.get(p)?.className || "Script", source });
    },
    async deleteScript(p) {
      a.deletes.push(p);
      store.delete(p);
    },
    async checkpoint() {
      a.checkpoints++;
    },
  };
  return a;
}

const fileEntries = (dir) =>
  [...snapshotFile(path.join(dir, "game.rbxl")).entries()].map(([p, r]) => ({
    path: p,
    className: r.className,
    source: r.source,
  }));

const GAME_MAIN = "ServerScriptService.GameMain";

// ---------------------------------------------------------- classification --

test("classifySync: three-way matrix (push/pull/create/unchanged/conflicts)", () => {
  const m = (o) => new Map(Object.entries(o).map(([k, v]) => [k, { hash: v, className: "Script" }]));
  const file = m({ Same: "h1", Push: "h2", Pull: "h1", FC: "h1", Both: "h2", First: "h1", GoneStudio: "h1" });
  const studio = m({ Same: "h1", Push: "h1", Pull: "h2", PC: "h1", Both: "h3", First: "h9", GoneFile: "h1" });
  const synced = { Same: "h1", Push: "h1", Pull: "h1", Both: "h1", GoneStudio: "h1", GoneFile: "h1" };
  const { candidates, conflicts, unchanged } = classifySync(file, studio, synced);
  const act = Object.fromEntries(candidates.map((c) => [c.path, c.action]));
  assert.equal(act.Push, "push");
  assert.equal(act.Pull, "pull");
  assert.equal(act.FC, "push-create");
  assert.equal(act.PC, "pull-create");
  assert.deepEqual(unchanged, ["Same"]);
  const kinds = Object.fromEntries(conflicts.map((c) => [c.path, c.kind]));
  assert.equal(kinds.Both, "both-changed");
  assert.equal(kinds.First, "first-sync");
  assert.equal(kinds.GoneStudio, "deleted-in-studio");
  assert.equal(kinds.GoneFile, "deleted-in-file");
  assert.equal(candidates.length, 4);
  assert.equal(conflicts.length, 4);
});

test("snapshotStudio refuses source-less enumeration entries", async () => {
  const adapter = { listScripts: async () => [{ path: "ServerScriptService.X", className: "Script" }], writeScript: async () => {} };
  await assert.rejects(() => snapshotStudio(adapter), /without source text/);
});

// ------------------------------------------------------------------ apply --

test("push-create: empty Studio receives every file script; journal baselines; re-apply is a no-op", async (t) => {
  const dir = tmpProject(t);
  const adapter = fakeAdapter([]);
  const r = await applySync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(r.ok, true, JSON.stringify(r.problems || r.plan));
  const entries = fileEntries(dir);
  assert.equal(adapter.writes.length, entries.length);
  assert.equal(adapter.checkpoints, 1);
  const state = loadSyncState(dir, "game.rbxl");
  assert.equal(state.status, "idle");
  assert.equal(Object.keys(state.scripts).length, entries.length);
  assert.equal(state.scripts[GAME_MAIN].direction, "push-create");
  const writesAfterFirst = adapter.writes.length;
  const r2 = await applySync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(r2.ok, true);
  assert.equal(adapter.writes.length, writesAfterFirst, "second sync must transfer nothing");
});

test("pull: Studio changes land in the file via one transaction (backup + journal)", async (t) => {
  const dir = tmpProject(t);
  const entries = fileEntries(dir);
  const tweaked = entries.map((e) =>
    e.path === GAME_MAIN ? { ...e, source: `${e.source}\n-- studio tweak\n` } : e
  );
  tweaked.push({ path: "ServerScriptService.StudioOnly", className: "Script", source: "-- only in studio\n" });
  // Seed the baseline with a no-op sync (sides identical) so the GameMain
  // divergence classifies as pull, not a first-sync conflict.
  const seed = await applySync(dir, { placePath: "game.rbxl", adapter: fakeAdapter(entries) });
  assert.equal(seed.ok, true, JSON.stringify(seed.problems || seed.plan));
  const adapter = fakeAdapter(tweaked);
  const r = await applySync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(r.ok, true, JSON.stringify(r.problems || r.plan));
  const model = parsePlaceFile(path.join(dir, "game.rbxl"));
  assert.match(scriptSource(findByPath(model.roots, GAME_MAIN)), /studio tweak/);
  const only = findByPath(model.roots, "ServerScriptService.StudioOnly");
  assert.ok(only, "pull-created script must exist in the file");
  assert.match(scriptSource(only), /only in studio/);
  const state = loadSyncState(dir, "game.rbxl");
  assert.equal(state.scripts[GAME_MAIN].direction, "pull");
  assert.equal(state.scripts["ServerScriptService.StudioOnly"].direction, "pull-create");
  const backups = fs.readdirSync(path.join(dir, ".shipdock", "backups"));
  assert.ok(backups.length >= 1, "pull must go through the transaction engine (backups expected)");
});

test("conflicts refuse without a policy (nothing transferred); file-wins resolves explicitly", async (t) => {
  const dir = tmpProject(t);
  const entries = fileEntries(dir);
  const divergent = entries.map((e) =>
    e.path === GAME_MAIN ? { ...e, source: "-- studio divergent, unrelated content\n" } : e
  );
  const adapter = fakeAdapter(divergent);
  const fileBefore = sha(fs.readFileSync(path.join(dir, "game.rbxl")));
  const r = await applySync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.stage, "conflicts");
  assert.equal(adapter.writes.length, 0, "a refused sync must not push anything");
  assert.equal(adapter.store.get(GAME_MAIN).source, "-- studio divergent, unrelated content\n");
  assert.equal(sha(fs.readFileSync(path.join(dir, "game.rbxl"))), fileBefore, "a refused sync must not touch the file");

  const r2 = await applySync(dir, { placePath: "game.rbxl", adapter, onConflict: "file-wins" });
  assert.equal(r2.ok, true, JSON.stringify(r2.problems || r2.plan));
  const gm = entries.find((e) => e.path === GAME_MAIN);
  assert.equal(adapter.store.get(GAME_MAIN).source, gm.source);
});

test("interrupted push journals 'syncing'; recover rolls forward to completion", async (t) => {
  const dir = tmpProject(t);
  const entries = fileEntries(dir);
  assert.ok(entries.length >= 2, "fixture needs ≥2 scripts for a mid-push interruption");
  const adapter = fakeAdapter([]);
  adapter.failOnWrite = 2;
  const r = await applySync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(r.ok, false);
  const mid = loadSyncState(dir, "game.rbxl");
  assert.equal(mid.status, "syncing");
  assert.equal(mid.pending.done.length, 1, "exactly one push completed before the drop");

  adapter.failOnWrite = -1;
  const rec = await recoverSync(dir, { placePath: "game.rbxl", adapter });
  assert.equal(rec.recovered, true);
  assert.equal(rec.ok, true, JSON.stringify(rec.problems || rec.plan));
  const done = loadSyncState(dir, "game.rbxl");
  assert.equal(done.status, "idle");
  assert.equal(adapter.store.size, entries.length);
  for (const e of entries) assert.equal(adapter.store.get(e.path).source, e.source);
});

test("planSync direction filter skips opposite-direction transfers and reports snapshot semantics", async (t) => {
  const dir = tmpProject(t);
  const entries = fileEntries(dir);
  const tweaked = entries.map((e) => (e.path === GAME_MAIN ? { ...e, source: `${e.source}\n-- x\n` } : e));
  // Seed a baseline so the GameMain divergence classifies as pull, not first-sync.
  const seed = fakeAdapter(entries);
  await applySync(dir, { placePath: "game.rbxl", adapter: seed });
  const adapter = fakeAdapter(tweaked);
  const planned = await planSync(dir, { placePath: "game.rbxl", adapter, direction: "push" });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.ops.length, 0);
  assert.ok(planned.plan.skipped.some((s) => s.path === GAME_MAIN && s.action === "pull"));
  assert.match(renderSyncPlan(planned.plan), /static snapshot/);
  assert.match(renderSyncPlan(planned.plan), /runtime-observed/);
});

// ------------------------------------------------------------------ tools --

test("tools: status is disk-only, plan/apply refuse without the bridge, apply is approval-gated", async (t) => {
  const dir = tmpProject(t);
  const tools = syncTools({ cwd: dir, bridgeServer: undefined });
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  assert.match(await byName.studio_sync_status.execute({ place: "game.rbxl" }), /No sync state/);
  assert.match(await byName.studio_sync_plan.execute({ place: "game.rbxl" }), /^ERROR:.*Bridge/);
  assert.match(await byName.studio_sync_apply.execute({ place: "game.rbxl" }), /^ERROR:.*Bridge/);
  assert.equal(byName.studio_sync_apply.requiresApproval, true);
  assert.equal(byName.studio_sync_recover.requiresApproval, true);

  const built = await buildTools({ cfg: {}, cwd: dir, bridgeServer: undefined });
  const names = built.tools.map((x) => x.name);
  for (const n of ["studio_sync_status", "studio_sync_plan", "studio_sync_apply", "studio_sync_recover"]) {
    assert.ok(names.includes(n), `${n} registered via buildTools`);
  }
});
