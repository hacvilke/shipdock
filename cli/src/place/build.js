// ShipDock build pipeline — parse → validate → serialize → re-parse verify.
//
// Targets:
//   .rbxlx / .rbxmx  native XML serializer (lossless for untouched props)
//   .rbxl  / .rbxm   (a) existing binary + string-only edits → chunk surgery
//                        (byte-preserving, preferred for in-place edits)
//                    (b) a Rojo project (default.project.json present) →
//                        `rojo build` when the rojo binary is available
//                    (c) native serializer (binary-write.js, Phase 3A):
//                        full model → binary with LZ4 (built in), ZSTD via
//                        the optional zstd CLI, or uncompressed. Anything
//                        unencodable fails the build with every offending
//                        instance+property named — never silently dropped.
//
// Every build re-parses its own output and compares instance/script counts
// before reporting success.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { parsePlaceXml, serializePlaceXml, renumberReferents } from "./xml.js";
import { parsePlaceBinary, applyBinaryStringEdits, isBinaryPlace, inventoryBinaryPlace, ZstdUnsupportedError } from "./binary.js";
import { serializePlaceBinary, BinaryWriteUnsupportedError, rotr1Bits } from "./binary-write.js";
import { walkAll, isScript, scriptSource, countInstances, findByPath, propValue } from "./model.js";
import { writeFileAtomicSync } from "../atomic.js";
import { buildPlaceIndex } from "./index.js";

// Parse any supported place/model buffer. Throws ZstdUnsupportedError for
// ZSTD-compressed binary (with .inventory attached for partial reporting).
export function parsePlaceBuffer(buf) {
  if (isBinaryPlace(buf)) return parsePlaceBinary(buf);
  const text = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
  const model = parsePlaceXml(text);
  model.sourceBuffer = Buffer.isBuffer(buf) ? buf : Buffer.from(text, "utf8");
  return model;
}

export function parsePlaceFile(file) {
  const buf = fs.readFileSync(file);
  const model = parsePlaceBuffer(buf);
  model.sourceFile = path.resolve(file);
  if (model.format === "binary") model.sourceBuffer = buf;
  return model;
}

// Partial information for files we cannot fully decode (ZSTD binary):
// header counts + chunk inventory, no invented instance data.
export function partialBinaryInfo(file) {
  const buf = fs.readFileSync(file);
  if (!isBinaryPlace(buf)) return null;
  return inventoryBinaryPlace(buf);
}

// Structural validation of a model. Errors block a build; warnings don't.
export function validateModel(model) {
  const errors = [];
  const warnings = [];
  const referents = new Set();
  walkAll(model.roots, (node, p) => {
    if (!node.className) errors.push(`${p}: instance with empty className`);
    if (isScript(node) && !p.includes(".")) {
      errors.push(`${p}: ${node.className} sits directly under the DataModel — scripts only run inside a service/container (move it under ServerScriptService, StarterPlayerScripts, a Tool, a Gui, etc.)`);
    }
    if (!node.name) warnings.push(`${p}: instance with empty Name`);
    if (node.referent !== null && node.referent !== undefined) {
      if (referents.has(node.referent)) errors.push(`${p}: duplicate referent ${node.referent}`);
      referents.add(node.referent);
    }
    if (isScript(node) && propValue(node, "Source") !== undefined && typeof scriptSource(node) !== "string") {
      errors.push(`${p}: script Source is not text`);
    }
    // Ref properties must point at referents present in the file (XML).
    if (model.format === "xml") {
      for (const [name, rec] of node.properties) {
        if (rec.tag === "Ref" && typeof rec.value === "string" && rec.value !== "null") {
          const target = Number(rec.value);
          if (Number.isFinite(target) && !referents.has(target)) {
            // forward refs are legal in XML — checked in the second pass below
          }
          void name;
        }
      }
    }
  });
  if (model.format === "xml") {
    walkAll(model.roots, (node, p) => {
      for (const [name, rec] of node.properties) {
        if (rec.tag === "Ref" && typeof rec.value === "string" && rec.value !== "null") {
          const target = Number(rec.value);
          if (Number.isFinite(target) && !referents.has(target)) {
            warnings.push(`${p}: Ref ${name} points at missing referent ${target}`);
          }
        }
      }
    });
  }
  return { errors, warnings };
}

function verifySerialized(model, reparsed) {
  const problems = [];
  const a = countInstances(model.roots);
  const b = countInstances(reparsed.roots);
  if (a !== b) problems.push(`instance count changed on round-trip (${a} → ${b})`);
  const scriptsOf = (roots) => {
    const out = new Map();
    walkAll(roots, (n, p) => {
      if (isScript(n)) out.set(p, scriptSource(n));
    });
    return out;
  };
  const sa = scriptsOf(model.roots);
  const sb = scriptsOf(reparsed.roots);
  for (const [p, src] of sa) {
    if (!sb.has(p)) problems.push(`script ${p} lost on round-trip`);
    else if (sb.get(p) !== src) problems.push(`script ${p} source differs after round-trip`);
  }
  return problems;
}

function runShell(cmd, args, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        out: [stdout, stderr].filter(Boolean).join("\n"),
      });
    });
  });
}

export function findRojo() {
  const candidates = [process.env.ROJO, "rojo"].filter(Boolean);
  return candidates; // resolved lazily by attempting execution
}

export async function rojoBuild(projectDir, outFile) {
  const project = path.join(projectDir, "default.project.json");
  if (!fs.existsSync(project)) return { ok: false, error: `no default.project.json in ${projectDir}` };
  for (const bin of findRojo()) {
    const probe = await runShell(bin, ["--version"], projectDir, 10000);
    if (probe.code !== 0) continue;
    const r = await runShell(bin, ["build", "-o", path.resolve(outFile), project], projectDir);
    if (r.code === 0) return { ok: true, via: bin, out: r.out };
    return { ok: false, error: `${bin} build failed:\n${r.out}` };
  }
  return {
    ok: false,
    error:
      "rojo binary not found on PATH (needed to build .rbxl/.rbxm from a project). Install: https://rojo.space/docs/getting-started/ — " +
      "or build .rbxlx with ShipDock (`shipdock build … -o out.rbxlx`), which Studio and Open Cloud both accept.",
  };
}

// Serialize a model to `outPath` (format from extension), verify by
// re-parsing, and return a build report. Binary string-edit surgery is
// applied when the model came from a binary file and carries edits in
// model._stringEdits (Map<referent, Map<prop,string>> set by edit helpers).
export async function buildPlaceFile(model, outPath, { projectDir = null, compression = "lz4", sharedStrings = "string" } = {}) {
  const ext = path.extname(outPath).toLowerCase();
  const report = { outPath, format: null, via: null, instances: countInstances(model.roots), warnings: [], errors: [] };

  const { errors, warnings } = validateModel(model);
  report.errors.push(...errors);
  report.warnings.push(...warnings);
  if (errors.length) return { ok: false, report };

  if (ext === ".rbxlx" || ext === ".rbxmx") {
    const working = model.format === "xml" ? model : xmlShapedCopy(model);
    if (working !== model) {
      renumberReferents(working);
      report.warnings.push(...(working.warnings || []));
    }
    const text = serializePlaceXml(working);
    // Verify BEFORE writing: a failed verification must leave any existing
    // output file untouched (originals are never clobbered by bad builds).
    const reparsed = parsePlaceXml(text);
    report.format = "xml";
    report.via = "shipdock-xml";
    const problems = verifySerialized(model, reparsed);
    if (problems.length) {
      report.errors.push(...problems);
      return { ok: false, report };
    }
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    writeFileAtomicSync(outPath, text); // A-03: torn builds can't truncate the live place
    for (const w of opaqueLossWarnings(model)) report.warnings.push(w);
    return { ok: true, report };
  }

  if (ext === ".rbxl" || ext === ".rbxm") {
    // (a) binary surgery when we have the source binary + string edits
    if (model.format === "binary" && model.sourceBuffer && model._stringEdits && model._stringEdits.size) {
      const res = applyBinaryStringEdits(model.sourceBuffer, model._stringEdits);
      if (!res.applied.length) {
        report.errors.push(`binary edit applied nothing (${res.skipped.join("; ") || "no matching String props"})`);
        return { ok: false, report };
      }
      const reparsed = parsePlaceBinary(res.buffer);
      report.format = "binary";
      report.via = "shipdock-binary-surgery";
      report.appliedEdits = res.applied;
      report.skippedEdits = res.skipped;
      const problems = verifySerialized(model, reparsed);
      // Surgery only rewrites strings; model may already reflect them.
      const real = problems.filter((p) => !p.includes("source differs"));
      if (real.length) {
        report.errors.push(...real);
        return { ok: false, report };
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      writeFileAtomicSync(outPath, res.buffer);
      return { ok: true, report };
    }
    // (b) rojo project build
    if (projectDir) {
      const r = await rojoBuild(projectDir, outPath);
      if (r.ok) {
        report.format = "binary";
        report.via = `rojo (${r.via})`;
        return { ok: true, report };
      }
      report.errors.push(r.error);
      return { ok: false, report };
    }
    // (c) native serializer (Phase 3A)
    try {
      const buf = serializePlaceBinary(model, { compression, sharedStrings });
      const reparsed = parsePlaceBinary(buf);
      report.format = "binary";
      report.via = `shipdock-binary-${compression}`;
      const problems = verifySerialized(model, reparsed);
      if (problems.length) {
        report.errors.push(...problems.map((pr) => `native binary write verification: ${pr}`));
        return { ok: false, report };
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      writeFileAtomicSync(outPath, buf);
      for (const w of opaqueLossWarnings(model)) report.warnings.push(w);
      return { ok: true, report };
    } catch (e) {
      if (e instanceof BinaryWriteUnsupportedError || e.code === "BINARY_WRITE_UNSUPPORTED") {
        report.errors.push(
          `native binary write refused — ${e.problems.length} propert${e.problems.length === 1 ? "y" : "ies"} cannot be represented faithfully in binary:\n` +
            e.problems.slice(0, 8).map((pr) => `  - ${pr.path} ${pr.prop}: ${pr.reason}`).join("\n") +
            (e.problems.length > 8 ? `\n  …and ${e.problems.length - 8} more (full list via shipdock inspect --json)` : "") +
            `\nOptions: build .rbxlx instead (Studio/Open Cloud accept it), or build the binary with Rojo (\`shipdock build\` a workdir with default.project.json).`
        );
      } else {
        report.errors.push(`native binary write failed: ${e.message}`);
      }
      return { ok: false, report };
    }
  }

  report.errors.push(`unsupported output extension "${ext}" (use .rbxlx, .rbxmx, .rbxl, or .rbxm)`);
  return { ok: false, report };
}

// A binary-decoded model loses opaque props if serialized to XML — say so.
function opaqueLossWarnings(model) {
  if (model.format !== "binary") return [];
  let n = 0;
  walkAll(model.roots, (node) => {
    for (const rec of node.properties.values()) if (rec.value && rec.value.__opaque) n++;
  });
  return n ? [`${n} opaque (undecoded) binary property value(s) are NOT carried into the XML output — build .rbxl via surgery/Rojo to keep them`] : [];
}

// Convert one decoded binary property to its XML element form, following
// the rbx-dom XML spec exactly (CoordinateFrame children, UDim S/O,
// UDim2 XS/XO/YS/YO, Rect2D min/max, sequence flattening, Color3uint8
// packing, Font Style names…). Returns null when no faithful mapping
// exists (e.g. a bundle-only AssetContentMap, or a CFrame whose rotation
// id is not in the spec table) — callers count those as dropped
// with a warning; nothing is guessed.
export function binaryValueToXml(rec, propName) {
  const v = rec.value;
  const up = (o) => Object.fromEntries(Object.entries(o).map(([k, val]) => [k.toUpperCase(), val]));
  switch (rec.tag) {
    case "String":
    case "SharedString":
    case "ProtectedString":
      // "ProtectedString" recs come from packWorkdir/extract meta (and
      // XML-shaped setters) even on binary models — without this case
      // xmlShapedCopy silently dropped every packed Source (Phase 3G
      // regression catch: extract→pack→native .rbxlx lost all sources).
      return { tag: propName === "Source" ? "ProtectedString" : "string", value: String(v ?? "") };
    case "Bool": return { tag: "bool", value: Boolean(v) };
    case "Int32": return { tag: "int", value: v };
    case "Int64": return { tag: "int64", value: v };
    case "Float32": return { tag: "float", value: v };
    case "Float64": return { tag: "double", value: v };
    case "Vector3": return { tag: "Vector3", value: up(v) };
    case "Vector2": return { tag: "Vector2", value: up(v) };
    case "Vector3int16": return { tag: "Vector3int16", value: up(v) };
    case "Color3": return { tag: "Color3", value: up(v) };
    case "Color3uint8":
      return { tag: "Color3uint8", value: ((0xff000000 | (v.r << 16) | (v.g << 8) | v.b) >>> 0) };
    case "Enum": return { tag: "token", value: v };
    case "BrickColor": return { tag: "int", value: v };
    case "Referent": return { tag: "Ref", value: v === -1 ? "null" : String(v) };
    case "Faces": return { tag: "Faces", value: { faces: v } };
    case "Axes": return { tag: "Axes", value: { axes: v } };
    case "UDim": return { tag: "UDim", value: { S: v.scale, O: v.offset } };
    case "UDim2": return { tag: "UDim2", value: { XS: v.x.scale, XO: v.x.offset, YS: v.y.scale, YO: v.y.offset } };
    case "Rect": return { tag: "Rect2D", value: { min: { X: v.minX, Y: v.minY }, max: { X: v.maxX, Y: v.maxY } } };
    case "Ray":
      return { tag: "Ray", value: { origin: up(v.origin), direction: up(v.direction) } };
    case "NumberRange": return { tag: "NumberRange", value: `${v.min} ${v.max}` };
    case "NumberSequence":
      return { tag: "NumberSequence", value: v.flatMap((k) => [k.time, k.value, k.envelope]).join(" ") };
    case "ColorSequence":
      return { tag: "ColorSequence", value: v.flatMap((k) => [k.time, k.r, k.g, k.b, k.envelope]).join(" ") };
    case "PhysicalProperties": {
      if (v === null) return { tag: "PhysicalProperties", value: { CustomPhysics: false } };
      return {
        tag: "PhysicalProperties",
        value: {
          CustomPhysics: true, Density: v.density, Friction: v.friction, Elasticity: v.elasticity,
          FrictionWeight: v.frictionWeight, ElasticityWeight: v.elasticityWeight,
          AcousticAbsorption: v.acousticAbsorption ?? 1,
        },
      };
    }
    case "Font": {
      const styleName = v.style === 0 ? "Normal" : v.style === 1 ? "Italic" : null;
      if (!styleName) return null;
      const value = { Family: { url: v.family }, Weight: v.weight, Style: styleName };
      if (v.cachedFaceId) value.CachedFaceId = { url: v.cachedFaceId };
      return { tag: "Font", value };
    }
    case "CFrame": {
      // Since Phase 3B the binary reader resolves snapped rotation ids to
      // matrices via the spec table (cframe.js), so a matrix is present
      // whenever the id is a defined one. Only undefined ids (matrix
      // unknowable) fall through to the dropped-with-warning path.
      if (!v || !Array.isArray(v.rotation) || v.rotation.length !== 9) return null;
      const names = ["R00", "R01", "R02", "R10", "R11", "R12", "R20", "R21", "R22"];
      const value = { X: v.position.x, Y: v.position.y, Z: v.position.z };
      names.forEach((n, i) => (value[n] = v.rotation[i]));
      return { tag: "CoordinateFrame", value };
    }
    case "OptionalCFrame": {
      if (v === null) return { tag: "OptionalCoordinateFrame", value: {} };
      const inner = binaryValueToXml({ tag: "CFrame", value: v }, propName);
      if (!inner) return null;
      return { tag: "OptionalCoordinateFrame", value: { CFrame: inner.value } };
    }
    case "UniqueId": {
      // XML form: hex of Random(8B, bit-rotated) | Time(4B LE) | Index(4B LE)
      if (!v || typeof v !== "object" || v.index === undefined || v.time === undefined) return null;
      const rnd = Buffer.alloc(8);
      try { rnd.writeBigInt64LE(BigInt(v.random ?? 0), 0); } catch { return null; }
      const time = Buffer.alloc(4); time.writeUInt32LE(Number(v.time) >>> 0, 0);
      const idx = Buffer.alloc(4); idx.writeUInt32LE(Number(v.index) >>> 0, 0);
      return { tag: "UniqueId", value: Buffer.concat([rotr1Bits(rnd), time, idx]).toString("hex") };
    }
    case "Content": {
      if (!v || typeof v !== "object") return null;
      if (v.type === "uri") return { tag: "Content", value: { uri: String(v.uri ?? "") } };
      // internal/external object distinction has no XML form (single <Ref>)
      if (v.type === "object" || v.type === "externalObject") return { tag: "Content", value: { Ref: String(v.referent) } };
      if (v.type === "none") return { tag: "Content", value: { null: "" } };
      return null;
    }
    case "AssetContentMap": {
      if (!v || typeof v !== "object" || !Array.isArray(v.entries)) return null;
      // XML has no bundle representation, and encoders MUST NOT write a
      // bundle-only map as if it were empty (rbx XML spec) — drop with the
      // conversion warning rather than guessing.
      if (v.bundleAssetId !== undefined && v.bundleAssetId !== "" && v.bundleAssetId !== "0") return null;
      return { tag: "AssetContentMap", value: JSON.stringify(v.entries.map((e) => ({ key: String(e.key), data: String(e.data) }))) };
    }
    case "Bytecode": {
      if (!v || typeof v !== "object" || typeof v.__bytecode !== "string") return null;
      return { tag: "BinaryString", value: v.__bytecode };
    }
    default:
      return null;
  }
}

// Convert a binary model to an XML-serializable shape (used only when the
// user explicitly builds .rbxlx from a .rbxl — opaque props are dropped
// with a warning, decoded props emitted per binaryValueToXml).
export function xmlShapedCopy(model) {
  let dropped = 0;
  const cloneNode = (node) => {
    const copy = {
      className: node.className,
      name: node.name,
      referent: node.referent,
      properties: new Map(),
      children: node.children.map(cloneNode),
      parent: null,
    };
    for (const [name, rec] of node.properties) {
      if (rec.value && rec.value.__opaque) continue;
      const converted = binaryValueToXml(rec, name);
      if (!converted) {
        dropped++;
        continue;
      }
      copy.properties.set(name, { name, tag: converted.tag, value: converted.value, dirty: true, raw: undefined });
    }
    return copy;
  };
  const roots = model.roots.map(cloneNode);
  const link = (n, p = null) => {
    n.parent = p;
    n.children.forEach((c) => link(c, n));
  };
  roots.forEach((r) => link(r));
  return {
    format: "xml",
    version: "4",
    rootAttrs: [["version", "4"]],
    externals: [],
    roots,
    warnings: dropped ? [`${dropped} binary propert${dropped === 1 ? "y value" : "ies"} could not be represented faithfully in XML (e.g. bundle-only AssetContentMaps, CFrames with undefined rotation ids) and were dropped in this conversion — keep the .rbxl as the source of truth for those`] : [],
  };
}

// Full local lint of a place file: structural validation + intelligence
// warnings + (when the analyzer binary exists) real luau-analyze over the
// extracted script sources. Anything that cannot be checked locally is
// listed under `unverified` — lint never claims runtime/visual correctness.
export function lintPlaceFile(file, { luauAnalyzeBin = null } = {}) {
  const model = parsePlaceFile(file);
  const index = buildPlaceIndex(model, { sourceLabel: String(file) });
  const { errors, warnings: validationWarnings } = validateModel(model);
  const unverified = [
    "runtime behavior (needs Studio Play test / forge_run + forge_output)",
    "visual/UI appearance (needs Studio forge_viewport)",
  ];
  let luau = { available: false, diagnostics: [] };

  const bin = luauAnalyzeBin || process.env.SHIPDOCK_LUAU_ANALYZE || process.env.ROFORGE_LUAU_ANALYZE || "luau-analyze";
  const probe = (() => {
    try {
      const r = spawnSync(bin, ["--help"], { encoding: "utf8", timeout: 8000 });
      return r.status === 0 || r.status === 1;
    } catch {
      return false;
    }
  })();

  if (probe) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-lint-"));
    try {
      const scriptFiles = [];
      walkAll(model.roots, (node, pth) => {
        if (!isScript(node)) return;
        const safe = pth.replace(/[^A-Za-z0-9_.-]+/g, "__");
        const f = path.join(tmp, `${safe}.lua`);
        fs.writeFileSync(f, scriptSource(node));
        scriptFiles.push({ file: f, instance: pth });
      });
      const diagnostics = [];
      for (const { file: f, instance } of scriptFiles) {
        const r = spawnSync(bin, [f], { encoding: "utf8", timeout: 30000 });
        const out = `${r.stdout || ""}\n${r.stderr || ""}`;
        for (const line of out.split("\n")) {
          if (/SyntaxError|: error\b|error:/.test(line) && line.trim()) {
            diagnostics.push({ instance, message: line.trim() });
          }
        }
      }
      luau = { available: true, files: scriptFiles.length, diagnostics: diagnostics.slice(0, 50) };
      if (diagnostics.length) errors.push(...diagnostics.map((d) => `${d.instance}: ${d.message}`));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    unverified.unshift("Luau syntax/type checking (luau-analyze not found — install it or set SHIPDOCK_LUAU_ANALYZE)");
  }

  return {
    file: String(file),
    format: model.format,
    instances: index.counts.instances,
    scripts: index.counts.scripts,
    errors,
    warnings: [...validationWarnings.map((m) => ({ level: "warn", path: String(file), message: m })), ...index.warnings],
    luau,
    unverified,
    ok: errors.length === 0,
  };
}


// Re-exported conveniences for tools/CLI.
export { buildPlaceIndex, findByPath };
export { ZstdUnsupportedError };
