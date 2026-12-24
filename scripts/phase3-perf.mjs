// Phase 3 Milestone G (Production Verification): performance sanity probe.
// Re-runnable:  node scripts/phase3-perf.mjs
// Report-only (no assertions): times binary parse/build round-trips on the
// shipped fixtures (largest first), the static index build, and the intel
// graph build. Numbers are environment-relative; the point is regression
// visibility across sessions, not absolute thresholds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parsePlaceFile, buildPlaceFile } from "../cli/src/place/build.js";
import { buildPlaceIndex } from "../cli/src/place/index.js";
import { buildIntelGraph } from "../cli/src/intel.js";
import { walkAll } from "../cli/src/place/model.js";

const FIX = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "cli", "test", "fixtures");
const files = ["rich.rbxl", "game2.rbxl", "game2.rbxlx", "game.rbxl", "content.rbxl", "rotations.rbxl", "Turret.rbxm"]
  .map((f) => path.join(FIX, f))
  .filter((f) => fs.existsSync(f));

const ms = (t0) => Math.round((performance.now() - t0) * 10) / 10;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-perf-"));

function countInstances(model) {
  let n = 0;
  walkAll(model.roots || [], () => { n++; });
  return n;
}

console.log(`Phase 3 perf probe — ${process.version}, ${os.platform()}/${os.arch()}, ${os.cpus().length} cores`);
for (const f of files) {
  const name = path.basename(f);
  const size = fs.statSync(f).size;
  let t0 = performance.now();
  const model = parsePlaceFile(f);
  const tParse = ms(t0);
  const inst = countInstances(model);

  t0 = performance.now();
  const out = path.join(tmp, name + ".out.rbxl");
  const built = await buildPlaceFile(model, out, { compression: "lz4" });
  const tBuild = ms(t0);
  const okBuilt = built && built.ok !== false;

  t0 = performance.now();
  const model2 = parsePlaceFile(out);
  const tReparse = ms(t0);
  const inst2 = countInstances(model2);
  console.log(`${name} (${size}B, ${inst} inst): parse ${tParse}ms | build-lz4 ${tBuild}ms (ok=${okBuilt}) | reparse ${tReparse}ms | inst ${inst}->${inst2}`);
}

// Static index + intel graph on the richest fixture.
const g2 = path.join(FIX, "game2.rbxlx");
const model = parsePlaceFile(g2);
let t0 = performance.now();
const index = buildPlaceIndex(model, { sourceLabel: "game2.rbxlx" });
console.log(`buildPlaceIndex(game2.rbxlx): ${ms(t0)}ms | scripts=${index.scripts?.length ?? "?"} remotes=${index.remotes?.length ?? "?"}`);
t0 = performance.now();
const graph = buildIntelGraph(model, { sourceLabel: "game2.rbxlx" });
const edgeCount = graph.edges ? graph.edges.length : (graph.nodes ? Object.keys(graph.nodes).length : "?");
console.log(`buildIntelGraph(game2.rbxlx): ${ms(t0)}ms | edges/nodes=${edgeCount}`);
console.log("done.");
