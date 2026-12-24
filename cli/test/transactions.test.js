// ShipDock multi-file transaction tests (Phase 3, Milestone C): plan →
// preview → conflict-check → backup → apply → verify → commit/rollback,
// journal crash recovery, and the agent tools wrapping the engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { parsePlaceFile } from "../src/place/build.js";
import { findByPath, scriptSource, setProp } from "../src/place/model.js";
import {
  planTransaction,
  applyTransaction,
  rollbackTransaction,
  recoverTransactions,
  listTransactions,
  loadTransaction,
  opsFromDescriptors,
} from "../src/transactions.js";
import { transactionTools } from "../src/tools/transactions.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");

function tmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-txn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(FIX, "game.rbxl"), path.join(dir, "game.rbxl"));
  return dir;
}
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const readGame = (dir) => parsePlaceFile(path.join(dir, "game.rbxl"));
const gameMainSource = (dir) => scriptSource(findByPath(readGame(dir).roots, "ServerScriptService.GameMain"));
// Append-only edits: replacing GameMain's source outright would drop its
// ShopRemote references and legitimately create NEW index warnings (which
// transactions correctly refuse) — so tests append a marker instead.
const scriptOpFor = (dir, marker) => ({
  kind: "place_script",
  path: "game.rbxl",
  instance: "ServerScriptService.GameMain",
  source: gameMainSource(dir) + `\n-- ${marker}`,
});

test("txn commit: place_script + write across files, backups + journal recorded", async (t) => {
  const dir = tmpProject(t);
  const before = fs.readFileSync(path.join(dir, "game.rbxl"));
  const expected = gameMainSource(dir) + "\n-- new main";
  const ops = opsFromDescriptors(dir, [
    scriptOpFor(dir, "new main"),
    { kind: "write", path: "notes.txt", content: "hello txn\n" },
  ]);
  const r = await applyTransaction(dir, ops, { title: "demo" });
  assert.ok(r.ok, `apply failed: ${JSON.stringify(r.problems)}`);
  assert.equal(r.txnId, "x1");
  assert.equal(gameMainSource(dir), expected);
  assert.equal(fs.readFileSync(path.join(dir, "notes.txt"), "utf8"), "hello txn\n");
  const journal = loadTransaction(dir, "x1");
  assert.equal(journal.status, "committed");
  assert.equal(journal.files.length, 2);
  const gameFile = journal.files.find((f) => f.path === "game.rbxl");
  assert.ok(gameFile.backup && fs.existsSync(path.join(dir, gameFile.backup)), "backup exists");
  assert.equal(sha(fs.readFileSync(path.join(dir, gameFile.backup))), sha(before), "backup is the original bytes");
  assert.equal(gameFile.hashAfter, sha(fs.readFileSync(path.join(dir, "game.rbxl"))));
  const notes = journal.files.find((f) => f.path === "notes.txt");
  assert.equal(notes.existsBefore, false);
  assert.equal(notes.backup, null);
  assert.deepEqual(listTransactions(dir).map((x) => x.id), ["x1"]);
});

test("txn preview (dryRun) writes nothing and creates no journal", async (t) => {
  const dir = tmpProject(t);
  const before = fs.readFileSync(path.join(dir, "game.rbxl"));
  const ops = opsFromDescriptors(dir, [scriptOpFor(dir, "preview")]);
  const planned = await planTransaction(dir, ops, { title: "preview" });
  assert.ok(planned.ok, JSON.stringify(planned.problems));
  assert.match(planned.plan.files[0].preview[0], /game\.rbxl/);
  assert.match(planned.plan.files[0].preview[0], /GameMain/, "preview diff names the changed script");
  assert.deepEqual(fs.readFileSync(path.join(dir, "game.rbxl")), before, "file untouched by planning");
  assert.equal(fs.existsSync(path.join(dir, ".shipdock", "transactions")), false, "no journal from a preview");
});

test("txn apply-stage failure rolls back every touched file byte-identically", async (t) => {
  const dir = tmpProject(t);
  const gameBefore = fs.readFileSync(path.join(dir, "game.rbxl"));
  fs.writeFileSync(path.join(dir, "a.txt"), "original-a");
  let calls = 0;
  const ops = [
    { kind: "write", path: "a.txt", content: "changed-a" },
    {
      kind: "place",
      path: "game.rbxl",
      mutate: async (model) => {
        calls++;
        if (calls === 2) throw new Error("simulated mid-apply failure");
        const node = findByPath(model.roots, "ServerScriptService.GameMain");
        setProp(node, "Source", { name: "Source", tag: "String", value: scriptSource(node) + "\n-- x", dirty: true });
      },
    },
  ];
  const r = await applyTransaction(dir, ops, { title: "boom" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "apply");
  assert.match(r.problems.join(" "), /simulated mid-apply failure/);
  assert.ok(r.restored.includes("a.txt"), `a.txt restored (got ${JSON.stringify(r.restored)})`);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "original-a");
  assert.deepEqual(fs.readFileSync(path.join(dir, "game.rbxl")), gameBefore, "place file byte-identical after rollback");
  assert.equal(loadTransaction(dir, r.txnId).status, "rolled-back");
});

test("txn mid-apply conflict: outsider change preserved, own writes rolled back", async (t) => {
  const dir = tmpProject(t);
  const gameBefore = fs.readFileSync(path.join(dir, "game.rbxl"));
  fs.writeFileSync(path.join(dir, "other.txt"), "other-original");
  let calls = 0;
  const ops = [
    {
      kind: "place",
      path: "game.rbxl",
      mutate: async (model) => {
        calls++;
        if (calls === 2) {
          // Simulate an external writer touching the OTHER target between
          // planning and its per-file conflict check (2nd call = apply pass).
          fs.writeFileSync(path.join(dir, "other.txt"), "outsider-edit");
        }
        const node = findByPath(model.roots, "ServerScriptService.GameMain");
        setProp(node, "Source", { name: "Source", tag: "String", value: scriptSource(node) + "\n-- y", dirty: true });
      },
    },
    { kind: "write", path: "other.txt", content: "txn-edit" },
  ];
  const r = await applyTransaction(dir, ops, { title: "conflict" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "conflict");
  assert.match(r.problems.join(" "), /other\.txt.*changed on disk during the transaction/);
  assert.equal(fs.readFileSync(path.join(dir, "other.txt"), "utf8"), "outsider-edit", "outsider change preserved (never overwritten)");
  assert.deepEqual(fs.readFileSync(path.join(dir, "game.rbxl")), gameBefore, "our earlier write rolled back");
  assert.equal(loadTransaction(dir, r.txnId).status, "rolled-back");
});

test("txn manual rollback: refuses post-commit changes, force restores + deletes created files", async (t) => {
  const dir = tmpProject(t);
  const gameBefore = fs.readFileSync(path.join(dir, "game.rbxl"));
  const srcBefore = gameMainSource(dir);
  const ops = opsFromDescriptors(dir, [scriptOpFor(dir, "v2"), { kind: "write", path: "created.txt", content: "new" }]);
  const r = await applyTransaction(dir, ops, { title: "v2" });
  assert.ok(r.ok, JSON.stringify(r.problems));
  assert.equal(gameMainSource(dir), srcBefore + "\n-- v2");

  // Outsider edits the place file AFTER commit → rollback must refuse atomically.
  fs.appendFileSync(path.join(dir, "game.rbxl"), "tamper");
  const refused = rollbackTransaction(dir, r.txnId);
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join(" "), /modified since/);
  assert.equal(fs.existsSync(path.join(dir, "created.txt")), true, "atomic refusal: nothing restored");

  const forced = rollbackTransaction(dir, r.txnId, { force: true });
  assert.ok(forced.ok, JSON.stringify(forced.problems));
  assert.deepEqual(fs.readFileSync(path.join(dir, "game.rbxl")), gameBefore, "place restored byte-identically");
  assert.equal(gameMainSource(dir), srcBefore);
  assert.equal(fs.existsSync(path.join(dir, "created.txt")), false, "created file deleted by rollback");
  assert.equal(loadTransaction(dir, r.txnId).status, "rolled-back");
  const again = rollbackTransaction(dir, r.txnId);
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
});

test("txn crash recovery: 'applying' journal restores partial writes from backups", async (t) => {
  const dir = tmpProject(t);
  const gameBefore = fs.readFileSync(path.join(dir, "game.rbxl"));
  const ops = opsFromDescriptors(dir, [scriptOpFor(dir, "v2"), { kind: "write", path: "created.txt", content: "new" }]);
  const r = await applyTransaction(dir, ops, { title: "v2" });
  assert.ok(r.ok, JSON.stringify(r.problems));
  // Simulate a crash mid-apply of a LATER transaction: rewind journal status
  // to "applying" and corrupt the place write (as a torn write would look).
  const jp = path.join(dir, ".shipdock", "transactions", `${r.txnId}.json`);
  const j = JSON.parse(fs.readFileSync(jp, "utf8"));
  j.status = "applying";
  fs.writeFileSync(jp, JSON.stringify(j, null, 2));
  fs.writeFileSync(path.join(dir, "game.rbxl"), "half-written-garbage");
  // created.txt still exists at its committed hash (not hashBefore) → recover deletes it.
  const reports = recoverTransactions(dir);
  assert.equal(reports.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, "game.rbxl")), gameBefore, "torn write restored from backup");
  assert.equal(fs.existsSync(path.join(dir, "created.txt")), false, "created file removed by recovery");
  assert.equal(loadTransaction(dir, r.txnId).status, "recovered");
  assert.equal(recoverTransactions(dir).length, 0, "second recovery is a no-op");
});

test("txn plan refusals: duplicates, cycles, unknown deps, missing targets, bad previews", async (t) => {
  const dir = tmpProject(t);
  const expectRefusal = async (ops, re) => {
    const p = await planTransaction(dir, ops);
    assert.equal(p.ok, false, `expected refusal matching ${re}`);
    assert.match(p.problems.join("\n"), re);
  };
  await expectRefusal(
    [
      { kind: "write", path: "a.txt", content: "1" },
      { kind: "write", path: "a.txt", content: "2" },
    ],
    /duplicate op/
  );
  await expectRefusal(
    [
      { kind: "write", path: "a.txt", content: "1", dependsOn: ["b.txt"] },
      { kind: "write", path: "b.txt", content: "2", dependsOn: ["a.txt"] },
    ],
    /dependency cycle/
  );
  await expectRefusal([{ kind: "write", path: "a.txt", content: "1", dependsOn: ["nope.txt"] }], /not another op/);
  await expectRefusal([{ kind: "place", path: "missing.rbxl", mutate: async () => {} }], /does not exist/);
  await expectRefusal(
    [{ kind: "place", path: "game.rbxl", mutate: async () => { throw new Error("mutate boom"); } }],
    /preview failed: mutate boom/
  );
  await expectRefusal([{ kind: "write", path: "../escape.txt", content: "x" }], /escapes the project root/);
  assert.equal(fs.existsSync(path.join(dir, ".shipdock", "transactions")), false, "refused plans write no journal");
});

test("txn dependsOn orders application (preview + journal agree)", async (t) => {
  const dir = tmpProject(t);
  const ops = [
    { kind: "write", path: "b.txt", content: "B", dependsOn: ["a.txt"] },
    { kind: "write", path: "a.txt", content: "A" },
  ];
  const planned = await planTransaction(dir, ops);
  assert.ok(planned.ok, JSON.stringify(planned.problems));
  assert.deepEqual(planned.plan.files.map((f) => f.path), ["a.txt", "b.txt"], "dependency applied first");
  const r = await applyTransaction(dir, ops);
  assert.ok(r.ok, JSON.stringify(r.problems));
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "A");
  assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8"), "B");
});

test("txn tools: dryRun previews, apply commits, list + rollback work end-to-end", async (t) => {
  const dir = tmpProject(t);
  const tools = Object.fromEntries(transactionTools({ cwd: dir }).map((x) => [x.name, x]));
  const srcBefore = gameMainSource(dir);

  const toolSrc = gameMainSource(dir) + "\n-- tool";
  const dry = await tools.txn_apply.execute({
    title: "tool demo",
    dryRun: true,
    ops: [{ ...scriptOpFor(dir, "tool") }, { kind: "write", path: "tool.txt", content: "tool" }],
  });
  assert.match(dry, /Transaction plan/);
  assert.match(dry, /nothing has been written/);
  assert.equal(gameMainSource(dir), srcBefore, "dryRun changed nothing");
  assert.equal(fs.existsSync(path.join(dir, "tool.txt")), false);

  const applied = await tools.txn_apply.execute({
    title: "tool demo",
    ops: [{ ...scriptOpFor(dir, "tool") }, { kind: "write", path: "tool.txt", content: "tool" }],
  });
  assert.match(applied, /committed/);
  assert.equal(gameMainSource(dir), toolSrc);
  assert.equal(fs.readFileSync(path.join(dir, "tool.txt"), "utf8"), "tool");
  const id = applied.match(/Transaction (x\d+) committed/)[1];

  const list = await tools.txn_list.execute({});
  assert.match(list, new RegExp(id));

  const rolled = await tools.txn_rollback.execute({ id });
  assert.match(rolled, /Rolled back/);
  assert.equal(gameMainSource(dir), srcBefore);
  assert.equal(fs.existsSync(path.join(dir, "tool.txt")), false);

  const shown = await tools.txn_show.execute({ id });
  assert.match(shown, /rolled-back/);
});
