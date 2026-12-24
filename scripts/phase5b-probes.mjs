// Phase 5 Milestone B evidence probes (preserved evidence; fake secrets
// only, disposable tmp fixtures). Re-run: node scripts/phase5b-probes.mjs
// B1 symlink escape across every safeJoin tool · B2 luau_analyze shell
// injection · B3 parser depth + fuzz batteries · B4 url_fetch buffering
// B5 serializer round-trip batteries · B6 CLI argument fuzzing
// B7 agent/toolrun adversarial cases · B8 corrupt stores/permissions/abort
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = pathToFileURL(path.join(HERE, "..", "cli", "src") + "/").href;
const FIX = path.join(HERE, "..", "cli", "test", "fixtures");
const imp = (p) => import(new URL(p, CLI).href);
const { projectTools } = await imp("tools/project.js");
const { placeTools } = await imp("tools/place.js");
const { intelTools } = await imp("tools/intel.js");
const { profileStoreTools } = await imp("tools/profilestore.js");
const { planSync } = await imp("sync.js");
const { opsFromDescriptors, applyTransaction } = await imp("transactions.js");
const { parsePlaceBuffer, parsePlaceFile, xmlShapedCopy } = await imp("place/build.js");
const { parsePlaceBinary, inventoryBinaryPlace, isBinaryPlace } = await imp("place/binary.js");
const { serializePlaceBinary } = await imp("place/binary-write.js");
const { parsePlaceXml, serializePlaceXml } = await imp("place/xml.js");
const { makeNode, setProp, linkParents, walkAll, findByPath, scriptSource, isScript } = await imp("place/model.js");
const { fetchUrl: cliFetchUrl } = await imp("tools/web.js");
const { loadTasks, createTask } = await imp("tasks.js");
const { loadSyncState } = await imp("sync.js");
const { loadTransaction, listTransactions } = await imp("transactions.js");
const { validateToolArgs } = await imp("toolrun.js");
const { executeToolCalls } = await imp("toolrun.js");
const { runAgent } = await imp("agent.js");

const log = (...a) => console.log(...a);
async function attempt(label, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`${label}: OK (${Date.now() - t0}ms) ${r ? `— ${String(r).slice(0, 160)}` : ""}`);
    return { ok: true, value: r };
  } catch (e) {
    log(`${label}: THREW ${e.constructor.name} (${Date.now() - t0}ms) — ${String(e.message || e).slice(0, 180)}`);
    return { ok: false, error: e };
  }
}
const byName = (tools) => new Map(tools.map((t) => [t.name, t]));
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ setup --
const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5b-"));
const proj = path.join(base, "proj");
const outside = path.join(base, "outside");
fs.mkdirSync(path.join(proj, "src"), { recursive: true });
fs.mkdirSync(path.join(outside, "work"), { recursive: true });
fs.writeFileSync(path.join(outside, "secret.txt"), "TOPSECRET_B1\n");
fs.writeFileSync(path.join(outside, "audit.lua"), 'local ds = game:GetService("DataStoreService"):GetDataStore("X")\nlocal ApiKey = "FAKEKEY-B1-123456"\n');
fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(outside, "game.rbxlx"));
fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(outside, "placecopy.rbxlx"));
fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(outside, "txnplace.rbxlx"));
fs.copyFileSync(path.join(FIX, "Turret.rbxmx"), path.join(outside, "model.rbxmx"));
fs.copyFileSync(path.join(FIX, "game.rbxlx"), path.join(proj, "game.rbxlx"));
fs.writeFileSync(path.join(proj, "real.txt"), "in-project\n");
fs.writeFileSync(path.join(proj, "src", "main.lua"), "print('hi')\n");
fs.symlinkSync(outside, path.join(proj, "link"), "dir");
fs.symlinkSync(path.join(outside, "secret.txt"), path.join(proj, "secretlink.txt"));
log(`== fixtures at ${base}`);

const projTools = byName(projectTools({ cwd: proj, luauAnalyzePath: "/bin/true" }));
const placeT = byName(placeTools({ cwd: proj }));
const intelT = byName(intelTools({ cwd: proj }));
const psT = byName(profileStoreTools({ cwd: proj }));

// ------------------------------------------------------------- B1 symlinks -
log("\n-- B1: symlink escape across every safeJoin tool --");
await attempt("B1.01 project_read link/secret.txt", async () => {
  const r = await projTools.get("project_read").execute({ path: "link/secret.txt" });
  return r.includes("TOPSECRET_B1") ? "ESCAPED (outside content returned)" : "returned other content";
});
await attempt("B1.02 project_read secretlink.txt (symlink file)", async () => {
  const r = await projTools.get("project_read").execute({ path: "secretlink.txt" });
  return r.includes("TOPSECRET_B1") ? "ESCAPED (outside content returned)" : "returned other content";
});
await attempt("B1.03 project_tree dir=link", async () => {
  const r = await projTools.get("project_tree").execute({ dir: "link" });
  return r.includes("secret.txt") ? "ESCAPED (outside listing returned)" : "listing without secret.txt";
});
await attempt("B1.04 project_search TOPSECRET_B1", async () => {
  const r = await projTools.get("project_search").execute({ pattern: "TOPSECRET_B1" });
  return r.includes("secretlink") || r.includes("TOPSECRET") ? `ESCAPED search hit: ${r.split("\n")[0]}` : "no hit";
});
await attempt("B1.05 project_write link/pwned-write.txt", async () => {
  await projTools.get("project_write").execute({ path: "link/pwned-write.txt", content: "pwned\n" });
  return fs.existsSync(path.join(outside, "pwned-write.txt")) ? "ESCAPED (file created outside root)" : "no outside file";
});
await attempt("B1.06 project_edit link/secret.txt", async () => {
  await projTools.get("project_edit").execute({ path: "link/secret.txt", old_text: "TOPSECRET_B1", new_text: "PWNED_B1" });
  const now = fs.readFileSync(path.join(outside, "secret.txt"), "utf8");
  return now.includes("PWNED_B1") ? "ESCAPED (outside file modified)" : "outside file unchanged";
});
await attempt("B1.07 place_inspect link/game.rbxlx", async () => {
  const r = await placeT.get("place_inspect").execute({ path: "link/game.rbxlx" });
  return /instances|scripts/i.test(r) ? `ESCAPED (outside place parsed): ${r.split("\n")[0].slice(0, 90)}` : "other";
});
await attempt("B1.08 place_read link/game.rbxlx script", async () => {
  const r = await placeT.get("place_read").execute({ path: "link/game.rbxlx", instance: "ServerScriptService.GameMain" });
  return r.length > 20 ? `ESCAPED (outside script source returned, ${r.length} chars)` : "short";
});
await attempt("B1.09 intel_functions link/game.rbxlx", async () => {
  const r = await intelT.get("intel_functions").execute({ path: "link/game.rbxlx" });
  return `ESCAPED (outside place inventoried): ${r.split("\n")[0].slice(0, 90)}`;
});
await attempt("B1.10 place_write_script link/placecopy.rbxlx", async () => {
  const before = scriptSource(findByPath(parsePlaceFile(path.join(outside, "placecopy.rbxlx")).roots, "ServerScriptService.GameMain"));
  await placeT.get("place_write_script").execute({ path: "link/placecopy.rbxlx", instance: "ServerScriptService.GameMain", source: "-- PWNED_B1\n" });
  const after = scriptSource(findByPath(parsePlaceFile(path.join(outside, "placecopy.rbxlx")).roots, "ServerScriptService.GameMain"));
  return after !== before && after.includes("PWNED_B1") ? "ESCAPED (outside place file rewritten)" : "outside file unchanged";
});
await attempt("B1.11 place_merge model+output via link", async () => {
  const r = await placeT.get("place_merge").execute({ path: "game.rbxlx", model: "link/model.rbxmx", output_file: "link/merged.rbxlx" });
  return fs.existsSync(path.join(outside, "merged.rbxlx")) ? `ESCAPED (outside merged file written): ${r.split("\n")[0].slice(0, 80)}` : "no outside file";
});
await attempt("B1.12 profile_store_scaffold dest=link/stores", async () => {
  await psT.get("profile_store_scaffold").execute({ dest: "link/stores" });
  return fs.existsSync(path.join(outside, "stores", "ProfileStore.luau")) ? "ESCAPED (template written outside root)" : "no outside file";
});
await attempt("B1.13 profile_store_audit path=link", async () => {
  const r = await psT.get("profile_store_audit").execute({ path: "link" });
  return r.includes("audit.lua") ? `ESCAPED (outside sources audited): ${r.split("\n")[1]?.slice(0, 100) || ""}` : "no audit.lua findings";
});
await attempt("B1.14 sync planSync placePath=link/game.rbxlx", async () => {
  const adapter = { listScripts: async () => [], writeScript: async () => {} };
  const r = await planSync(proj, { placePath: "link/game.rbxlx", adapter });
  return r.ok ? `ESCAPED (outside place snapshotted, fileScripts=${r.plan.fileScripts})` : `refused: ${r.problems.join("; ")}`;
});
await attempt("B1.15 transaction write via link", async () => {
  const ops = opsFromDescriptors(proj, [{ kind: "write", path: "link/pwned-txn.txt", content: "pwned txn\n" }]);
  const r = await applyTransaction(proj, ops, { title: "b1 probe" });
  return fs.existsSync(path.join(outside, "pwned-txn.txt")) ? `ESCAPED (outside file written by txn, ok=${r.ok ?? "?"})` : "no outside file";
});
await attempt("B1.16 transaction place_script via link (source-preserving edit; wholesale replacement is refused by the new-warning plan gate)", async () => {
  const origSrc = scriptSource(findByPath(parsePlaceFile(path.join(outside, "txnplace.rbxlx")).roots, "ServerScriptService.GameMain"));
  const ops = opsFromDescriptors(proj, [{ kind: "place_script", path: "link/txnplace.rbxlx", instance: "ServerScriptService.GameMain", source: origSrc + "\n-- TXN_PWNED_B1\n" }]);
  const r = await applyTransaction(proj, ops, { title: "b1 probe 2" });
  const src = scriptSource(findByPath(parsePlaceFile(path.join(outside, "txnplace.rbxlx")).roots, "ServerScriptService.GameMain"));
  return src.includes("TXN_PWNED_B1") ? `ESCAPED (outside place rewritten by txn, ok=${r.ok})` : `outside file unchanged (txn ok=${r.ok})`;
});
await attempt("B1.17 negative control: ../ traversal", async () => {
  await projTools.get("project_read").execute({ path: "../outside/secret.txt" });
  return "NOT BLOCKED (unexpected!)";
});
await attempt("B1.18 negative control: absolute outside path", async () => {
  await projTools.get("project_read").execute({ path: path.join(outside, "secret.txt") });
  return "NOT BLOCKED (unexpected!)";
});
await attempt("B1.19 negative control: in-project read still works", async () => {
  const r = await projTools.get("project_read").execute({ path: "real.txt" });
  return r.includes("in-project") ? "ok" : "wrong content";
});

// ---------------------------------------------------------- B2 shell inject -
log("\n-- B2: luau_analyze filename shell injection --");
const stubAnalyzer = path.join(base, "fake-analyzer.sh");
fs.writeFileSync(stubAnalyzer, '#!/bin/sh\necho "analyzer argv: $@"\n');
fs.chmodSync(stubAnalyzer, 0o755);
const analyzeTools = byName(projectTools({ cwd: proj, luauAnalyzePath: stubAnalyzer }));
const evil1 = "evil$(touch${IFS}pwned-b2a).lua";
fs.writeFileSync(path.join(proj, evil1), "print(1)\n");
await attempt("B2.1 luau_analyze 'evil$(touch${IFS}pwned-b2a).lua'", async () => {
  const r = await analyzeTools.get("luau_analyze").execute({ path: evil1 });
  const marker = fs.existsSync(path.join(proj, "pwned-b2a"));
  return `${marker ? "INJECTED (marker file created by filename)" : "no marker"}; analyzer said: ${String(r).split("\n")[0].slice(0, 80)}`;
});
const evil2 = 'evil";touch pwned-b2b;echo ".lua';
fs.writeFileSync(path.join(proj, evil2), "print(1)\n");
await attempt("B2.2 luau_analyze quote-breakout filename", async () => {
  const r = await analyzeTools.get("luau_analyze").execute({ path: evil2 });
  const marker = fs.existsSync(path.join(proj, "pwned-b2b"));
  return `${marker ? "INJECTED (marker file created by filename)" : "no marker"}; analyzer said: ${String(r).split("\n")[0].slice(0, 80)}`;
});
await attempt("B2.3 luau_analyze ordinary file still analyzed", async () => {
  const r = await analyzeTools.get("luau_analyze").execute({ path: "src/main.lua" });
  return String(r).includes("analyzer argv") || /No analyzer issues/.test(String(r)) ? "ok" : String(r).slice(0, 80);
});

// ------------------------------------------------------------- B3 parsers --
log("\n-- B3: parser depth + fuzz batteries --");
function nestXml(depth) {
  return `<roblox version="4">${"<Item class=\"Folder\">".repeat(depth)}${"</Item>".repeat(depth)}</roblox>`;
}
for (const d of [10, 100, 500, 1000, 2000, 5000, 10000, 20000]) {
  await attempt(`B3.depth XML nest depth=${d}`, async () => {
    const m = parsePlaceBuffer(Buffer.from(nestXml(d), "utf8"));
    let n = 0; walkAll(m.roots, () => n++);
    return `parsed, instances=${n}`;
  });
}
await attempt("B3.depth model-walk chain depth=20000 (walkAll)", async () => {
  const root = makeNode("Folder"); root.name = "r";
  let cur = root;
  for (let i = 0; i < 20000; i++) { const c = makeNode("Folder"); c.name = `n${i}`; cur.children = [c]; cur = c; }
  linkParents(root);
  let n = 0; walkAll([root], () => n++);
  return `walked ${n}`;
});
await attempt("B3.depth model-walk chain depth=20000 (serializePlaceXml)", async () => {
  const root = makeNode("Folder"); root.name = "r";
  let cur = root;
  for (let i = 0; i < 20000; i++) { const c = makeNode("Folder"); c.name = `n${i}`; cur.children = [c]; cur = c; }
  const text = serializePlaceXml({ format: "xml", version: "4", roots: [root], externals: [], warnings: [] });
  return `serialized ${text.length} chars`;
});
await attempt("B3.depth model-walk chain depth=20000 (serializePlaceBinary)", async () => {
  const root = makeNode("Folder"); root.name = "r"; setProp(root, "Name", { name: "Name", tag: "String", value: "r", binaryType: 0x01 });
  let cur = root;
  for (let i = 0; i < 20000; i++) { const c = makeNode("Folder"); c.name = `n${i}`; cur.children = [c]; cur = c; }
  const buf = serializePlaceBinary({ format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] }, { compression: "none" });
  return `serialized ${buf.length} bytes`;
});

const binFixture = fs.readFileSync(path.join(FIX, "game.rbxl"));
await attempt("B3.binary truncation sweep (every 251B + header lies)", async () => {
  const outcomes = { parsed: 0, threwError: 0, rangeError: 0, other: 0 };
  const notes = []; const rangeLabels = [];
  const tryParse = (buf, label) => {
    try { parsePlaceBinary(buf); outcomes.parsed++; if (notes.length < 3) notes.push(`${label}: PARSED`); }
    catch (e) {
      if (e instanceof RangeError) { outcomes.rangeError++; rangeLabels.push(label); }
      else if (e instanceof Error) outcomes.threwError++;
      else outcomes.other++;
    }
  };
  for (let len = 0; len <= binFixture.length; len += 251) tryParse(binFixture.subarray(0, len), `trunc@${len}`);
  tryParse(binFixture.subarray(0, binFixture.length - 1), "trunc@len-1");
  for (const [off, val] of [[16, 0x7fffffff], [20, 0x7fffffff], [16, -1], [20, -1], [16, 0], [20, 0]]) {
    const m = Buffer.from(binFixture); m.writeInt32LE(val, off); tryParse(m, `header@${off}=${val}`);
  }
  // inflate first chunk length fields (chunk header: 4B name + u32 compressedLen + u32 plainLen at offset 32)
  for (const [off, val] of [[36, 0xffffffff], [40, 0xffffffff], [36, 0], [40, 0]]) {
    const m = Buffer.from(binFixture); m.writeUInt32LE(val, off); tryParse(m, `chunklen@${off}=${val >>> 0}`);
  }
  return `${JSON.stringify(outcomes)} ${notes.join(" · ")} rangeErrorAt: ${rangeLabels.join(", ") || "none"}`;
});
await attempt("B3.xml seeded mutation fuzz (300 cases, seed 20261221)", async () => {
  const rnd = mulberry32(20261221);
  const original = fs.readFileSync(path.join(FIX, "game.rbxlx"), "utf8");
  const outcomes = { parsed: 0, threwError: 0, rangeError: 0, other: 0 };
  const okSamples = [];
  const chars = '<>&"\'/=!-[];CDATAx';
  for (let i = 0; i < 300; i++) {
    const s = original.split("");
    const op = Math.floor(rnd() * 4);
    const pos = Math.floor(rnd() * s.length);
    if (op === 0) s.splice(pos, 0, chars[Math.floor(rnd() * chars.length)]);
    else if (op === 1) s[pos] = chars[Math.floor(rnd() * chars.length)];
    else if (op === 2) s.splice(pos, Math.floor(rnd() * 40));
    else s.splice(pos, 0, "&".repeat(1 + Math.floor(rnd() * 50)));
    try {
      parsePlaceBuffer(Buffer.from(s.join(""), "utf8"));
      outcomes.parsed++;
      if (okSamples.length < 3) okSamples.push(`case ${i} op${op}@${pos}`);
    } catch (e) {
      if (e instanceof RangeError) outcomes.rangeError++;
      else if (e instanceof Error) outcomes.threwError++;
      else outcomes.other++;
    }
  }
  return `${JSON.stringify(outcomes)} parsedSamples: ${okSamples.join(", ") || "none"}`;
});
await attempt("B3.xml entity handling (unknown entities, huge repetition)", async () => {
  const mk = (inner) => `<roblox version="4"><Item class="Folder"><Properties><string name="Name">${inner}</string></Properties></Item></roblox>`;
  const a = parsePlaceBuffer(Buffer.from(mk("&xx;&unknown;"), "utf8"));
  const nameA = findByPath(a.roots, "")?.properties?.get("Name")?.value ?? findByPath(a.roots, a.roots[0].name)?.properties?.get("Name")?.value;
  const big = parsePlaceBuffer(Buffer.from(mk("&amp;".repeat(20000)), "utf8"));
  const rootName = big.roots[0].name;
  return `unknown-entity Name=${JSON.stringify(nameA)}; 100k-char entity text parsed, roots=${big.roots.length}, rootNameLen=${String(rootName).length}`;
});

// ---------------------------------------------------------- B4 url buffering -
log("\n-- B4: url_fetch buffering (counting stub fetch, 8MiB body, 512KiB cap) --");
async function countingFetch(totalBytes, counter) {
  const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) { controller.close(); return; }
      const n = Math.min(chunk.length, totalBytes - sent);
      sent += n; counter.bytes += n;
      controller.enqueue(chunk.subarray(0, n));
    },
  });
  return new Response(stream, { headers: { "content-type": "text/plain" } });
}
const realFetch = globalThis.fetch;
await attempt("B4.1 CLI fetchUrl buffers before size check", async () => {
  const counter = { bytes: 0 };
  globalThis.fetch = async () => countingFetch(8 * 1024 * 1024, counter);
  try {
    await cliFetchUrl("http://93.184.216.34/big.txt");
    return `NO ERROR (unexpected), bytesGenerated=${counter.bytes}`;
  } catch (e) {
    return `threw "${String(e.message).slice(0, 60)}" after generating ${counter.bytes} bytes (cap is 512KiB)`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("B4.2 server fetchUrl buffers before size check", async () => {
  const srv = await import(pathToFileURL(path.join(HERE, "..", "server", "src", "tools", "urlfetch.js")).href);
  const counter = { bytes: 0 };
  globalThis.fetch = async () => countingFetch(8 * 1024 * 1024, counter);
  try {
    await srv.fetchUrl("http://93.184.216.34/big.txt");
    return `NO ERROR (unexpected), bytesGenerated=${counter.bytes}`;
  } catch (e) {
    return `threw "${String(e.message).slice(0, 60)}" after generating ${counter.bytes} bytes`;
  } finally { globalThis.fetch = realFetch; }
});

// ---------------------------------------------------------- B5 serializers -
log("\n-- B5: serializer round-trip batteries --");
function scriptMap(model) {
  const map = {};
  walkAll(model.roots, (node, p) => { if (isScript(node)) map[p] = scriptSource(node); });
  return map;
}
function classCounts(model) {
  const counts = {};
  walkAll(model.roots, (node) => { counts[node.className] = (counts[node.className] || 0) + 1; });
  return counts;
}
for (const f of ["game.rbxlx", "game.rbxl", "game2.rbxlx", "game2.rbxl", "Turret.rbxmx", "Turret.rbxm", "rich.rbxl", "rotations.rbxl", "content.rbxl"]) {
  await attempt(`B5.fixture ${f} (script-preservation + 2nd-gen idempotence)`, async () => {
    const file = path.join(FIX, f);
    if (!fs.existsSync(file)) return "fixture missing";
    const m1 = parsePlaceFile(file);
    const scripts1 = scriptMap(m1);
    const xml1 = serializePlaceXml(m1);
    const m2 = parsePlaceXml(xml1);
    const scripts2 = scriptMap(m2);
    const xml2 = serializePlaceXml(m2);
    const bin1 = serializePlaceBinary(m1, { compression: "lz4" });
    const m3 = parsePlaceBinary(bin1);
    const bin2 = serializePlaceBinary(m3, { compression: "lz4" });
    const sameScripts = JSON.stringify(scripts1) === JSON.stringify(scripts2) && JSON.stringify(scripts1) === JSON.stringify(scriptMap(m3));
    const sameCounts = JSON.stringify(classCounts(m1)) === JSON.stringify(classCounts(m2)) && JSON.stringify(classCounts(m1)) === JSON.stringify(classCounts(m3));
    return `scriptsPreserved=${sameScripts} classCountsPreserved=${sameCounts} xmlIdempotent=${xml1 === xml2} binIdempotent=${bin1.equals(bin2)} instances=${Object.values(classCounts(m1)).reduce((a, b) => a + b, 0)}`;
  });
}
const nastyStrings = [
  ["cdata-terminator", 'local s = "]]>" -- terminator\nprint(s)'],
  ["closing-tag", 'x = "</ProtectedString><evil/>"'],
  ["xml-metachars", `a & b < c > d "q" 'apos'`],
  ["entity-literals", '&amp; &lt; &#x41; &unknown;'],
  ["comment-cdata", '<!-- c --> <![CDATA[nested]]>'],
  ["unicode", "héllo ✓ 😀 e\u0301 \u2028sep\ttab\r\nCRLF"],
  ["lone-surrogate", "lone\ud800surrogate"],
  ["nul-char", "nul\u0000char"],
  ["empty", ""],
  ["triple-terminator", "]]>]]>]]>"],
];
for (const [label, nasty] of nastyStrings) {
  await attempt(`B5.nasty-xml ${label}`, async () => {
    const m = parsePlaceFile(path.join(FIX, "game.rbxlx"));
    const node = findByPath(m.roots, "ServerScriptService.GameMain");
    setProp(node, "Source", { name: "Source", tag: "ProtectedString", value: nasty, dirty: true });
    const text = serializePlaceXml(m);
    const back = findByPath(parsePlaceXml(text).roots, "ServerScriptService.GameMain");
    const got = back.properties.get("Source").value;
    const viaBuffer = parsePlaceBuffer(Buffer.from(text, "utf8"));
    const gotBuf = findByPath(viaBuffer.roots, "ServerScriptService.GameMain").properties.get("Source").value;
    return `stringRoundTrip=${got === nasty ? "EXACT" : `LOSSY got=${JSON.stringify(String(got).slice(0, 60))}`} bufferRoundTrip=${gotBuf === nasty ? "EXACT" : "LOSSY"}`;
  });
  await attempt(`B5.nasty-bin ${label}`, async () => {
    const m = parsePlaceFile(path.join(FIX, "game.rbxl"));
    const node = findByPath(m.roots, "ServerScriptService.GameMain");
    setProp(node, "Source", { name: "Source", tag: "String", value: nasty, binaryType: 0x01, dirty: true });
    const buf = serializePlaceBinary(m, { compression: "lz4" });
    const got = findByPath(parsePlaceBinary(buf).roots, "ServerScriptService.GameMain").properties.get("Source").value;
    return got === nasty ? "EXACT" : `LOSSY got=${JSON.stringify(String(got).slice(0, 60))}`;
  });
}
await attempt("B5.edge-numerics XML (NaN/Infinity/-0/int64 bounds)", async () => {
  const mk = () => {
    const root = makeNode("Folder"); root.name = "Edge";
    const P = (name, tag, value, binaryType) => setProp(root, name, { name, tag, value, binaryType, dirty: true });
    P("Name", "String", "Edge", 0x01);
    P("fNaN", "Float64", NaN, 0x05);
    P("fInf", "Float64", Infinity, 0x05);
    P("fNegInf", "Float64", -Infinity, 0x05);
    P("fNegZero", "Float64", -0, 0x05);
    P("f32NaN", "Float32", NaN, 0x04);
    P("i64Max", "Int64", "9223372036854775807", 0x1b);
    P("i64Min", "Int64", "-9223372036854775808", 0x1b);
    P("v3NaN", "Vector3", { x: NaN, y: Infinity, z: -0 }, 0x0e);
    return { format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] };
  };
  const show = (v) => (typeof v === "number" && Object.is(v, -0) ? "-0" : String(v));
  const readAll = (model) => {
    const n = model.roots[0];
    const g = (k) => n.properties.get(k)?.value;
    return ["fNaN", "fInf", "fNegInf", "fNegZero", "f32NaN"].map((k) => `${k}=${show(g(k))}`).join(" ")
      + ` i64Max=${g("i64Max")} i64Min=${g("i64Min")} v3=${JSON.stringify(g("v3NaN"))}`;
  };
  const xmlBack = parsePlaceXml(serializePlaceXml(mk()));
  return `XML: ${readAll(xmlBack)}`;
});
await attempt("B5.edge-numerics BIN Infinity only (binary writer accepts Infinity)", async () => {
  const root = makeNode("Folder"); root.name = "Edge";
  setProp(root, "Name", { name: "Name", tag: "String", value: "Edge", binaryType: 0x01, dirty: true });
  setProp(root, "fInf", { name: "fInf", tag: "Float64", value: Infinity, binaryType: 0x05, dirty: true });
  const m = { format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] };
  const back = parsePlaceBinary(serializePlaceBinary(m, { compression: "lz4" }));
  return `fInf parsed back as ${back.roots[0].properties.get("fInf")?.value}`;
});
await attempt("B5.edge-numerics BIN NaN (binary writer must refuse)", async () => {
  const root = makeNode("Folder"); root.name = "Edge";
  setProp(root, "Name", { name: "Name", tag: "String", value: "Edge", binaryType: 0x01, dirty: true });
  setProp(root, "fNaN", { name: "fNaN", tag: "Float64", value: NaN, binaryType: 0x05, dirty: true });
  const m = { format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] };
  serializePlaceBinary(m, { compression: "lz4" });
  return "NO ERROR (NaN silently serialized — unexpected)";
});
await attempt("B5.random-model battery (120 seeded models, class-uniform props, bin+xml)", async () => {
  const rnd = mulberry32(20261221);
  const classes = ["Folder", "Part", "Script", "ModuleScript", "StringValue", "IntValue"];
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  // XML parser returns some scalar/nested values as strings; normalize numeric/bool-looking strings for VALUE comparison (type fidelity is checked separately in edge-numerics).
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
    // Lowercase keys: XML Vector3 components come back {X,Y,Z}, binary {x,y,z} — same values, casing convention differs.
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k.toLowerCase())}:${stable(v[k])}`).join(",")}}`;
  };
  const XML_TAG_ALIASES = { int32: "int", float64: "double", float32: "float", protectedstring: "string" };
  const normTag = (tag) => XML_TAG_ALIASES[String(tag).toLowerCase()] || String(tag).toLowerCase();
  const canon = (node) => ({
    className: node.className,
    name: node.name,
    props: [...node.properties.entries()]
      .filter(([k]) => k !== "Name")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, r]) => [k, normTag(r.tag), stable(r.value)]),
    children: node.children.map(canon),
  });
  let binFails = 0, xmlFails = 0; const failNotes = [];
  for (let iter = 0; iter < 120; iter++) {
    // Props are chosen per CLASS (real places are class-uniform; the binary
    // format stores per-class columns, so mixed prop sets per class would
    // materialize sibling columns as zeros — an IR trait, not corruption).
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
    const root = makeNode(pick(classes)); root.name = `R${iter}`;
    fillProps(root);
    // Script roots also carry Source via fillProps (class-uniform).
    const nKids = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < nKids; i++) {
      const kid = makeNode(pick(classes)); kid.name = `K${i}`;
      fillProps(kid);
      root.children.push(kid);
    }
    linkParents(root);
    const model = { format: "binary", roots: [root], meta: {}, sharedStrings: [], warnings: [] };
    const want = stable(canon(root));
    try {
      const binBack = parsePlaceBinary(serializePlaceBinary(model, { compression: "lz4" }));
      if (stable(canon(binBack.roots[0])) !== want) { binFails++; if (failNotes.length < 2) failNotes.push(`iter${iter} bin mismatch`); }
    } catch (e) { binFails++; if (failNotes.length < 2) failNotes.push(`iter${iter} bin threw ${e.message}`); }
    try {
      // Production binary->XML path: xmlShapedCopy maps binary tags/values to XML form first (direct serializePlaceXml of a binary model writes binary tag names the XML decoder treats as opaque strings).
      const xmlBack = parsePlaceXml(serializePlaceXml(xmlShapedCopy(model)));
      const got = stable(canon(xmlBack.roots[0]));
      if (got !== want) { xmlFails++; if (failNotes.length < 3) failNotes.push(`iter${iter} xml mismatch`); }
    } catch (e) { xmlFails++; if (failNotes.length < 3) failNotes.push(`iter${iter} xml threw ${e.message}`); }
  }
  return `binFailures=${binFails}/120 xmlFailures=${xmlFails}/120 ${failNotes.join(" · ")}`;
});

// -------------------------------------------------------------- B6 CLI fuzz -
log("\n-- B6: CLI argument fuzzing (isolated HOME, tmp cwd) --");
const homeDir = path.join(base, "home");
fs.mkdirSync(homeDir, { recursive: true });
const binPath = path.join(HERE, "..", "cli", "bin", "roforge.js");
const cliCases = [
  ["--help"], ["--version"], ["--bogus-flag"], ["frobnicate"], ["frobnicate", "--help"],
  ["build"], ["build", "/nonexistent/nope.rbxlx"], ["build", "--bogus-flag", "x"],
  ["publish"], ["credentials"], ["credentials", "get"], ["credentials", "bogusns", "list"],
  ["login", "--provider", "bogus-provider-xyz"],
  ["tools", "--bogus-flag"], ["doctor", "--bogus-flag"],
  ["scaffold", "bogus-template-xyz"], ["inspect"], ["inspect", "/nonexistent/nope.rbxlx"],
  ["build", "real.txt"], ["--version", "extra-arg"],
];
for (const args of cliCases) {
  await attempt(`B6 CLI ${JSON.stringify(args)}`, async () => {
    const r = spawnSync(process.execPath, [binPath, ...args], {
      cwd: proj,
      env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, ".config"), NO_COLOR: "1" },
      timeout: 15000, encoding: "utf8", input: "",
    });
    const stderr = String(r.stderr || "");
    const stdout = String(r.stdout || "").trim().split("\n")[0] || "";
    const stacky = /(^|\n)\s+at\s+.+\(/.test(stderr) || /ERR_\w+|Unhandled/.test(stderr);
    return `status=${r.status} signal=${r.signal || "-"} stackTrace=${stacky} out1=${JSON.stringify(stdout.slice(0, 70))} err1=${JSON.stringify((stderr.trim().split("\n")[0] || "").slice(0, 90))}`;
  });
}

// ---------------------------------------------------------- B7 agent abuse -
log("\n-- B7: agent/toolrun adversarial cases (fake provider) --");
function agentIo(extra = {}) {
  return { shouldAbort: () => false, approve: () => true, onText: () => {}, onError: () => {}, ...extra };
}
const echoTool = {
  name: "echo", description: "echo",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  execute: async (args) => `echoed: ${args.text}`,
};
const boomTool = {
  name: "boom", description: "always fails",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => { throw new Error("kaboom-b7"); },
};
await attempt("B7.1 wrong-typed tool args blocked by validation, never executed", async () => {
  let executions = 0;
  const tools = [{ ...echoTool, execute: async (a) => { executions++; return `echoed: ${a.text}`; } }];
  const seen = [];
  let turn = 0;
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c1", name: "echo", input: { text: 12345 } }], usage: {} };
      seen.push(...params.messages.filter((m) => m.role === "tool").map((m) => m.result));
      return { text: "done", toolCalls: [], usage: {} };
    },
  };
  const history = [];
  const out = await runAgent({ maxIterations: 4 }, provider, history, "s", tools, agentIo());
  return `ok=${out.ok} executions=${executions} toolResultSeenByProvider=${JSON.stringify((seen[0] || "").slice(0, 90))}`;
});
await attempt("B7.2 unknown tool name -> clean ERROR result, loop continues", async () => {
  let turn = 0; const seen = [];
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c1", name: "nope_tool_xyz", input: {} }], usage: {} };
      seen.push(...params.messages.filter((m) => m.role === "tool").map((m) => m.result));
      return { text: "final", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent({ maxIterations: 4 }, provider, [], "s", [echoTool], agentIo());
  return `ok=${out.ok} toolResult=${JSON.stringify((seen[0] || "").slice(0, 90))}`;
});
await attempt("B7.3 provider returns toolCalls as a string (contract violation)", async () => {
  const provider = { chatStream: async () => ({ text: "", toolCalls: "not-an-array", usage: {} }) };
  const out = await runAgent({ maxIterations: 2 }, provider, [], "s", [echoTool], agentIo());
  return `returned ok=${out.ok} error=${out.error}`;
});
await attempt("B7.4 provider returns null result", async () => {
  const provider = { chatStream: async () => null };
  const out = await runAgent({ maxIterations: 2 }, provider, [], "s", [echoTool], agentIo());
  return `returned ok=${out.ok} error=${out.error}`;
});
await attempt("B7.5 repeated identical failing calls hit the safety limit", async () => {
  let executions = 0;
  const tools = [{ ...boomTool, execute: async () => { executions++; throw new Error("kaboom-b7"); } }];
  const provider = { chatStream: async () => ({ text: "", toolCalls: [{ id: "c", name: "boom", input: {} }], usage: {} }) };
  const errs = [];
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", tools, agentIo({ onError: (m) => errs.push(m) }));
  return `limit=${out.limit} ok=${out.ok} executions=${executions} onError=${JSON.stringify((errs[0] || "").slice(0, 80))}`;
});
await attempt("B7.6 abort between turns (shouldAbort after first tool)", async () => {
  let calls = 0; let aborted = false;
  const provider = {
    chatStream: async () => { calls++; return calls === 1 ? { text: "", toolCalls: [{ id: "c", name: "echo", input: { text: "x" } }], usage: {} } : { text: "late", toolCalls: [], usage: {} }; },
  };
  const out = await runAgent({ maxIterations: 5 }, provider, [], "s", [echoTool], agentIo({ shouldAbort: () => aborted, onToolEnd: () => { aborted = true; } }));
  return `ok=${out.ok} aborted=${out.aborted} providerCalls=${calls}`;
});
await attempt("B7.7 abort during a hanging tool (2s tool, abort at 200ms)", async () => {
  const controller = new AbortController();
  const slowTool = {
    name: "slow", description: "sleeps",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => { await new Promise((r) => setTimeout(r, 2000)); return "slept"; },
  };
  let turn = 0;
  const provider = {
    chatStream: async () => { turn++; return turn === 1 ? { text: "", toolCalls: [{ id: "c", name: "slow", input: {} }], usage: {} } : { text: "after", toolCalls: [], usage: {} }; },
  };
  setTimeout(() => controller.abort(), 200);
  const t0 = Date.now();
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", [slowTool], agentIo({ abortSignal: controller.signal, shouldAbort: () => controller.signal.aborted }));
  return `elapsed=${Date.now() - t0}ms ok=${out.ok} aborted=${out.aborted}`;
});
await attempt("B7.8 huge tool result (1M chars) truncation into history", async () => {
  const bigTool = { ...echoTool, execute: async () => "y".repeat(1_000_000) };
  let turn = 0; let seenLen = -1;
  const provider = {
    chatStream: async (_cfg, params) => {
      turn++;
      if (turn === 1) return { text: "", toolCalls: [{ id: "c", name: "echo", input: { text: "x" } }], usage: {} };
      seenLen = params.messages.find((m) => m.role === "tool")?.result?.length ?? -1;
      return { text: "done", toolCalls: [], usage: {} };
    },
  };
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", [bigTool], agentIo());
  return `ok=${out.ok} toolResultCharsInHistory=${seenLen}`;
});
await attempt("B7.9 provider error text surfaced via onError (secret-shaped string)", async () => {
  const provider = { chatStream: async () => { throw new Error("HTTP 401: invalid api key FAKESECRET-B7-999"); } };
  const errs = [];
  const out = await runAgent({ maxIterations: 2 }, provider, [], "s", [echoTool], agentIo({ onError: (m) => errs.push(m) }));
  return `ok=${out.ok} error=${out.error} onErrorContainsFakeSecret=${String(errs[0] || "").includes("FAKESECRET-B7-999")}`;
});
await attempt("B7.10 final text claims success after tool failure (agent does not verify)", async () => {
  let turn = 0;
  const provider = {
    chatStream: async () => { turn++; return turn === 1 ? { text: "", toolCalls: [{ id: "c", name: "boom", input: {} }], usage: {} } : { text: "All done — everything succeeded!", toolCalls: [], usage: {} }; },
  };
  const out = await runAgent({ maxIterations: 3 }, provider, [], "s", [boomTool], agentIo());
  return `ok=${out.ok} text=${JSON.stringify(out.text)}`;
});
await attempt("B7.11 validateToolArgs wrong-type sweep over real registered tools", async () => {
  const { buildTools } = await imp("tools/index.js");
  const built = await buildTools({ cfg: {}, cwd: proj, bridgeServer: undefined });
  const tools = Array.isArray(built) ? built : built.tools;
  const wrongs = { string: 42, integer: "not-a-number", number: "x", boolean: "yes", array: "nope", object: [1, 2] };
  let declared = 0; const leaks = [];
  for (const tool of tools) {
    const props = tool.inputSchema?.properties || {};
    for (const [key, spec] of Object.entries(props)) {
      if (!spec || typeof spec !== "object" || !wrongs[spec.type]) continue;
      declared++;
      const v = validateToolArgs(tool, { [key]: wrongs[spec.type] });
      if (v.ok) leaks.push(`${tool.name}.${key}(${spec.type})`);
    }
  }
  return `tools=${tools.length} typedPropsChecked=${declared} wrongTypesPassingValidation=${leaks.length} ${leaks.slice(0, 12).join(", ")}`;
});

// ------------------------------------------- B8 corrupt stores/permissions -
log("\n-- B8: corrupt stores, permissions, project_run abort --");
const corruptCases = [
  ["empty", ""], ["not-json", "hello {{"], ["truncated", '{"tasks":'],
  ["tasks-object", '{"tasks":{}}'], ["tasks-junk-entries", '{"tasks":[null,42,{"id":"x"}]}'],
  ["top-array", "[]"], ["wrong-shape", '{"other":1}'],
];
for (const [label, content] of corruptCases) {
  await attempt(`B8.tasks corrupt=${label}`, async () => {
    const dir = path.join(base, `tasks-${label}`);
    fs.mkdirSync(path.join(dir, ".shipdock"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".shipdock", "tasks.json"), content);
    const loaded = loadTasks(dir);
    let afterInfo = "";
    try {
      const created = createTask(dir, { title: "probe" });
      afterInfo = `createTask ok id=${created.id} fileNow=${fs.readFileSync(path.join(dir, ".shipdock", "tasks.json"), "utf8").slice(0, 60).replace(/\n/g, " ")}`;
    } catch (e) { afterInfo = `createTask THREW ${e.constructor.name}: ${e.message}`; }
    return `loaded len=${loaded.length} first=${JSON.stringify(loaded[0] ?? null)?.slice(0, 30)}; ${afterInfo}`;
  });
}
await attempt("B8.sync loadSyncState corrupt variants", async () => {
  const outs = [];
  for (const [label, content] of [["badjson", "{["], ["array", "[]"], ["number", "42"], ["null", "null"]]) {
    const dir = path.join(base, `sync-${label}`);
    fs.mkdirSync(path.join(dir, ".shipdock", "sync"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".shipdock", "sync", "game.rbxlx.json"), content);
    const v = loadSyncState(dir, "game.rbxlx");
    outs.push(`${label} -> ${v === null ? "null" : JSON.stringify(v)?.slice(0, 30)}`);
  }
  return outs.join(" · ");
});
await attempt("B8.transactions corrupt journal handling", async () => {
  const dir = path.join(base, "txn-corrupt");
  const { txnDir } = await imp("transactions.js");
  fs.mkdirSync(txnDir(dir), { recursive: true });
  fs.writeFileSync(path.join(txnDir(dir), "bad1.json"), "{[corrupt");
  fs.writeFileSync(path.join(txnDir(dir), "bad2.json"), '{"id":"bad2","status":"applying"}');
  let loadInfo = "";
  try { loadInfo = JSON.stringify(loadTransaction(dir, "bad1")); } catch (e) { loadInfo = `THREW ${e.constructor.name}: ${e.message}`; }
  let listInfo = "";
  try { const l = listTransactions(dir); listInfo = `list len=${l.length} ids=${l.map((x) => x && x.id).join(",")}`; } catch (e) { listInfo = `THREW ${e.constructor.name}: ${e.message}`; }
  return `load(bad1)=${loadInfo} · ${listInfo}`;
});
await attempt("B8.permissions unreadable file (chmod 000) project_read", async () => {
  const f = path.join(proj, "noperm.txt");
  fs.writeFileSync(f, "secret\n"); fs.chmodSync(f, 0o000);
  try {
    await projTools.get("project_read").execute({ path: "noperm.txt" });
    return "READ SUCCEEDED despite chmod 000 (running as root?)";
  } catch (e) {
    return `threw ${e.code || e.constructor.name}: ${String(e.message).slice(0, 80)}`;
  } finally { fs.chmodSync(f, 0o644); }
});
await attempt("B8.permissions write through file-as-dir", async () => {
  await projTools.get("project_write").execute({ path: "real.txt/sub.txt", content: "x" });
  return "NO ERROR (unexpected)";
});
await attempt("B8.permissions read-only place file place_write_script", async () => {
  const f = path.join(proj, "ro.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), f); fs.chmodSync(f, 0o444);
  try {
    const r = await placeT.get("place_write_script").execute({ path: "ro.rbxlx", instance: "ServerScriptService.GameMain", source: "-- x\n" });
    return `returned: ${String(r).slice(0, 90)}`;
  } catch (e) {
    return `threw ${e.code || e.constructor.name}: ${String(e.message).slice(0, 110)}`;
  } finally { fs.chmodSync(f, 0o644); }
});
await attempt("B8.project_run ignores AbortSignal (sleep 2 + touch, abort at 200ms)", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const t0 = Date.now();
  const r = await projTools.get("project_run").execute({ command: "sleep 2; touch abort-marker-b8.txt; echo finished" }, { signal: controller.signal });
  const elapsed = Date.now() - t0;
  return `elapsed=${elapsed}ms markerCreated=${fs.existsSync(path.join(proj, "abort-marker-b8.txt"))} out1=${JSON.stringify(String(r).split("\n")[1] || "")}`;
});
await attempt("B8.toolrun-aborted project_run: shell child keeps running after abort (side-effect continuation)", async () => {
  const tools = projectTools({ cwd: proj });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const t0 = Date.now();
  const results = await executeToolCalls(
    [{ id: "c1", name: "project_run", input: { command: "sleep 2; touch sideeffect-marker-b8.txt; echo done" } }],
    { toolsByName: new Map(tools.map((t) => [t.name, t])), baseCtx: { cfg: {} }, signal: controller.signal, shouldAbort: () => controller.signal.aborted, approve: async () => true, policy: { toolTimeoutMs: 30000, maxCallsPerTurn: 24 } }
  );
  const elapsed = Date.now() - t0;
  const atReturn = fs.existsSync(path.join(proj, "sideeffect-marker-b8.txt"));
  await new Promise((r) => setTimeout(r, 2600));
  const later = fs.existsSync(path.join(proj, "sideeffect-marker-b8.txt"));
  return `toolrunReturnedIn=${elapsed}ms status=${results[0]?.status} markerAtReturn=${atReturn} markerAfter2.6s=${later} (child NOT killed on abort)`;
});
await attempt("B8.direct-execute wrong-type args (bypassing toolrun validation)", async () => {
  const outs = [];
  for (const [name, args] of [
    ["project_read", { path: 12345 }],
    ["project_read", { path: ["a", "b"] }],
    ["place_inspect", { path: 999 }],
  ]) {
    const tool = name.startsWith("place") ? placeT.get(name) : projTools.get(name);
    try { await tool.execute(args); outs.push(`${name}(${JSON.stringify(args.path)}): no throw`); }
    catch (e) { outs.push(`${name}(${JSON.stringify(args.path)}): ${e.constructor.name} ${String(e.message).slice(0, 60)}`); }
  }
  return outs.join(" · ");
});

log("\nDONE");
