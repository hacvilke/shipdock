// Phase 5 Milestone B — adversarial/functional regression tests.
//
// These tests pin SAFE contracts discovered while probing (graceful errors,
// validation, truncation, abort semantics). Behaviours that are currently
// vulnerable (symlink escape A-01, luau_analyze injection A-02, CDATA entity
// decoding, corrupt-tasks crash, ...) are documented with reproductions in
// PHASE5_TEST_REPORT.md and scripts/phase5b-probes.mjs — they are NOT pinned
// here, so Milestone G fixes can land tests that assert the fixed behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { projectTools } from "../src/tools/project.js";
import { placeTools } from "../src/tools/place.js";
import { parsePlaceFile, parsePlaceBuffer, xmlShapedCopy } from "../src/place/build.js";
import { parsePlaceBinary } from "../src/place/binary.js";
import { serializePlaceBinary } from "../src/place/binary-write.js";
import { parsePlaceXml, serializePlaceXml } from "../src/place/xml.js";
import { makeNode, setProp, linkParents, findByPath, isScript, walkAll } from "../src/place/model.js";
import { fetchUrl } from "../src/tools/web.js";
import { loadTasks } from "../src/tasks.js";
import { loadSyncState } from "../src/sync.js";
import { validateToolArgs } from "../src/toolrun.js";
import { buildTools } from "../src/tools/index.js";
import { runAgent } from "../src/agent.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "shipdock.js");

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const byName = (tools) => new Map(tools.map((tool) => [tool.name, tool]));

// ------------------------------------------------------------- path guards -
test("adversarial: lexical traversal and absolute paths stay blocked (project tools)", async (t) => {
  const dir = tmpDir(t, "p5b-test-");
  const proj = path.join(dir, "proj");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(proj);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  const tools = byName(projectTools({ cwd: proj }));
  await assert.rejects(() => tools.get("project_read").execute({ path: "../outside/secret.txt" }), /escapes the project root/);
  await assert.rejects(() => tools.get("project_read").execute({ path: path.join(outside, "secret.txt") }), /escapes the project root/);
  await assert.rejects(
    () => tools.get("project_write").execute({ path: "../outside/pwned.txt", content: "x" }),
    /escapes the project root/
  );
  assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false);
});

// ------------------------------------------------------------ binary fuzz -
test("adversarial: truncated binary places throw clean errors (never hang/crash)", () => {
  const full = fs.readFileSync(path.join(FIX, "game.rbxl"));
  for (const len of [0, 10, 32, 100, 251, 502, 1000, 1506]) {
    assert.throws(() => parsePlaceBinary(full.subarray(0, len)), Error, `truncation at ${len}B must throw`);
  }
  assert.doesNotThrow(() => parsePlaceBinary(full));
});

test("adversarial: inflated binary chunk length throws instead of returning garbage", () => {
  const mutated = Buffer.from(fs.readFileSync(path.join(FIX, "game.rbxl")));
  // First chunk header at offset 32: 4B name + u32 compressedLen @36 + u32 plainLen @40.
  mutated.writeUInt32LE(0xffffffff, 40);
  assert.throws(() => parsePlaceBinary(mutated), Error);
});

// -------------------------------------------------------------- XML depth -
test("adversarial: deeply nested XML throws a catchable error; moderate depth parses", () => {
  const nest = (depth) =>
    `<roblox version="4">${"<Item class=\"Folder\">".repeat(depth)}${"</Item>".repeat(depth)}</roblox>`;
  const shallow = parsePlaceBuffer(Buffer.from(nest(100), "utf8"));
  let instances = 0;
  walkAll(shallow.roots, () => instances++);
  assert.equal(instances, 100);
  assert.throws(() => parsePlaceBuffer(Buffer.from(nest(20000), "utf8")), Error);
});

// ------------------------------------------------------- serializer nasty -
const XML_EXACT_STRINGS = [
  ["cdata-terminator", 'local s = "]]>" -- terminator\nprint(s)'],
  ["closing-tag", 'x = "</ProtectedString><evil/>"'],
  ["xml-metachars", `a & b < c > d "q" 'apos'`],
  ["comment-cdata", "<!-- c --> <![CDATA[nested]]>"],
  ["unicode", "héllo ✓ 😀 e\u0301 \u2028sep\ttab\r\nCRLF"],
  ["empty", ""],
  ["triple-terminator", "]]>]]>]]>"],
];
test("adversarial: XML round-trip preserves hostile script text exactly", () => {
  for (const [label, nasty] of XML_EXACT_STRINGS) {
    const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
    const node = findByPath(model.roots, "ServerScriptService.GameMain");
    setProp(node, "Source", { name: "Source", tag: "ProtectedString", value: nasty, dirty: true });
    const back = findByPath(parsePlaceXml(serializePlaceXml(model)).roots, "ServerScriptService.GameMain");
    assert.equal(back.properties.get("Source").value, nasty, `XML round-trip must be exact for ${label}`);
  }
});

const BIN_EXACT_STRINGS = [
  ["entity-literals", 'local a = "&amp;" local b = "&lt;tag&gt;"'],
  ["cdata-terminator", 'local s = "]]>"'],
  ["nul-char", "nul\u0000char"],
  ["unicode", "héllo ✓ 😀"],
];
test("adversarial: binary round-trip preserves hostile strings exactly", () => {
  for (const [label, nasty] of BIN_EXACT_STRINGS) {
    const model = parsePlaceFile(path.join(FIX, "game.rbxl"));
    const node = findByPath(model.roots, "ServerScriptService.GameMain");
    setProp(node, "Source", { name: "Source", tag: "String", value: nasty, binaryType: 0x01, dirty: true });
    const back = findByPath(
      parsePlaceBinary(serializePlaceBinary(model, { compression: "lz4" })).roots,
      "ServerScriptService.GameMain"
    );
    assert.equal(back.properties.get("Source").value, nasty, `binary round-trip must be exact for ${label}`);
  }
});

test("adversarial: fixture serializers are second-generation idempotent and preserve scripts", () => {
  const fixtures = ["game.rbxlx", "game.rbxl", "game2.rbxlx", "game2.rbxl", "Turret.rbxmx", "Turret.rbxm", "rich.rbxl", "rotations.rbxl", "content.rbxl"];
  const scriptsOf = (model) => {
    const map = {};
    walkAll(model.roots, (node, p) => { if (isScript(node)) map[p] = node.properties.get("Source")?.value ?? null; });
    return map;
  };
  for (const f of fixtures) {
    const model = parsePlaceFile(path.join(FIX, f));
    const xml1 = serializePlaceXml(model);
    const xml2 = serializePlaceXml(parsePlaceXml(xml1));
    assert.equal(xml1, xml2, `${f}: XML second generation must be byte-identical`);
    const bin1 = serializePlaceBinary(model, { compression: "lz4" });
    const bin2 = serializePlaceBinary(parsePlaceBinary(bin1), { compression: "lz4" });
    assert.ok(bin1.equals(bin2), `${f}: binary second generation must be byte-identical`);
    assert.deepEqual(scriptsOf(parsePlaceXml(xml1)), scriptsOf(model), `${f}: XML round-trip must preserve script sources`);
    assert.deepEqual(scriptsOf(parsePlaceBinary(bin1)), scriptsOf(model), `${f}: binary round-trip must preserve script sources`);
  }
});

// Seeded random-model battery: deterministic (mulberry32, seed 20261221).
// Props are class-uniform (real places are; the binary format is per-class
// columns). XML leg goes through the production xmlShapedCopy conversion.
test("adversarial: seeded random-model battery round-trips (60 models, bin+xml)", () => {
  const mulberry32 = (seed) => () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const rnd = mulberry32(20261221);
  const classes = ["Folder", "Part", "Script", "ModuleScript", "StringValue", "IntValue"];
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const normVal = (v) => {
    if (v === "true") return true;
    if (v === "false") return false;
    if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return String(Number(v));
    return v;
  };
  const stable = (v) => {
    v = normVal(v);
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k.toLowerCase())}:${stable(v[k])}`).join(",")}}`;
  };
  const TAG_ALIASES = { int32: "int", float64: "double", float32: "float", protectedstring: "string" };
  const normTag = (tag) => TAG_ALIASES[String(tag).toLowerCase()] || String(tag).toLowerCase();
  const canon = (node) => ({
    className: node.className,
    name: node.name,
    props: [...node.properties.entries()]
      .filter(([k]) => k !== "Name")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, r]) => [k, normTag(r.tag), stable(r.value)]),
    children: node.children.map(canon),
  });

  for (let iter = 0; iter < 60; iter++) {
    const classProps = {};
    for (const c of classes) {
      const set = [];
      if (rnd() < 0.7) set.push("pStr");
      if (rnd() < 0.6) set.push("pInt");
      if (rnd() < 0.6) set.push("pFlt");
      if (rnd() < 0.5) set.push("pBool");
      if (rnd() < 0.5) set.push("pVec");
      classProps[c] = set;
    }
    const fillProps = (node) => {
      const P = (name, tag, value, binaryType) => setProp(node, name, { name, tag, value, binaryType, dirty: true });
      P("Name", "String", node.name, 0x01);
      for (const p of classProps[node.className] || []) {
        if (p === "pStr") P("pStr", "String", `v${Math.floor(rnd() * 1e6)}é✓`, 0x01);
        else if (p === "pInt") P("pInt", "Int32", Math.floor(rnd() * 2000000) - 1000000, 0x03);
        else if (p === "pFlt") P("pFlt", "Float64", Math.floor(rnd() * 2000) / 8 - 125, 0x05);
        else if (p === "pBool") P("pBool", "Bool", rnd() < 0.5, 0x02);
        else if (p === "pVec") P("pVec", "Vector3", { x: Math.floor(rnd() * 100) / 4, y: -Math.floor(rnd() * 100) / 4, z: 0 }, 0x0e);
      }
      if (isScript(node)) P("Source", "String", `return ${Math.floor(rnd() * 999)}\n`, 0x01);
    };
    const root = makeNode(pick(classes));
    root.name = `R${iter}`;
    fillProps(root);
    const nKids = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < nKids; i++) {
      const kid = makeNode(pick(classes));
      kid.name = `K${i}`;
      fillProps(kid);
      root.children.push(kid);
    }
    linkParents(root);
    const model = { format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] };
    const want = stable(canon(root));
    const binBack = parsePlaceBinary(serializePlaceBinary(model, { compression: "lz4" }));
    assert.equal(stable(canon(binBack.roots[0])), want, `iter ${iter}: binary round-trip must preserve the model`);
    const xmlBack = parsePlaceXml(serializePlaceXml(xmlShapedCopy(model)));
    assert.equal(stable(canon(xmlBack.roots[0])), want, `iter ${iter}: XML round-trip must preserve the model`);
  }
});

// ---------------------------------------------------------------- CLI fuzz -
function runCli(t, args) {
  const home = tmpDir(t, "p5b-home-");
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NO_COLOR: "1" },
    timeout: 20000,
    encoding: "utf8",
    input: "",
  });
  return { status: result.status, stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

test("adversarial: CLI invalid invocations exit nonzero with clean errors (no stack traces)", (t) => {
  for (const args of [["frobnicate"], ["--bogus-flag"], ["build"], ["credentials", "get"], ["inspect", "/nonexistent/nope.rbxlx"]]) {
    const r = runCli(t, args);
    assert.equal(r.status, 1, `${JSON.stringify(args)} must exit 1 (stderr: ${r.stderr.slice(0, 120)})`);
    assert.ok(!/\n\s+at\s+\S+/.test(r.stderr + r.stdout), `${JSON.stringify(args)} must not print a stack trace`);
    assert.ok((r.stderr + r.stdout).trim().length > 0, `${JSON.stringify(args)} must explain the failure`);
  }
});

test("adversarial: CLI --version and --help succeed", (t) => {
  const version = runCli(t, ["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout, /shipdock \d+\.\d+\.\d+/);
  const help = runCli(t, ["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ShipDock/);
});

// ------------------------------------------------------------ agent abuse -
const echoToolDef = {
  name: "echo",
  description: "echo",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  execute: async (args) => `echoed: ${args.text}`,
};
const agentIo = (extra = {}) => ({ shouldAbort: () => false, approve: () => true, onText: () => {}, onError: () => {}, ...extra });

test("adversarial: wrong-typed tool args are rejected by validation and never execute", async () => {
  let executions = 0;
  const tools = [{ ...echoToolDef, execute: async (a) => { executions++; return `echoed: ${a.text}`; } }];
  const toolResultsSeen = [];
  let turn = 0;
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c1", name: "echo", input: { text: 12345 } }], usage: {} };
      toolResultsSeen.push(...params.messages.filter((m) => m.role === "tool").map((m) => m.result));
      return { text: "done", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent({ maxIterations: 4 }, provider, [], "s", tools, agentIo());
  assert.equal(out.ok, true);
  assert.equal(executions, 0, "invalid-args call must not execute");
  assert.match(toolResultsSeen[0] || "", /ERROR: invalid arguments/);
});

test("adversarial: unknown tool call becomes a clean ERROR and the loop continues", async () => {
  const toolResultsSeen = [];
  let turn = 0;
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c1", name: "nope_tool_xyz", input: {} }], usage: {} };
      toolResultsSeen.push(...params.messages.filter((m) => m.role === "tool").map((m) => m.result));
      return { text: "final", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent({ maxIterations: 4 }, provider, [], "s", [echoToolDef], agentIo());
  assert.equal(out.ok, true);
  assert.match(toolResultsSeen[0] || "", /ERROR: unknown tool 'nope_tool_xyz'/);
});

test("adversarial: repeated failing tool calls stop at the iteration limit", async () => {
  let executions = 0;
  const tools = [{
    name: "boom", description: "always fails",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => { executions++; throw new Error("kaboom"); },
  }];
  const provider = {
    chatStream: async () => ({ text: "", toolCalls: [{ id: "c", name: "boom", input: {} }], usage: {} }),
  };
  const errors = [];
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", tools, agentIo({ onError: (m) => errors.push(m) }));
  assert.equal(out.limit, true);
  assert.ok(executions >= 1 && executions <= 3, `executions=${executions} must be bounded by maxIterations`);
  assert.match(errors[0] || "", /safety limit/);
});

test("adversarial: abort between turns stops the agent promptly", async () => {
  let providerCalls = 0;
  let aborted = false;
  const provider = {
    chatStream: async () => {
      providerCalls++;
      return providerCalls === 1
        ? { text: "", toolCalls: [{ id: "c", name: "echo", input: { text: "x" } }], usage: {} }
        : { text: "late", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent(
    { maxIterations: 5 }, provider, [], "s", [echoToolDef],
    agentIo({ shouldAbort: () => aborted, onToolEnd: () => { aborted = true; } })
  );
  assert.equal(out.aborted, true);
  assert.equal(providerCalls, 1);
});

test("adversarial: huge tool results are truncated before entering history", async () => {
  const tools = [{ ...echoToolDef, execute: async () => "y".repeat(1_000_000) }];
  let seenLength = -1;
  let turn = 0;
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c", name: "echo", input: { text: "x" } }], usage: {} };
      seenLength = params.messages.find((m) => m.role === "tool")?.result?.length ?? -1;
      return { text: "done", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", tools, agentIo());
  assert.equal(out.ok, true);
  assert.ok(seenLength > 0 && seenLength < 20000, `tool result in history must be truncated (got ${seenLength} chars)`);
});

// --------------------------------------------------------------- url_fetch -
test("adversarial: url_fetch returns small bodies and rejects oversized ones", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("hello small body", { headers: { "content-type": "text/plain" } });
    // 93.184.216.34 is a public IP literal: passes the SSRF guard without DNS.
    assert.equal(await fetchUrl("http://93.184.216.34/small.txt"), "hello small body");
    globalThis.fetch = async () => new Response("x".repeat(2_000_000), { headers: { "content-type": "text/plain" } });
    await assert.rejects(() => fetchUrl("http://93.184.216.34/big.txt"), /too large/i);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --------------------------------------------------------- corrupt stores -
test("adversarial: corrupt tasks/sync journals load leniently (never throw)", (t) => {
  const dir = tmpDir(t, "p5b-corrupt-");
  fs.mkdirSync(path.join(dir, ".shipdock", "sync"), { recursive: true });
  for (const content of ["", "not json {{", '{"tasks":', '{"tasks":{}}', '{"other":1}']) {
    fs.writeFileSync(path.join(dir, ".shipdock", "tasks.json"), content);
    assert.deepEqual(loadTasks(dir), [], `tasks content ${JSON.stringify(content)} must load as []`);
  }
  fs.writeFileSync(path.join(dir, ".shipdock", "tasks.json"), '{"tasks":[null,42]}');
  assert.ok(Array.isArray(loadTasks(dir)), "junk task entries must not make the loader throw");
  fs.writeFileSync(path.join(dir, ".shipdock", "sync", "game.rbxlx.json"), "{[bad");
  assert.equal(loadSyncState(dir, "game.rbxlx"), null);
});

// ------------------------------------------------------- validation sweep -
test("adversarial: validateToolArgs rejects wrong types for every declared typed property", async (t) => {
  const dir = tmpDir(t, "p5b-tools-");
  const built = await buildTools({ cfg: {}, cwd: dir, bridgeServer: undefined });
  const tools = Array.isArray(built) ? built : built.tools;
  assert.ok(Array.isArray(tools) && tools.length >= 40, "expected the core tool registry");
  const wrongs = { string: 42, integer: "not-a-number", number: "x", boolean: "yes", array: "nope", object: [1, 2] };
  let checked = 0;
  const leaks = [];
  for (const tool of tools) {
    for (const [key, spec] of Object.entries(tool.inputSchema?.properties || {})) {
      if (!spec || typeof spec !== "object" || !wrongs[spec.type]) continue;
      checked++;
      if (validateToolArgs(tool, { [key]: wrongs[spec.type] }).ok) leaks.push(`${tool.name}.${key}(${spec.type})`);
    }
  }
  assert.ok(checked >= 50, `sweep must cover a meaningful number of declared props (checked ${checked})`);
  assert.deepEqual(leaks, []);
});

// ------------------------------------------------------------- permissions -
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("adversarial: unreadable project file surfaces a permission error", async (t) => {
  if (isRoot) { t.skip("chmod 000 is ineffective as root"); return; }
  const dir = tmpDir(t, "p5b-perm-");
  const file = path.join(dir, "noperm.txt");
  fs.writeFileSync(file, "secret\n");
  fs.chmodSync(file, 0o000);
  // Restore is best-effort: the tmpDir cleanup hook may run first and remove the tree.
  t.after(() => { try { fs.chmodSync(file, 0o644); } catch { /* already cleaned up */ } });
  const tools = byName(projectTools({ cwd: dir }));
  await assert.rejects(() => tools.get("project_read").execute({ path: "noperm.txt" }), /EACCES|permission denied/i);
});

test("adversarial: writing a script into a read-only place file fails without corrupting it", async (t) => {
  if (isRoot) { t.skip("chmod 444 is ineffective as root"); return; }
  const dir = tmpDir(t, "p5b-ro-");
  const file = path.join(dir, "ro.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), file);
  const before = fs.readFileSync(file);
  fs.chmodSync(file, 0o444);
  t.after(() => { try { fs.chmodSync(file, 0o644); } catch { /* already cleaned up */ } });
  const tools = byName(placeTools({ cwd: dir }));
  await assert.rejects(() =>
    tools.get("place_write_script").execute({ path: "ro.rbxlx", instance: "ServerScriptService.GameMain", source: "-- x\n" })
  );
  assert.ok(fs.readFileSync(file).equals(before), "failed write must leave the place file byte-identical");
});
