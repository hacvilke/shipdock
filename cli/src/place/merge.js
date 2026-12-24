// ShipDock model merging — integrate a model file (.rbxmx/.rbxm, or a place
// subtree) into an existing place at a target path, preserving everything
// already there. This is the "import this model into my game" workflow,
// done on files without opening Studio.
//
// Policies (explicit, never silent):
//   onClash "error"  (default) refuse if a same-name child already exists
//   onClash "suffix" rename the incoming root Name_2, Name_3, …
//   onClash "replace" remove the existing child first (reported)
//
// Missing target containers are created as Folders (reported). The merged
// model is still just a model — the caller builds/saves it (XML targets
// keep full fidelity; see build.js for binary notes).
import { makeNode, setProp, linkParents, pathOf, walkAll } from "./model.js";

export // Fresh referents for a cloned subtree: incoming models number from 0, so
// pasting them verbatim collides with the base place (validateModel would
// — correctly — refuse the build). Remap internal Referent properties too;
// references to instances OUTSIDE the clone are left untouched.
function renumberClone(baseModel, clone) {
  let maxRef = -1;
  walkAll(baseModel.roots, (n) => {
    if (typeof n.referent === "number" && n.referent > maxRef) maxRef = n.referent;
  });
  const remap = new Map();
  walkAll([clone], (n) => {
    if (typeof n.referent === "number") remap.set(n.referent, ++maxRef);
  });
  walkAll([clone], (n) => {
    if (typeof n.referent === "number") n.referent = remap.get(n.referent);
    for (const rec of n.properties.values()) {
      if (rec.tag === "Referent" && remap.has(rec.value)) rec.value = remap.get(rec.value);
      else if (rec.tag === "Ref" && typeof rec.value === "string" && remap.has(Number(rec.value))) {
        rec.value = String(remap.get(Number(rec.value)));
        rec.dirty = true;
      }
    }
  });
  return clone;
}

function cloneNodeDeep(node) {
  const copy = makeNode(node.className, { referent: node.referent });
  copy.name = node.name;
  for (const [k, rec] of node.properties) {
    copy.properties.set(k, {
      ...rec,
      value: rec.value && typeof rec.value === "object" ? structuredClone(rec.value) : rec.value,
    });
  }
  copy.children = node.children.map(cloneNodeDeep);
  return copy;
}

function ensureContainerPath(baseModel, intoPath) {
  const createdParents = [];
  if (!intoPath) return { target: null, createdParents };
  const parts = intoPath.split(".").filter(Boolean);
  if (parts[0] === "game") parts.shift();
  let parent = null;
  let current = baseModel.roots;
  let walked = [];
  for (const seg of parts) {
    let node = current.find((n) => (n.name || n.className) === seg);
    if (!node) {
      node = makeNode("Folder");
      node.name = seg;
      setProp(node, "Name", { name: "Name", tag: "string", value: seg, raw: undefined, dirty: true });
      if (parent) parent.children.push(node);
      else baseModel.roots.push(node);
      createdParents.push([...walked, seg].join("."));
    }
    walked.push(seg);
    parent = node;
    current = node.children;
  }
  return { target: parent, createdParents };
}

// Merge every root of `incomingModel` into `baseModel` under `intoPath`
// (default: DataModel root level, beside the services — for place models
// merging into places pass an explicit container like "ServerStorage.Models").
// Mutates baseModel. Returns a report.
export function mergeModelIntoPlace(baseModel, incomingModel, { intoPath = "", onClash = "error" } = {}) {
  if (!["error", "suffix", "replace"].includes(onClash)) {
    throw new Error(`onClash must be error|suffix|replace, got "${onClash}"`);
  }
  const { target, createdParents } = ensureContainerPath(baseModel, intoPath);
  const siblings = () => (target ? target.children : baseModel.roots);
  const report = { merged: [], renamed: [], replaced: [], createdParents, intoPath: intoPath || "(DataModel root)" };

  for (const root of incomingModel.roots) {
    const clone = renumberClone(baseModel, cloneNodeDeep(root));
    const clash = siblings().find((n) => (n.name || n.className) === (clone.name || clone.className));
    if (clash) {
      if (onClash === "error") {
        const where = target ? pathOf(target) : "(DataModel root)";
        throw new Error(
          `merge refused: "${clone.name || clone.className}" already exists under ${where}. ` +
            `Re-run with onClash "suffix" (rename incoming) or "replace" (swap it out).`
        );
      }
      if (onClash === "replace") {
        const list = siblings();
        list.splice(list.indexOf(clash), 1);
        report.replaced.push(pathOf(clash));
      } else {
        const baseName = clone.name || clone.className;
        let i = 2;
        while (siblings().some((n) => (n.name || n.className) === `${baseName}_${i}`)) i++;
        clone.name = `${baseName}_${i}`;
        setProp(clone, "Name", { name: "Name", tag: "string", value: clone.name, raw: undefined, dirty: true });
        report.renamed.push({ from: baseName, to: clone.name });
      }
    }
    if (target) target.children.push(clone);
    else baseModel.roots.push(clone);
    report.merged.push(pathOf(clone));
  }

  for (const r of baseModel.roots) linkParents(r);
  return report;
}
