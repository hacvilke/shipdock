// Phase 5 Milestone E regression tests (Performance, Stress & Resource).
// Correctness-at-scale contracts only — deliberately NO timing assertions
// (wall-clock thresholds are flaky in CI). The quadratic behaviours found
// by the E probes (extractPlace's per-script full-tree readdir search,
// buildIntelGraph/buildPlaceIndex per-script resolution passes, sync
// state-write amplification) are documented in PHASE5_TEST_REPORT.md for
// the Milestone G fix pass; these tests lock in that the operations stay
// CORRECT at modest scale while G optimizes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parsePlaceFile, buildPlaceFile } from "../src/place/build.js";
import { walkAll, findByPath, scriptSource } from "../src/place/model.js";
import { buildPlaceIndex } from "../src/place/index.js";
import { opsFromDescriptors, applyTransaction, rollbackTransaction } from "../src/transactions.js";
import { applySync, loadSyncState } from "../src/sync.js";
import { checkRate, _reset } from "../../server/src/ratelimit.js";

const SRC = "-- synthetic module\nlocal M = {}\nfunction M.f(x) return x + 1 end\nreturn M\n";
function genPlace(scriptCount, folderCount = 4) {
  let ref = 0;
  const items = [];
  const per = Math.ceil(scriptCount / folderCount);
  for (let f = 0; f < folderCount; f++) {
    const inner = [];
    for (let i = 0; i < per; i++) {
      inner.push(`<Item class="ModuleScript" referent="${ref++}"><Properties><string name="Name">Mod_${f}_${i}</string><string name="Source"><![CDATA[${SRC}]]></string></Properties></Item>`);
    }
    items.push(`<Item class="Folder" referent="${ref++}"><Properties><string name="Name">Folder_${f}</string></Properties>${inner.join("")}</Item>`);
  }
  return `<roblox version="4">\n${items.join("\n")}\n</roblox>\n`;
}
function countInstances(model) { let n = 0; walkAll(model.roots, () => n++); return n; }
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-p5e-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}

test("phase5e: 400-script synthetic place survives parse/build/reparse with sources intact", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "synth.rbxlx");
  fs.writeFileSync(file, genPlace(400));
  const model = parsePlaceFile(file);
  const before = countInstances(model);
  const out = path.join(dir, "synth-out.rbxlx");
  const built = await buildPlaceFile(model, out);
  assert.equal(built.ok, true);
  const reparsed = parsePlaceFile(out);
  assert.equal(countInstances(reparsed), before);
  assert.equal(scriptSource(findByPath(reparsed.roots, "Folder_3.Mod_3_99")), SRC);
});

test("phase5e: buildPlaceIndex indexes every script of a synthetic model", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "synth.rbxlx");
  fs.writeFileSync(file, genPlace(120));
  const model = parsePlaceFile(file);
  const index = buildPlaceIndex(model, { sourceLabel: "synth.rbxlx" });
  assert.equal(index.scripts.length, 120);
});

test("phase5e: 150-file transaction applies and rolls back cleanly", async (t) => {
  const dir = tmpDir(t);
  const descriptors = [];
  for (let i = 0; i < 150; i++) descriptors.push({ kind: "write", path: `f${i}.txt`, content: `payload ${i}\n` });
  const applied = await applyTransaction(dir, opsFromDescriptors(dir, descriptors), { title: "bulk150" });
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "f149.txt"), "utf8"), "payload 149\n");
  const rb = rollbackTransaction(dir, applied.journal.id, { force: true });
  assert.equal(rb.ok, true);
  assert.equal(fs.existsSync(path.join(dir, "f0.txt")), false);
  assert.equal(fs.existsSync(path.join(dir, "f149.txt")), false);
});

test("phase5e: sync push over an 80-script place delivers every script and ends idle", async (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, "big.rbxlx"), genPlace(80));
  const received = [];
  const adapter = { listScripts: async () => [], writeScript: async (p) => { received.push(p); } };
  const r = await applySync(dir, { placePath: "big.rbxlx", adapter, direction: "push" });
  assert.equal(r.ok, true);
  assert.equal(received.length, 80);
  const state = loadSyncState(dir, "big.rbxlx");
  assert.ok(state.status === "idle" || state.pending == null, `state must be settled, got status=${state.status}`);
});

test("phase5e: rate limiter still enforces per-key limits after many distinct keys", (t) => {
  _reset();
  t.after(() => _reset());
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 3000; i++) checkRate(`10.0.0.1:user${i}`, 5, t0);
  // Hot key: exactly limitPerMin allowed, next denied.
  for (let i = 0; i < 3; i++) assert.equal(checkRate("10.0.0.1:hot", 3, t0).allowed, true);
  assert.equal(checkRate("10.0.0.1:hot", 3, t0).allowed, false);
});
