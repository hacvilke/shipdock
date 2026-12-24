// Phase 5 Milestone D regression tests (Data Integrity, Concurrency &
// Recovery). These lock in SAFE contracts only: recovery restores from
// backups, missing backups are reported (never silently skipped), torn
// journals are skipped gracefully, escaping journal paths are refused,
// and corrupt sync/memory state fails soft instead of throwing.
// Unsafe behaviours found by the D probes (torn direct writes, no
// apply-time revalidation, vault lost updates, backup-path traversal,
// resolveConfig TypeErrors) are documented in PHASE5_TEST_REPORT.md
// for the Milestone G fix pass — deliberately NOT asserted here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  txnDir, backupDir, listTransactions, recoverTransactions, rollbackTransaction,
} from "../src/transactions.js";
import { planSync, syncStatePath } from "../src/sync.js";
import { loadMemory, memoryFilePath, recordTurnMemory } from "../src/memory.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

function tmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-p5d-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}
function writeJournal(dir, id, journal) {
  fs.mkdirSync(txnDir(dir), { recursive: true });
  fs.writeFileSync(path.join(txnDir(dir), `${id}.json`), typeof journal === "string" ? journal : JSON.stringify(journal, null, 2));
}

test("phase5d: torn txn journal is listed unknown and recovery skips it without throwing", (t) => {
  const dir = tmpProject(t);
  fs.writeFileSync(path.join(dir, "keep.txt"), "keep\n");
  writeJournal(dir, "x9", '{"id":"x9","status":"applying","files":[{"path":"keep.txt"');
  const listed = listTransactions(dir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "x9");
  assert.equal(listed[0].status, "unknown");
  assert.deepEqual(recoverTransactions(dir), []);
  assert.equal(fs.readFileSync(path.join(dir, "keep.txt"), "utf8"), "keep\n");
});

test("phase5d: recoverTransactions restores an interrupted (applying) journal from backups", (t) => {
  const dir = tmpProject(t);
  fs.writeFileSync(path.join(dir, "good.txt"), "half-applied\n");
  fs.mkdirSync(backupDir(dir, "x1"), { recursive: true });
  fs.writeFileSync(path.join(backupDir(dir, "x1"), "bak0"), "original\n");
  writeJournal(dir, "x1", {
    id: "x1", status: "applying", title: "interrupted", createdAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "good.txt", existsBefore: true, hashBefore: sha("original\n"), hashAfter: sha("half-applied\n"), backup: ".shipdock/backups/x1/bak0", applied: true }],
  });
  const reports = recoverTransactions(dir);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].restored, ["good.txt"]);
  assert.equal(fs.readFileSync(path.join(dir, "good.txt"), "utf8"), "original\n");
  const journal = JSON.parse(fs.readFileSync(path.join(txnDir(dir), "x1.json"), "utf8"));
  assert.equal(journal.status, "recovered");
});

test("phase5d: recoverTransactions reports a missing backup and leaves the file untouched", (t) => {
  const dir = tmpProject(t);
  fs.writeFileSync(path.join(dir, "victim.txt"), "half-applied\n");
  writeJournal(dir, "x1", {
    id: "x1", status: "applying", title: "interrupted", createdAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "victim.txt", existsBefore: true, hashBefore: sha("original\n"), hashAfter: sha("half-applied\n"), backup: ".shipdock/backups/x1/bak0", applied: true }],
  });
  const reports = recoverTransactions(dir);
  assert.equal(reports.length, 1);
  assert.ok(reports[0].problems.some((p) => p.includes("no usable backup")), `problems: ${reports[0].problems}`);
  assert.equal(fs.readFileSync(path.join(dir, "victim.txt"), "utf8"), "half-applied\n");
});

test("phase5d: rollback refuses a journal target that escapes the project root", (t) => {
  const base = tmpProject(t);
  const dir = path.join(base, "proj");
  fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(base, "evil-out.txt");
  fs.writeFileSync(outside, "EVIL-CURRENT\n");
  writeJournal(dir, "x1", {
    id: "x1", status: "committed", title: "crafted", createdAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "../evil-out.txt", existsBefore: false, hashBefore: null, hashAfter: sha("EVIL-CURRENT\n"), backup: null, applied: true }],
  });
  let refused = false;
  try {
    const r = rollbackTransaction(dir, "x1", { force: true });
    refused = r.ok === false;
  } catch {
    refused = true; // current behaviour: throws "path escapes the project root"
  }
  assert.ok(refused, "rollback must refuse (throw or ok:false), never succeed");
  assert.equal(fs.readFileSync(outside, "utf8"), "EVIL-CURRENT\n");
});

test("phase5d: planSync never throws on corrupt sync-state shapes", async (t) => {
  const adapter = { listScripts: async () => [], writeScript: async () => {} };
  for (const content of ["42", "[]", '{"scripts":"nope"}', '{"scripts":[]}', '{"scripts":{"a":{"hash":123}}}', '{"bogus":true}']) {
    const dir = tmpProject(t);
    fs.copyFileSync(path.join(FIXTURES, "game.rbxlx"), path.join(dir, "game.rbxlx"));
    const statePath = syncStatePath(dir, "game.rbxlx");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, content);
    const plan = await planSync(dir, { placePath: "game.rbxlx", adapter });
    assert.equal(typeof plan.ok, "boolean", `state ${content} must produce a plan result, not throw`);
  }
});

test("phase5d: loadMemory fails soft on a truncated journal and the next record heals it", (t) => {
  const dir = tmpProject(t);
  fs.mkdirSync(path.dirname(memoryFilePath(dir)), { recursive: true });
  fs.writeFileSync(memoryFilePath(dir), '{"turns":[{"objective":"x"');
  assert.equal(loadMemory(dir), null);
  recordTurnMemory(dir, { objective: "healed", assistantText: "done", calls: [] });
  const healed = loadMemory(dir);
  assert.ok(healed && healed.objective === "healed", "recordTurnMemory must replace a corrupt journal with a valid one");
});
