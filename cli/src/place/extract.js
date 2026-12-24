// ShipDock editable representation — extract a place to a working directory
// of plain files (the way Rojo users already work), edit there with normal
// file tools, then pack back onto the original place so everything ShipDock
// doesn't understand is preserved verbatim.
//
// Layout (per root/service, recursively):
//   <Name>.server.lua      Script source        (<Name>.shipdock.json = extra props)
//   <Name>.client.lua      LocalScript source
//   <Name>.lua             ModuleScript source
//   <Name>/                container instance (Folder, service, Model, Gui…)
//   <Name>.shipdock.json   {className, properties} — named .shipdock.json (not Rojo's .meta.json) so `rojo build` also works on extracted dirs
//   <Name>.instance.json   leaf non-script instance {className, properties}
//   shipdock.place.json    manifest (format + roots) at the extract root
//   default.project.json   best-effort Rojo project (structure + scripts only;
//                          property fidelity lives in the .shipdock.json files —
//                          use `shipdock build` for lossless rebuilds)
//
// Pack rules:
//   • existing nodes: script files replace Source; meta/instance properties
//     replace/add simple props (unknown props in the base place untouched)
//   • new files/dirs: create instances (class from meta, or inferred:
//     .server.lua→Script, .client.lua→LocalScript, .lua→ModuleScript,
//     bare dir→Folder)
//   • deleted files: node kept by default (safer) and reported; the tool
//     never silently deletes place content. Pass {prune:true} to delete
//     nodes whose extracted file/dir was removed.
import fs from "node:fs";
import path from "node:path";
import { makeNode, setProp, isScript, scriptSource, propValue, linkParents, findByPath } from "./model.js";

const SCRIPT_SUFFIX = { Script: ".server.lua", LocalScript: ".client.lua", ModuleScript: ".lua" };

function safeSegment(name, fallback) {
  const s = String(name || fallback || "Instance").replace(/[\\/:*?"<>|]/g, "_").trim();
  return s || "Instance";
}

// JSON-safe property value for meta files. Simple scalars pass through;
// structured values get an explicit $type so pack can restore the XML tag.
export function propToJson(rec) {
  const v = rec.value;
  if (v === undefined || (v && typeof v === "object" && v.__opaque)) return { $opaque: true, $type: rec.tag };
  // Enum-like XML tags carry numbers whose tag matters on rebuild (e.g.
  // <token name="RunContext">0</token> must not degrade into <int>).
  if (rec.tag === "token" || rec.tag === "Enum" || rec.tag === "BrickColor") {
    return { $type: rec.tag, value: v };
  }
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return { $type: rec.tag, value: cleanValue(v) };
}

function cleanValue(v) {
  if (Array.isArray(v)) return v.map(cleanValue);
  if (v && typeof v === "object") {
    if ("__base64" in v) return v.__base64;
    if ("__bytecode" in v) return { __bytecode: v.__bytecode };
    if ("__bytecodeBytes" in v) return { __bytecodeBytes: v.__bytecodeBytes };
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = cleanValue(val);
    return out;
  }
  return v;
}

function metaForNode(node, { includeClass = true } = {}) {
  const properties = {};
  for (const [name, rec] of node.properties) {
    if (name === "Name") continue;
    if (isScript(node) && name === "Source") continue;
    const j = propToJson(rec);
    if (j && typeof j === "object" && j.$opaque) continue; // cannot represent; base place keeps it on pack
    properties[name] = j;
  }
  const meta = {};
  if (includeClass) meta.className = node.className;
  if (Object.keys(properties).length) meta.properties = properties;
  return meta;
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
}

// Extract a parsed place model into `outDir`. Returns a summary.
export function extractPlace(model, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const summary = { roots: [], scripts: 0, instances: 0, files: [] };

  const writeNode = (node, dir) => {
    summary.instances++;
    const base = safeSegment(node.name || node.className, node.className);
    if (isScript(node)) {
      summary.scripts++;
      const file = path.join(dir, base + SCRIPT_SUFFIX[node.className]);
      fs.writeFileSync(file, scriptSource(node));
      summary.files.push(path.relative(outDir, file));
      const meta = metaForNode(node, { includeClass: false });
      if (meta.properties) {
        writeJson(path.join(dir, base + ".shipdock.json"), meta);
        summary.files.push(path.relative(outDir, path.join(dir, base + ".shipdock.json")));
      }
      // Scripts can (rarely) have children; keep them under a same-name dir.
      if (node.children.length) {
        const sub = path.join(dir, base);
        fs.mkdirSync(sub, { recursive: true });
        for (const c of node.children) writeNode(c, sub);
      }
      return;
    }
    if (node.children.length) {
      const sub = path.join(dir, base);
      fs.mkdirSync(sub, { recursive: true });
      writeJson(path.join(dir, base + ".shipdock.json"), metaForNode(node));
      summary.files.push(path.relative(outDir, path.join(dir, base + ".shipdock.json")));
      for (const c of node.children) writeNode(c, sub);
      return;
    }
    writeJson(path.join(dir, base + ".instance.json"), metaForNode(node));
    summary.files.push(path.relative(outDir, path.join(dir, base + ".instance.json")));
  };

  for (const root of model.roots) {
    summary.roots.push(root.name || root.className);
    writeNode(root, outDir);
  }

  writeJson(path.join(outDir, "shipdock.place.json"), {
    shipdockLayout: 1,
    format: model.format,
    roots: summary.roots,
    note: "Generated by shipdock extract. Edit .lua sources and .meta/.instance.json files, then rebuild with: shipdock build <dir> --base <place file> -o <out.rbxlx>",
  });
  summary.files.push("shipdock.place.json");
  writeJson(path.join(outDir, "default.project.json"), buildRojoProject(model, outDir));
  summary.files.push("default.project.json");
  return summary;
}

// Best-effort Rojo project (structure + script $paths) so `rojo build` also
// works on an extracted dir. Fidelity for arbitrary properties is via
// shipdock build; Rojo inline-property fidelity is intentionally not faked.
function buildRojoProject(model, outDir) {
  const tree = { $className: "DataModel" };
  // E-02: index the extract dir ONCE (basename -> first path in the
  // same stack-walk order the old per-script search used). The old
  // findScriptFile-per-script rescanned the whole tree for every
  // script — O(scripts × files), 37k+ directory scans on a 1600-script
  // place.
  const fileIndex = indexExtractFiles(outDir);
  const convert = (node) => {
    const base = safeSegment(node.name || node.className, node.className);
    if (isScript(node)) {
      const fileName = base + SCRIPT_SUFFIX[node.className];
      return { $path: path.relative(outDir, fileIndex.get(fileName) || path.join(outDir, fileName)) };
    }
    const obj = { $className: node.className };
    for (const c of node.children) obj[safeSegment(c.name || c.className, c.className)] = convert(c);
    return obj;
  };
  for (const root of model.roots) tree[safeSegment(root.name || root.className, root.className)] = convert(root);
  return { name: "shipdock-extract", tree };
}

// Single stack walk of the extract dir: first-seen basename wins
// (identical precedence to the previous per-script search).
function indexExtractFiles(outDir) {
  const byBasename = new Map();
  const stack = [outDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (!byBasename.has(e.name)) byBasename.set(e.name, p);
    }
  }
  return byBasename;
}

// ------------------------------------------------------------------- pack ---

function readJsonIf(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function tagForValue(existing, jsonValue, fallbackClassHint = "") {
  if (existing) return existing.tag;
  if (jsonValue && typeof jsonValue === "object" && !Array.isArray(jsonValue) && "$type" in jsonValue) {
    return jsonValue.$type;
  }
  if (typeof jsonValue === "boolean") return "bool";
  if (typeof jsonValue === "number") return Number.isInteger(jsonValue) ? "int" : "float";
  if (typeof jsonValue === "string") return fallbackClassHint === "Source" ? "ProtectedString" : "string";
  return "string";
}

function jsonToValue(jsonValue) {
  if (jsonValue && typeof jsonValue === "object" && "$type" in jsonValue && "value" in jsonValue) {
    return jsonValue.value;
  }
  return jsonValue;
}

// Apply a meta object's properties onto a node (creating/updating records).
function applyMeta(node, meta, stats) {
  if (!meta || typeof meta !== "object") return;
  const props = meta.properties || {};
  for (const [name, raw] of Object.entries(props)) {
    if (raw && typeof raw === "object" && raw.$opaque) continue;
    const value = jsonToValue(raw);
    const existing = node.properties.get(name);
    const tag = tagForValue(existing, raw, name);
    setProp(node, name, { name, tag, value, raw: undefined, dirty: true });
    stats.propertiesSet++;
  }
}

function inferScriptClass(filename) {
  if (filename.endsWith(".server.lua")) return "Script";
  if (filename.endsWith(".client.lua")) return "LocalScript";
  if (filename.endsWith(".lua")) return "ModuleScript";
  return null;
}

function scriptBaseName(filename) {
  return filename
    .replace(/\.server\.lua$/, "")
    .replace(/\.client\.lua$/, "")
    .replace(/\.lua$/, "");
}

// Pack an extracted workdir back onto a base model (mutates the model).
// Returns {created:[paths], updated:[paths], pruned:[paths], keptMissing:[paths], stats}
export function packWorkdir(model, workDir, { prune = false } = {}) {
  const stats = { propertiesSet: 0, scriptsWritten: 0 };
  const created = [];
  const updated = [];
  const pruned = [];
  const keptMissing = [];
  const seenNodes = new Set();

  const setSource = (node, source, p) => {
    setProp(node, "Source", { name: "Source", tag: "ProtectedString", value: source, raw: undefined, dirty: true });
    stats.scriptsWritten++;
    updated.push(p);
  };

  const processDir = (dir, parentNode, parentPath, depth = 0) => {
    // A-05: bound workdir recursion (hostile/looping directory trees).
    if (depth > 2000) throw new Error(`workdir nesting exceeds 2000 levels at ${dir} — refusing to pack`);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const handled = new Set();

    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        // Skip build-output-ish dirs accidentally present.
        if (["node_modules", ".git", "dist", "build"].includes(e.name)) continue;
        const name = e.name;
        const meta = readJsonIf(path.join(dir, `${name}.shipdock.json`)) || readJsonIf(path.join(dir, `${name}.meta.json`)) || {};
        let node = parentNode ? parentNode.children.find((c) => c.name === name) : model.roots.find((r) => (r.name || r.className) === name);
        const nodePath = parentPath ? `${parentPath}.${name}` : name;
        if (!node) {
          node = makeNode(meta.className || "Folder");
          node.name = name;
          setProp(node, "Name", { name: "Name", tag: "string", value: name, raw: undefined, dirty: true });
          if (parentNode) parentNode.children.push(node);
          else model.roots.push(node);
          created.push(nodePath);
        }
        seenNodes.add(node);
        handled.add(node);
        applyMeta(node, meta, stats);
        processDir(full, node, nodePath, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const scriptClass = inferScriptClass(e.name);
      if (scriptClass) {
        const base = scriptBaseName(e.name);
        const nodePath = parentPath ? `${parentPath}.${base}` : base;
        let node = parentNode ? parentNode.children.find((c) => c.name === base) : model.roots.find((r) => (r.name || r.className) === base);
        const existed = Boolean(node);
        if (!node) {
          node = makeNode(scriptClass);
          node.name = base;
          setProp(node, "Name", { name: "Name", tag: "string", value: base, raw: undefined, dirty: true });
          if (parentNode) parentNode.children.push(node);
          else model.roots.push(node);
          created.push(nodePath);
        }
        seenNodes.add(node);
        handled.add(node);
        const meta = readJsonIf(path.join(dir, `${base}.shipdock.json`)) || readJsonIf(path.join(dir, `${base}.meta.json`));
        if (meta) applyMeta(node, meta, stats);
        const source = fs.readFileSync(full, "utf8");
        // D-06: an emptied/truncated workdir file must not silently erase
        // the script's existing Source. (A brand-new empty scaffold file
        // for a node that didn't exist before is still allowed.)
        if (existed && source.trim() === "" && scriptSource(node).trim() !== "") {
          throw new Error(`refusing to pack empty script file ${path.relative(workDir, full)} — it would erase the existing source of ${nodePath} (file truncated?)`);
        }
        setSource(node, source, nodePath);
        continue;
      }
      if (e.name.endsWith(".instance.json")) {
        const base = e.name.slice(0, -".instance.json".length);
        const meta = readJsonIf(full) || {};
        const nodePath = parentPath ? `${parentPath}.${base}` : base;
        let node = parentNode ? parentNode.children.find((c) => c.name === base) : model.roots.find((r) => (r.name || r.className) === base);
        if (!node) {
          node = makeNode(meta.className || "Folder");
          node.name = base;
          setProp(node, "Name", { name: "Name", tag: "string", value: base, raw: undefined, dirty: true });
          if (parentNode) parentNode.children.push(node);
          else model.roots.push(node);
          created.push(nodePath);
        }
        seenNodes.add(node);
        applyMeta(node, meta, stats);
        continue;
      }
      // .shipdock.json files are consumed via their sibling; shipdock.place.json
      // and default.project.json are metadata, not instances. (Legacy
      // .meta.json from older extracts is still read as a fallback below.)
    }
    void handled;
  };

  processDir(workDir, null, "");

  // Missing-node policy.
  const walkModel = (node, p) => {
    if (!seenNodes.has(node)) {
      if (prune) pruned.push(p);
      else keptMissing.push(p);
    }
    for (const c of node.children) walkModel(c, `${p}.${c.name || c.className}`);
  };
  for (const r of [...model.roots]) walkModel(r, r.name || r.className);
  if (prune && pruned.length) {
    const pruneSet = new Set(pruned);
    const strip = (node, p) => {
      node.children = node.children.filter((c) => !pruneSet.has(`${p}.${c.name || c.className}`));
      for (const c of node.children) strip(c, `${p}.${c.name || c.className}`);
    };
    model.roots = model.roots.filter((r) => !pruneSet.has(r.name || r.className));
    for (const r of model.roots) strip(r, r.name || r.className);
  }

  for (const r of model.roots) linkParents(r);
  void findByPath;
  return { created, updated, pruned, keptMissing, stats };
}

// Convenience for tools/CLI: propValue re-export used elsewhere.
export { propValue };
