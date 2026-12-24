// ShipDock project-intelligence tests (Phase 3, Milestone E): lexical Luau
// scanning (masking, defs/calls/enclosing attribution), the function-level
// graph, remote flow + GUI linkage, dead-code findings, impact analysis,
// and the intel_* tools. All findings are static evidence — tests assert
// evidence lines and confidences, not just presence.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeNode, setProp, linkParents } from "../src/place/model.js";
import {
  maskLuau,
  scanScriptFacts,
  buildIntelGraph,
  analyzeImpact,
  buildIntelContext,
  renderRemoteMap,
  renderGuiMap,
  renderUnused,
} from "../src/intel.js";
import { intelTools } from "../src/tools/intel.js";
import { buildTools } from "../src/tools/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");

// ------------------------------------------------------- synthetic place --

const MATHEXT = [
  "local M = {}",
  "local function localHelper(x)",
  "  return x * 2",
  "end",
  "function M.Double(x)",
  "  return localHelper(x)",
  "end",
  "M.Triple = function(x)",
  "  return x * 3",
  "end",
  "return M",
];
const ORPHAN = [
  "local M = {}",
  "function M.Haunt()",
  '  return "boo"',
  "end",
  "return M",
];
const SHOP_SERVER = [
  'local RS = game:GetService("ReplicatedStorage")',
  "local Mod = require(RS.MathExt)",
  'local BuyEvent = RS.Remotes:WaitForChild("BuyEvent")',
  'local GetPrice = RS.Remotes:WaitForChild("GetPrice")',
  "local function deadFn()",
  "  return 0",
  "end",
  "local function charge(player, amount)",
  "  local total = Mod.Double(amount)",
  "  return total",
  "end",
  "local function broadcast(message)",
  "  BuyEvent:FireAllClients(message)",
  "  RS.Remotes.GhostRemote:FireServer(message)",
  "end",
  "BuyEvent.OnServerEvent:Connect(function(player)",
  "  charge(player, 10)",
  "end)",
  "GetPrice.OnServerInvoke = function(player, id)",
  "  return Mod.Triple(id)",
  "end",
  'broadcast("boot")',
];
const SHOP_CLIENT = [
  'local RS = game:GetService("ReplicatedStorage")',
  "local Gui = script.Parent",
  'local BuyButton = Gui:WaitForChild("BuyButton")',
  'local PriceLabel = Gui:WaitForChild("PriceLabel")',
  "local Mod = require(game.ReplicatedStorage.MathExt)",
  "local function refresh()",
  '  local price = RS.Remotes:WaitForChild("GetPrice"):InvokeServer(1)',
  "  PriceLabel.Text = tostring(Mod.Triple(price))",
  "end",
  "BuyButton.MouseButton1Click:Connect(refresh)",
  'RS.Remotes:WaitForChild("BuyEvent").OnClientEvent:Connect(function(msg)',
  "  PriceLabel.Text = msg",
  "end)",
  "refresh()",
];

function el(className, name, children = [], srcLines = null) {
  const n = makeNode(className);
  setProp(n, "Name", { value: name });
  if (srcLines) setProp(n, "Source", { value: srcLines.join("\n") });
  n.children = children;
  return n;
}

function fixtureModel() {
  const roots = [
    el("ReplicatedStorage", "ReplicatedStorage", [
      el("ModuleScript", "MathExt", [], MATHEXT),
      el("ModuleScript", "Orphan", [], ORPHAN),
      el("Folder", "Remotes", [
        el("RemoteEvent", "BuyEvent"),
        el("RemoteFunction", "GetPrice"),
      ]),
    ]),
    el("ServerScriptService", "ServerScriptService", [
      el("Script", "ShopServer", [], SHOP_SERVER),
    ]),
    el("StarterGui", "StarterGui", [
      el("ScreenGui", "ShopGui", [
        el("TextButton", "BuyButton"),
        el("TextLabel", "PriceLabel"),
        el("TextButton", "CloseButton"),
        el("LocalScript", "ShopClient", [], SHOP_CLIENT),
      ]),
    ]),
  ];
  for (const r of roots) linkParents(r);
  return { roots, format: "rbxlx" };
}

const lineOf = (lines, sub) => lines.findIndex((l) => l.includes(sub)) + 1;
const ME = "ReplicatedStorage.MathExt";
const SS = "ServerScriptService.ShopServer";
const SC = "StarterGui.ShopGui.ShopClient";
const BUY = "ReplicatedStorage.Remotes.BuyEvent";
const PRICE = "ReplicatedStorage.Remotes.GetPrice";

// ---------------------------------------------------------------- masking --

test("maskLuau: blanks comments/strings, preserves layout, keeps interpolation code", () => {
  const src = [
    "-- phantom() BuyEvent:FireServer()",
    "local a = \"phantom2() Mod.Fake()\"",
    "local b = 'it\\'s a trap: ghost()'",
    "local c = [[phantom3()]]",
    "--[[ phantom4()",
    "still comment phantom5() ]]",
    "local d = `x={realCall()} y`",
    "realCall() -- trailing phantom6()",
  ].join("\n");
  const masked = maskLuau(src);
  assert.equal(masked.length, src.length, "masking preserves length (offsets align with src)");
  assert.equal(masked.split("\n").length, src.split("\n").length, "line structure preserved");
  for (const phantom of ["phantom", "phantom2", "trap", "phantom3", "phantom4", "phantom5", "phantom6"]) {
    assert.ok(!masked.includes(phantom), `${phantom} must be masked out`);
  }
  assert.ok(masked.includes("realCall()"), "interpolation code stays visible");
  assert.ok(masked.includes("realCall() --") === false, "trailing comment blanked");
});

// ---------------------------------------------------------------- scanner --

test("scanScriptFacts: defs, calls with enclosing attribution, require vars, remote ops", () => {
  const f = scanScriptFacts(SHOP_SERVER.join("\n"));
  const kinds = Object.fromEntries(f.defs.filter((d) => d.kind !== "anonymous").map((d) => [d.name, d.kind]));
  assert.equal(kinds.deadFn, "local");
  assert.equal(kinds.charge, "local");
  assert.equal(kinds.broadcast, "local");

  const modDouble = f.calls.find((c) => c.method === "Double");
  assert.ok(modDouble, "Mod.Double(amount) call recorded");
  assert.equal(modDouble.enclosing, "charge");
  assert.equal(modDouble.line, lineOf(SHOP_SERVER, "Mod.Double(amount)"));

  const rvs = Object.fromEntries(f.requireVars.map((r) => [r.varName, r.expr]));
  assert.equal(rvs.Mod, "RS.MathExt");

  const buyFire = f.remoteOps.find((o) => o.name === "BuyEvent" && o.op === "fire-to-client");
  assert.ok(buyFire, "BuyEvent FireAllClients attributed");
  assert.equal(buyFire.enclosing, "broadcast");
  assert.equal(buyFire.confidence, "high");
  assert.equal(buyFire.line, lineOf(SHOP_SERVER, "FireAllClients"));

  const ghost = f.remoteOps.find((o) => o.name === "GhostRemote");
  assert.ok(ghost, "dotted-chain op resolves the name");
  assert.equal(ghost.confidence, "medium");

  const listen = f.remoteOps.find((o) => o.name === "BuyEvent" && o.op === "listen-server");
  assert.ok(listen && listen.confidence === "high", "var-resolved listen is high confidence");

  const invokeAssign = f.remoteOps.find((o) => o.name === "GetPrice" && o.op === "listen-server");
  assert.ok(invokeAssign, "OnServerInvoke assignment detected");

  // No phantom calls: every call's text exists outside strings/comments.
  assert.ok(!f.calls.some((c) => c.text.includes("boot")), "string literal contents are not calls");
});

// ------------------------------------------------------------------ graph --

test("buildIntelGraph: requires, intra + cross-module calls, remote-op and gui-ref edges", () => {
  const g = buildIntelGraph(fixtureModel());
  const has = (from, to, kind) => g.edges.some((e) => e.from === from && e.to === to && e.kind === kind);

  assert.ok(has(SS, ME, "requires"), "ShopServer requires MathExt (via RS var)");
  assert.ok(has(SC, ME, "requires"), "ShopClient requires MathExt (direct path)");
  assert.ok(has(`${ME}#M.Double`, `${ME}#localHelper`, "calls"), "intra-script call Double→localHelper");

  const cross = g.edges.find((e) => e.from === `${SS}#charge` && e.to === `${ME}#M.Double`);
  assert.ok(cross && cross.kind === "calls-module" && cross.confidence === "medium", "charge→M.Double cross-module, medium");
  assert.equal(cross.evidence.line, lineOf(SHOP_SERVER, "Mod.Double(amount)"));

  const triple = g.edges.find((e) => e.to === `${ME}#M.Triple`);
  assert.ok(triple && triple.kind === "calls-module", "M.Triple has cross-module callers");

  assert.ok(has(SS, BUY, "remote-op"), "BuyEvent remote-op edge from ShopServer");
  assert.ok(g.edges.some((e) => e.kind === "remote-op" && e.to === PRICE && e.from === SC), "GetPrice invoked from ShopClient");

  assert.ok(has(SC, "StarterGui.ShopGui.BuyButton", "gui-ref"), "BuyButton referenced by ShopClient");
  assert.ok(has(SC, "StarterGui.ShopGui.PriceLabel", "gui-ref"), "PriceLabel referenced by ShopClient");
});

test("remote flow attribution + unresolved names", () => {
  const g = buildIntelGraph(fixtureModel());
  const flow = g.remoteFlow.get(BUY) || [];
  assert.ok(flow.some((r) => r.op === "fire-to-client" && r.fn === "broadcast" && r.script === SS), "server fires from broadcast()");
  assert.ok(flow.some((r) => r.op === "listen-server" && r.script === SS), "server listens");
  assert.ok(flow.some((r) => r.op === "listen-client" && r.script === SC), "client listens (literal chain)");
  const ghost = g.unresolvedRemoteOps.find((o) => o.name === "GhostRemote");
  assert.ok(ghost && ghost.script === SS && ghost.fn === "broadcast", "GhostRemote unresolved with attribution");
});

test("findings: dead locals, unused modules, unreferenced GUI (with caveats, not verdicts)", () => {
  const g = buildIntelGraph(fixtureModel());
  const deadNames = g.findings.deadFunctions.map((d) => `${d.script}#${d.name}`);
  assert.ok(deadNames.includes(`${SS}#deadFn`), "deadFn flagged");
  assert.ok(!deadNames.includes(`${ME}#localHelper`), "used localHelper not flagged");
  assert.ok(!deadNames.includes(`${SS}#charge`), "used charge not flagged");
  assert.ok(!deadNames.includes(`${SC}#refresh`), "refresh (connected + called) not flagged");

  const unusedPaths = g.findings.unusedModules.map((m) => m.path);
  assert.ok(unusedPaths.includes("ReplicatedStorage.Orphan"), "Orphan module flagged unused");
  assert.ok(!unusedPaths.includes(ME), "MathExt is required — not flagged");

  const unref = g.findings.unreferencedGui.map((e) => e.path);
  assert.ok(unref.includes("StarterGui.ShopGui.CloseButton"), "CloseButton unreferenced statically");
  assert.ok(!unref.includes("StarterGui.ShopGui.BuyButton"), "BuyButton referenced — not flagged");
});

// ----------------------------------------------------------------- impact --

test("analyzeImpact: dependents by depth with weakest-link confidence; counterparties via remotes", () => {
  const g = buildIntelGraph(fixtureModel());

  const fnImpact = analyzeImpact(g, [`${ME}#M.Double`], { depth: 2 });
  assert.equal(fnImpact.problems.length, 0);
  const d1 = fnImpact.impacted.filter((i) => i.depth === 1).map((i) => i.id);
  assert.ok(d1.includes(`${SS}#charge`), `depth1 includes the caller fn (got ${d1.join(", ")})`);
  const chargeNode = fnImpact.impacted.find((i) => i.id === `${SS}#charge`);
  assert.equal(chargeNode.confidence, "medium", "cross-module edge caps confidence at medium");
  assert.ok(fnImpact.impacted.some((i) => i.depth === 2 && i.id === SS), "depth2 reaches the script itself");

  const modImpact = analyzeImpact(g, [ME], { depth: 1 });
  const modD1 = modImpact.impacted.map((i) => i.id);
  assert.ok(modD1.includes(SS) && modD1.includes(SC), "module impact includes both requirers");
  assert.ok(modD1.includes(`${SS}#charge`), "module impact includes callers of its functions (seeded fn nodes)");
  assert.ok(modD1.includes(`${SC}#refresh`), "client fn calling M.Triple is direct impact of the module");
  assert.ok(!modD1.includes(`${ME}#M.Double`), "the target's own functions are seeds, not impact");

  const remoteImpact = analyzeImpact(g, ["BuyEvent"], { depth: 1 });
  const remoteD1 = remoteImpact.impacted.map((i) => i.id);
  assert.ok(remoteD1.includes(SS) && remoteD1.includes(SC), "remote impact includes both counterparties");

  const bad = analyzeImpact(g, ["NoSuchThingXYZ"], { depth: 1 });
  assert.ok(bad.problems.length === 1 && /no script, function, remote, or GUI node/.test(bad.problems[0]));
});

// --------------------------------------------------------------- context --

test("intel dossier: MathExt requiredBy lists both requirers; ShopServer ops attributed", () => {
  const g = buildIntelGraph(fixtureModel());
  const d = buildIntelContext(fixtureModel(), g, { script: ME });
  assert.equal(d.mode, "script");
  assert.ok(d.dossier.requiredBy.includes(SS) && d.dossier.requiredBy.includes(SC));
  assert.ok(d.dossier.functions.some((f) => f.name === "M.Double"));
  const ss = buildIntelContext(fixtureModel(), g, { script: SS });
  assert.ok(ss.dossier.remoteOps.some((o) => o.name === "BuyEvent" && o.fn === "broadcast" && o.op === "fire-to-client"));
  assert.ok(ss.dossier.functions.some((f) => f.name === "deadFn"));
});

// -------------------------------------------------------------- renderers --

test("renderers surface attribution, unresolved ops, and caveats", () => {
  const g = buildIntelGraph(fixtureModel());
  const remoteText = renderRemoteMap(g, BUY);
  assert.match(remoteText, /broadcast/);
  const allRemote = renderRemoteMap(g);
  assert.match(allRemote, /GhostRemote/);
  assert.match(allRemote, /Unresolved ops/);
  const guiText = renderGuiMap(g);
  assert.match(guiText, /BuyButton/);
  assert.match(guiText, /ShopClient/);
  assert.match(guiText, /CloseButton/);
  const unusedText = renderUnused(g);
  assert.match(unusedText, /Orphan/);
  assert.match(unusedText, /deadFn/);
  assert.match(unusedText, /NOT proof/);
});

// ------------------------------------------------------------------ tools --

test("tools execute against a real fixture file (game2) and are registered", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-intel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(FIX, "game2.rbxlx"), path.join(dir, "game2.rbxlx"));
  const tools = intelTools({ cwd: dir });
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));

  const fns = await byName.intel_functions.execute({ path: "game2.rbxlx" });
  assert.match(fns, /InventoryModule/, "function inventory lists the module's functions");
  assert.match(fns, /M:Add|M\.Add/, "colon/table defs are inventoried");

  const imp = await byName.intel_impact.execute({ path: "game2.rbxlx", targets: ["ReplicatedStorage.InventoryModule"] });
  assert.match(imp, /Impact analysis/);

  const ctx = await byName.intel_context.execute({ path: "game2.rbxlx", query: "inventory" });
  assert.match(ctx, /Inventory/);

  const noCtx = await byName.intel_context.execute({ path: "game2.rbxlx" });
  assert.match(noCtx, /^ERROR:/);

  const built = await buildTools({ cfg: {}, cwd: dir, bridgeServer: undefined });
  for (const n of ["intel_functions", "intel_impact", "intel_remote_map", "intel_gui_map", "intel_unused", "intel_context"]) {
    assert.ok(built.tools.some((x) => x.name === n), `${n} registered via buildTools`);
  }
});
