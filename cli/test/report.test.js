// Stage 3: evidence-based inspection reports. Guards the rules that the
// report always has the same 12 sections in order, classifications come
// from the Verified/Inferred/Potential/Unknown vocabulary only, a feature
// is never reported missing from name absence, and an undecoded binary
// still yields a useful (honest) partial report.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parsePlaceFile } from "../src/place/build.js";
import { buildPlaceIndex } from "../src/place/index.js";
import {
  buildInspectionReport,
  buildPartialReport,
  renderInspectionText,
  REPORT_SECTIONS,
  REPORT_SECTION_IDS,
} from "../src/place/report.js";
import { placeTools } from "../src/tools/place.js";
import { visibleWidth } from "../src/tui/table.js";
import { findZstdBin } from "../src/place/binary.js";
import { serializePlaceBinary } from "../src/place/binary-write.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");
const by = (list, n) => list.find((x) => x.name === n);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

function synthIndex(over = {}) {
  const base = {
    format: "xml",
    sourceLabel: "synthetic.rbxlx",
    evidenceNote: "All relationships are STATIC (literal code/file analysis) unless marked runtime-confirmed via a Studio overlay.",
    counts: { instances: 3, scripts: 1, remotes: 0, systems: 0, relationships: 0, byClass: { Part: 2, Folder: 1 } },
    roots: [{ name: "Workspace", className: "Workspace" }],
    scripts: [{
      path: "ServerScriptService.Main", className: "Script", name: "Main",
      parentPath: "ServerScriptService", lines: 10, chars: 200, hash: "x",
      disabled: false, executionContext: "server",
      requires: [], remotesUsed: [], dataStores: [], createsRemote: [], creates: [],
      playerService: false, httpService: false, servicesUsed: [], remoteOps: [],
      instanceRefs: [], connects: 0, evidence: "static",
    }],
    remotes: [], uiRoots: [], ui: [], relationships: [], systems: [], warnings: [],
  };
  return { ...base, ...over, counts: { ...base.counts, ...(over.counts || {}) } };
}
const matrixRow = (report, prefix) =>
  report.sections.find((s) => s.id === "features").matrix.find((m) => m.capability.startsWith(prefix));

test("report: fixture place yields the fixed 12 sections in order, classified", () => {
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  const index = buildPlaceIndex(model, { sourceLabel: "game.rbxlx" });
  const report = buildInspectionReport(index, { sourceLabel: "game.rbxlx", format: model.format });
  assert.deepEqual(report.sections.map((s) => s.id), REPORT_SECTION_IDS);
  assert.equal(report.sections.length, 12);
  for (const s of report.sections) assert.match(s.title, /\S/);
  const text = renderInspectionText(report);
  // section headings appear numbered, in order
  let last = -1;
  for (let i = 1; i <= 12; i++) {
    const at = text.indexOf(`## ${i}.`);
    assert.ok(at > last, `section ${i} present in order`);
    last = at;
  }
  // markdown tables for structured sections (TUI renders them as boxes)
  assert.match(text, /\| Class \| Count \|/);
  assert.match(text, /\| Capability \| Classification \|/);
  // backwards-compatible content: script paths the old index text showed
  assert.ok(text.includes("ServerScriptService.GameMain"));
  assert.ok(text.includes("ReplicatedStorage.Shared.Config"));
});

test("report: feature matrix never claims absence — AI stays Unknown with reasons", () => {
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  const index = buildPlaceIndex(model, { sourceLabel: "game.rbxlx" });
  const report = buildInspectionReport(index, { sourceLabel: "game.rbxlx", format: model.format });
  const ai = matrixRow(report, "AI / enemies");
  assert.equal(ai.classification, "Unknown");
  assert.match(ai.basis, /NOT ruled out/);
  // vocabulary discipline across the whole matrix: only the four
  // classifications, and every Unknown basis carries an explicit
  // non-conclusion (absence of a signal is never stated as absence of a feature)
  for (const m of report.sections.find((s) => s.id === "features").matrix) {
    assert.ok(["Verified", "Inferred", "Potential", "Unknown"].includes(m.classification), m.capability);
    if (m.classification === "Unknown") {
      assert.match(m.basis, /not determined|NOT ruled out|may (still|be|load)/i, `Unknown row explains itself: ${m.capability} -> ${m.basis}`);
    }
  }
  assert.ok(!/\| (Missing|None|Absent) \|/.test(renderInspectionText(report)), "no Missing/None/Absent conclusions rendered");
  // persistence is Verified from the literal, with path + method
  const persist = matrixRow(report, "Persistence");
  assert.equal(persist.classification, "Verified");
  assert.match(persist.basis, /PlayerData_v1/);
  assert.match(persist.basis, /ServerScriptService\.GameMain/);
  assert.match(persist.basis, /GetDataStore literal/);
});

test("probes: name hints are Potential, service literals Verified, rigs Inferred", () => {
  // Enemy-named script + a Humanoid rig → Potential (names are not behavior)
  let idx = synthIndex({ counts: { byClass: { Part: 1, Humanoid: 1 } } });
  idx.scripts[0].path = "ServerScriptService.EnemySpawner";
  idx.scripts[0].name = "EnemySpawner";
  let ai = matrixRow(buildInspectionReport(idx), "AI / enemies");
  assert.equal(ai.classification, "Potential");
  assert.match(ai.basis, /EnemySpawner/);

  // PathfindingService literal → Verified
  idx = synthIndex();
  idx.scripts[0].servicesUsed = ["PathfindingService"];
  ai = matrixRow(buildInspectionReport(idx), "AI / enemies");
  assert.equal(ai.classification, "Verified");
  assert.match(ai.basis, /PathfindingService/);

  // Humanoid rigs, no AI signals → Inferred, explicitly undetermined control
  idx = synthIndex({ counts: { byClass: { Humanoid: 2 } } });
  ai = matrixRow(buildInspectionReport(idx), "AI / enemies");
  assert.equal(ai.classification, "Inferred");
  assert.match(ai.basis, /not determined/);

  // Token equality: "Available" must not match the "ai" token
  idx = synthIndex({ counts: { byClass: { Humanoid: 1 } } });
  idx.scripts[0].path = "ServerScriptService.AvailableSounds";
  idx.scripts[0].name = "AvailableSounds";
  ai = matrixRow(buildInspectionReport(idx), "AI / enemies");
  assert.equal(ai.classification, "Inferred", "AvailableSounds is not an AI hint");
});

test("report: empty index still renders all 12 sections with explicit Unknowns", () => {
  const idx = synthIndex({
    counts: { instances: 0, scripts: 0, remotes: 0, systems: 0, relationships: 0, byClass: {} },
    roots: [], scripts: [],
  });
  const report = buildInspectionReport(idx);
  assert.deepEqual(report.sections.map((s) => s.id), REPORT_SECTION_IDS);
  const text = renderInspectionText(report);
  assert.match(text, /0 script instances in the decoded file/);
  assert.match(text, /## 5\. Systems detected — Unknown/);
  assert.match(text, /No warnings from ShipDock's static rules/);
  for (const m of report.sections.find((s) => s.id === "features").matrix) {
    assert.equal(m.classification, "Unknown", m.capability);
  }
});

test("partial report: undecoded binary is honest and still structured", () => {
  const inv = {
    format: "binary", version: 3, classCount: 42, instanceCount: 37000,
    chunks: [
      { name: "META", compression: "none" }, { name: "INST", compression: "zstd" },
      { name: "PROP", compression: "zstd" }, { name: "END", compression: "none" },
    ],
    zstdChunks: 2, lz4Chunks: 0, truncated: false,
  };
  const report = buildPartialReport(inv, { sourceLabel: "game.rbxl" });
  assert.equal(report.decoded, false);
  assert.deepEqual(report.sections.map((s) => s.id), REPORT_SECTION_IDS);
  const text = renderInspectionText(report);
  assert.match(text, /NOT decoded/);
  assert.match(text, /37000/);
  assert.match(text, /zstd/);
  assert.match(text, /re-save as \.rbxlx/);
  for (const m of report.sections.find((s) => s.id === "features").table.rows) {
    assert.equal(m[1], "Unknown", m[0]);
  }
  const box = strip(renderInspectionText(report, { tableStyle: "box", width: 80 }));
  assert.match(box, /┌/);
  for (const l of box.split("\n")) assert.ok(visibleWidth(l) <= 80, `box fits 80: ${l}`);
});

test("render: box style fits width; single-section render; bad section named", () => {
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  const index = buildPlaceIndex(model, { sourceLabel: "game.rbxlx" });
  const report = buildInspectionReport(index, { sourceLabel: "game.rbxlx", format: model.format });
  const box = strip(renderInspectionText(report, { tableStyle: "box", width: 80 }));
  assert.match(box, /┌/);
  for (const l of box.split("\n")) assert.ok(visibleWidth(l) <= 80, `fits: ${l}`);
  const only = renderInspectionText(report, { section: "features" });
  assert.match(only, /## 9\. Feature evidence matrix/);
  assert.ok(!only.includes("## 4."), "only the requested section");
  assert.match(renderInspectionText(report, { section: "bogus" }), /Unknown section "bogus"/);
});

test("tool place_inspect: returns the report; section param; runtime marker kept", async () => {
  const pt = placeTools({ cwd: FIX });
  const full = await by(pt, "place_inspect").execute({ path: "game.rbxlx" });
  assert.match(full, /## 1\. Source & format/);
  assert.match(full, /PlayerData_v1/);
  assert.match(full, /## 9\. Feature evidence matrix/);
  const s9 = await by(pt, "place_inspect").execute({ path: "game.rbxlx", section: "9" });
  assert.match(s9, /## 9\./);
  assert.ok(!s9.includes("## 4. Scripts inventory"), "section render is section-only");
  const bad = await by(pt, "place_inspect").execute({ path: "game.rbxlx", section: "bogus" });
  assert.match(bad, /Unknown section/);

  await by(pt, "place_import_runtime").execute({
    path: "game2.rbxlx",
    observations: [{ path: "StarterGui.ShopGui", className: "ScreenGui", name: "ShopGui", visible: true }],
  });
  const rt = await by(pt, "place_inspect").execute({ path: "game2.rbxlx", runtime: true });
  assert.match(rt, /runtime-confirmed/);
});

test("tool place_inspect: ZSTD file without a decoder returns a partial report (not a throw)", { skip: !findZstdBin() ? "zstd CLI needed to build the fixture" : false }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-report-"));
  try {
    const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
    fs.writeFileSync(path.join(tmp, "game-zstd.rbxl"), serializePlaceBinary(model, { compression: "zstd" }));
    const child = path.join(tmp, "child.mjs");
    const placeToolsUrl = new URL("../src/tools/place.js", import.meta.url).href;
    fs.writeFileSync(child, `
      import { placeTools } from ${JSON.stringify(placeToolsUrl)};
      const tools = placeTools({ cwd: ${JSON.stringify(tmp)} });
      const t = tools.find((x) => x.name === "place_inspect");
      console.log(await t.execute({ path: "game-zstd.rbxl" }));
    `);
    const out = execFileSync(process.execPath, [child], {
      encoding: "utf8",
      env: { ...process.env, SHIPDOCK_ZSTD_BIN: "/definitely/missing/zstd" },
    });
    assert.match(out, /## 1\. Source & format/);
    assert.match(out, /NOT decoded/);
    assert.match(out, /## 11\. Unknowns & limits/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
