// ShipDock XML place backend — .rbxlx (place) and .rbxmx (model).
//
// Roblox's XML format is well-formed XML emitted by Studio/Rojo:
//   <roblox version="4">
//     <External>null</External>                      (external-ref table)
//     <Item class="Part" referent="0">
//       <Properties><string name="Name">..</string>…</Properties>
//       <Item …>…children…</Item>
//     </Item>
//   </roblox>
//
// Strategy (lossless-first): a small generic XML parser builds an element
// tree keeping verbatim inner-XML slices for every property element.
// Untouched properties are re-emitted byte-for-byte, so types we don't
// model (AttributesSerialize, NumberSequence, new Studio types) survive a
// round-trip untouched. Properties changed via setProp() are re-serialized
// from their decoded value. Script <Source> is written as CDATA.
import { makeNode, setProp, linkParents } from "./model.js";

// ---------------------------------------------------------------- parser ---

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

export function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function escapeXmlText(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(s) {
  return escapeXmlText(s).replace(/"/g, "&quot;");
}

// Minimal XML tokenizer/tree builder sufficient for Roblox-emitted files:
// elements, attributes (single/double quoted), text, CDATA, comments, PIs,
// doctype. Each element records the raw slice between its open/close tags.
// A-05/B-06: legitimate Roblox hierarchies nest tens of levels, not
// thousands. Beyond this depth the file is corrupt or hostile — refuse
// with a typed error instead of overflowing the JS stack mid-parse.
export const MAX_PLACE_DEPTH = 2000;

export function parseXml(text) {
  const root = { tag: "#root", attrs: [], children: [], innerRaw: "" };
  const stack = [root];
  let i = 0;
  const n = text.length;
  const top = () => stack[stack.length - 1];

  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      top().children.push(text.slice(i));
      break;
    }
    if (lt > i) top().children.push(text.slice(i, lt));

    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      const data = end === -1 ? text.slice(lt + 9) : text.slice(lt + 9, end);
      top().children.push({ cdata: data });
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      const end = text.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (text.startsWith("</", lt)) {
      const end = text.indexOf(">", lt + 2);
      const tag = text.slice(lt + 2, end === -1 ? n : end).trim();
      // pop to the matching open element (tolerate mild imbalance)
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === tag) {
          const el = stack[s];
          el.innerRaw = text.slice(el.innerStart, lt);
          stack.length = s;
          break;
        }
      }
      i = end === -1 ? n : end + 1;
      continue;
    }

    // open / self-closing tag
    let j = lt + 1;
    let tag = "";
    while (j < n && !/[\s/>]/.test(text[j])) tag += text[j++];
    const attrs = [];
    let selfClose = false;
    while (j < n) {
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === "/") {
        selfClose = true;
        j++;
        while (j < n && /\s/.test(text[j])) j++;
        break;
      }
      if (text[j] === ">") break;
      let name = "";
      while (j < n && !/[\s=/>]/.test(text[j])) name += text[j++];
      while (j < n && /\s/.test(text[j])) j++;
      let value = "";
      if (text[j] === "=") {
        j++;
        while (j < n && /\s/.test(text[j])) j++;
        const q = text[j];
        if (q === '"' || q === "'") {
          const endQ = text.indexOf(q, j + 1);
          value = text.slice(j + 1, endQ === -1 ? n : endQ);
          j = endQ === -1 ? n : endQ + 1;
        }
      }
      if (name) attrs.push([name, decodeEntities(value)]);
    }
    const gt = text.indexOf(">", j);
    const el = {
      tag,
      attrs,
      children: [],
      innerRaw: "",
      innerStart: gt === -1 ? n : gt + 1,
    };
    top().children.push(el);
    if (!selfClose) {
      if (stack.length > MAX_PLACE_DEPTH) {
        throw new Error(`place XML nesting exceeds ${MAX_PLACE_DEPTH} levels — file is likely corrupt or hostile`);
      }
      stack.push(el);
    }
    i = gt === -1 ? n : gt + 1;
  }
  // B-06: elements still open at EOF mean the document is truncated.
  // Previously this parsed as a partial place — re-saving it would
  // silently persist the loss. Refuse with a typed error instead.
  if (stack.length > 1) {
    const open = stack.slice(1).map((e) => `<${e.tag}>`).join(" ");
    throw new Error(`truncated XML: unclosed element(s) at end of file: ${open.slice(0, 160)}`);
  }
  return root;
}

function attrOf(el, name) {
  const hit = el.attrs.find(([k]) => k === name);
  return hit ? hit[1] : undefined;
}

function elementChildren(el) {
  return el.children.filter((c) => c && typeof c === "object" && "tag" in c);
}

function textOf(el) {
  let out = "";
  for (const c of el.children) {
    // B-05: only PLAIN text is entity-decoded. CDATA content is literal by
    // definition — decoding it silently corrupted script sources containing
    // entity-shaped text ("&amp;" -> "&") on XML round-trips.
    if (typeof c === "string") out += decodeEntities(c);
    else if (c && "cdata" in c) out += c.cdata;
    else if (c && "tag" in c) out += textOf(c);
  }
  return out;
}

// ------------------------------------------------------- property decoding ---

const INT_TAGS = new Set(["int", "token", "Enum", "BrickColor", "Color3uint8-num"]);
const FLOAT_TAGS = new Set(["float", "double"]);

// Decode a property element into a JS value. Unknown/complex elements fall
// back to a nested plain object of child texts (still useful for display);
// their raw XML is always preserved separately for lossless re-emission.
export function decodePropValue(el) {
  const kids = elementChildren(el);
  const tag = el.tag;
  if (!kids.length) {
    const t = textOf(el);
    if (tag === "bool") return t.trim() === "true";
    if (FLOAT_TAGS.has(tag)) return parseFloat(t);
    if (INT_TAGS.has(tag) || tag === "int64") {
      const num = Number(t.trim());
      return Number.isFinite(num) ? num : t;
    }
    if (tag === "BinaryString") return { __base64: t.trim() };
    return t;
  }
  // Child-element types: Vector3 {X,Y,Z}, Color3f3 {R,G,B}, CFrame, UDim2…
  const obj = {};
  for (const k of kids) {
    const kt = textOf(k).trim();
    const num = Number(kt);
    obj[k.tag] = kt !== "" && Number.isFinite(num) && /^-?[\d.eE+-]+$/.test(kt) ? num : textOf(k);
    // Preserve one extra nesting level (e.g. NumberSequence keypoints).
    const grand = elementChildren(k);
    if (grand.length && k.children.some((c) => c && typeof c === "object" && "tag" in c)) {
      obj[k.tag] = Object.fromEntries(grand.map((g) => [g.tag, textOf(g).trim()]));
    }
  }
  // Repeated sibling tags (keypoint lists): collect into an array.
  const seen = new Set();
  const dupes = new Set();
  for (const k of kids) (seen.has(k.tag) ? dupes : seen).add(k.tag);
  if (dupes.size) {
    const arr = {};
    for (const k of kids) {
      const v = obj[k.tag];
      if (dupes.has(k.tag)) {
        arr[k.tag] = arr[k.tag] || [];
        // obj lost earlier dupes; recompute this child's own value
        arr[k.tag].push(perChildValue(k));
      }
    }
    return arr;
  }
  return obj;
}

function perChildValue(el) {
  const kids = elementChildren(el);
  if (!kids.length) {
    const t = textOf(el).trim();
    const num = Number(t);
    return t !== "" && Number.isFinite(num) ? num : t;
  }
  return Object.fromEntries(kids.map((k) => [k.tag, perChildValue(k)]));
}

// ------------------------------------------------------------ place model ---

function itemShallowNode(el) {
  const className = attrOf(el, "class") || "Folder";
  const referentRaw = attrOf(el, "referent");
  const node = makeNode(className, {
    referent: referentRaw !== undefined && referentRaw !== "" ? Number(referentRaw) : null,
  });
  for (const child of elementChildren(el)) {
    if (child.tag === "Properties") {
      for (const p of elementChildren(child)) {
        const name = attrOf(p, "name");
        if (!name) continue;
        let value = decodePropValue(p);
        // BinaryString: expose decoded text when it's valid UTF-8-ish Luau.
        if (p.tag === "BinaryString" && value && typeof value === "object" && "__base64" in value) {
          value = value.__base64;
        }
        setProp(node, name, { name, tag: p.tag, value, raw: p.innerRaw, dirty: false });
      }
    }
    // Any other child element of Item is preserved only via raw fallback
    // at the document level (rare); hierarchy comes from <Item> nesting.
  }
  return node;
}

// A-05: iterative conversion (explicit stack) — recursion here overflowed
// on deeply nested files long before the depth cap could report cleanly.
function itemToNode(el) {
  const rootNode = itemShallowNode(el);
  const stack = [[el, rootNode]];
  while (stack.length) {
    const [parentEl, parentNode] = stack.pop();
    for (const child of elementChildren(parentEl)) {
      if (child.tag !== "Item") continue;
      const cn = itemShallowNode(child);
      parentNode.children.push(cn);
      stack.push([child, cn]);
    }
  }
  return rootNode;
}

// Parse .rbxlx/.rbxmx text into a place model:
//   { format:'xml', version, rootAttrs:[[k,v]], externals:[rawInner...],
//     roots:[Node], warnings:[string] }
export function parsePlaceXml(text) {
  if (typeof text !== "string" || !text.includes("<roblox")) {
    throw new Error("not an XML Roblox place/model file (expected <roblox …>)");
  }
  const doc = parseXml(text);
  const robloxEl = elementChildren(doc).find((e) => e.tag === "roblox");
  if (!robloxEl) throw new Error("no <roblox> root element found");
  const warnings = [];
  const externals = [];
  const roots = [];
  for (const child of elementChildren(robloxEl)) {
    if (child.tag === "External") externals.push(child.innerRaw ?? textOf(child));
    else if (child.tag === "Item") roots.push(itemToNode(child));
    else warnings.push(`unknown top-level element <${child.tag}> ignored (preserved values may be lost on re-save)`);
  }
  for (const r of roots) linkParents(r);
  return {
    format: "xml",
    version: attrOf(robloxEl, "version") || "4",
    rootAttrs: robloxEl.attrs,
    externals,
    roots,
    warnings,
  };
}

// ---------------------------------------------------------- serialization ---

function serializePropValue(tag, value) {
  // Returns inner XML for a dirty property.
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    if (tag === "ProtectedString" || tag === "string") {
      // CDATA keeps Luau sources with <, >, & intact and diff-friendly.
      const safe = value.replace(/\]\]>/g, "]]]]><![CDATA[>");
      return `<![CDATA[${safe}]]>`;
    }
    return escapeXmlText(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") {
    if (Array.isArray(value)) return value.map((v) => serializePropValue(tag, v)).join("");
    return Object.entries(value)
      .map(([k, v]) => `<${k}>${serializePropValue(tag, v)}</${k}>`)
      .join("");
  }
  return escapeXmlText(String(value));
}

function serializeNode(node, depth, lines) {
  if (depth > MAX_PLACE_DEPTH) {
    throw new Error(`place nesting exceeds ${MAX_PLACE_DEPTH} levels — refusing to serialize (likely corrupt or hostile model)`);
  }
  const pad = "  ".repeat(depth);
  const ref = node.referent === null || node.referent === undefined ? "" : ` referent="${node.referent}"`;
  lines.push(`${pad}<Item class="${escapeXmlAttr(node.className)}"${ref}>`);
  const props = [...node.properties.values()];
  if (props.length) {
    lines.push(`${pad}  <Properties>`);
    for (const p of props) {
      lines.push(`${pad}    <${p.tag} name="${escapeXmlAttr(p.name)}">${serializeProp(p)}</${p.tag}>`);
    }
    lines.push(`${pad}  </Properties>`);
  }
  for (const c of node.children) serializeNode(c, depth + 1, lines);
  lines.push(`${pad}</Item>`);
}

function serializeProp(p) {
  if (!p.dirty && typeof p.raw === "string") return p.raw;
  return serializePropValue(p.tag, p.value);
}

// Serialize a place model back to .rbxlx/.rbxmx text. Untouched properties
// keep their verbatim inner XML, so unknown/Studio-specific types survive.
export function serializePlaceXml(model) {
  const lines = [];
  const attrs = (model.rootAttrs && model.rootAttrs.length
    ? model.rootAttrs
    : [["version", model.version || "4"]]
  )
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
    .join("");
  lines.push(`<roblox${attrs}>`);
  for (const ext of model.externals || []) lines.push(`  <External>${ext}</External>`);
  for (const r of model.roots) serializeNode(r, 1, lines);
  lines.push("</roblox>");
  return lines.join("\n") + "\n";
}

// Reassign referents 0..N-1 in document order (after structural edits).
export function renumberReferents(model) {
  // A-05: iterative pre-order (same assignment sequence as the previous
  // recursion) so deep trees cannot overflow the stack.
  let next = 0;
  const stack = [...(model.roots || [])].reverse();
  while (stack.length) {
    const n = stack.pop();
    n.referent = next++;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  return next;
}
