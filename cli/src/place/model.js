// ShipDock place model — the format-independent instance tree every place
// backend (XML, binary) decodes into, and every builder encodes from.
//
// Node shape:
//   {
//     className: string,
//     name: string,                       // convenience mirror of props.Name
//     referent: number|string|null,       // file-local id (XML/binary)
//     properties: Map<string, PropRec>,   // insertion-ordered, like the file
//     children: Node[],
//     parent: Node|null,                  // set by linkParents()
//   }
// PropRec shape:
//   { name, tag, value, raw?, dirty?, binaryType? }
//   - tag: XML element tag ('string', 'ProtectedString', 'Vector3', ...)
//          or a binary type name ('String', 'Vector3', ...) for binary files
//   - value: decoded JS value for known types (string/number/boolean/
//          {x,y,z} / {r,g,b} / nested plain object for child-element types)
//   - raw:   verbatim inner XML (XML backend) so untouched properties
//          round-trip byte-for-byte even when we don't understand them
//   - dirty: value was changed through setProp() → re-serialize from value

export const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);

export function makeNode(className, { referent = null } = {}) {
  return {
    className: String(className || "Folder"),
    name: "",
    referent,
    properties: new Map(),
    children: [],
    parent: null,
  };
}

export function setProp(node, name, propRec) {
  node.properties.set(name, propRec);
  if (name === "Name" && typeof propRec.value === "string") node.name = propRec.value;
  return propRec;
}

// Decoded property value, or undefined when absent/undecodable.
export function propValue(node, name) {
  const p = node.properties.get(name);
  return p ? p.value : undefined;
}

export function linkParents(node, parent = null) {
  node.parent = parent;
  for (const c of node.children) linkParents(c, node);
  return node;
}

// Depth-first walk. fn(node, path) — path is dotted "Service.A.B" from a root.
export function walk(node, fn, path = "") {
  const here = path ? `${path}.${node.name || node.className}` : node.name || node.className;
  fn(node, here);
  for (const c of node.children) walk(c, fn, here);
}

export function walkAll(roots, fn) {
  for (const r of roots) walk(r, fn, "");
}

// Resolve a dotted path ("ServerScriptService.Game.Main") against roots.
// The first segment should be a root (service) name; a leading "game."
// segment is tolerated. Returns the node or null.
// O(n) path -> node index for bulk lookups (E-01: per-script findByPath
// scans are quadratic when scripts sit flat under one parent). Keys are
// walkAll dotted paths ("Service.Folder.Script"); existence checks via
// Map.has are equivalent to findByPath(...) !== null for those paths.
export function buildPathMap(roots) {
  const map = new Map();
  walkAll(roots, (node, p) => map.set(p, node));
  return map;
}

export function findByPath(roots, dotted) {
  if (!dotted || typeof dotted !== "string") return null;
  let parts = dotted.split(".").filter(Boolean);
  if (parts[0] === "game") parts = parts.slice(1);
  if (!parts.length) return null;
  let node = roots.find((r) => (r.name || r.className) === parts[0]) || null;
  for (let i = 1; node && i < parts.length; i++) {
    node = node.children.find((c) => (c.name || c.className) === parts[i]) || null;
  }
  return node;
}

export function pathOf(node) {
  const parts = [];
  for (let n = node; n; n = n.parent) parts.unshift(n.name || n.className);
  return parts.join(".");
}

export function isScript(node) {
  return SCRIPT_CLASSES.has(node.className);
}

// Script source text (XML ProtectedString/string, binary String) or "".
export function scriptSource(node) {
  const v = propValue(node, "Source");
  return typeof v === "string" ? v : "";
}

export function countInstances(roots) {
  let n = 0;
  walkAll(roots, () => n++);
  return n;
}

