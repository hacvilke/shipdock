// Shared project-path confinement (Phase 5 A-01/A-16 fix).
//
// Every tool that touches project files MUST resolve user-supplied paths
// through safeJoin() from this module — never a local lexical copy. The
// check is two-layered:
//   1. lexical: the resolved absolute path must be within the root;
//   2. realpath: after resolving symlinks component-by-component, the
//      target must still be within the realpath of the root. This stops
//      symlink escapes (file, directory, and dangling links) that a
//      purely lexical check passes.
// The returned path is the lexical absolute path, so legitimate symlinked
// project roots keep working and returned paths are unchanged.
import fs from "node:fs";
import path from "node:path";

export function isWithin(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

// Resolve symlinks component-by-component over the existing prefix
// (realpath(1) without strict mode): dangling final links resolve to
// their target path, and a missing tail is appended lexically. Symlink
// loops stop after a bounded number of hops and fall back to lexical.
function resolveReal(absPath) {
  let current = path.resolve(absPath);
  for (let hop = 0; hop < 40; hop++) {
    const parts = current.split(path.sep).filter(Boolean);
    let prefix = path.parse(current).root;
    let restarted = false;
    for (let i = 0; i < parts.length; i++) {
      prefix = path.join(prefix, parts[i]);
      let stat;
      try {
        stat = fs.lstatSync(prefix);
      } catch {
        return current; // missing tail — the rest is lexical
      }
      if (!stat.isSymbolicLink()) continue;
      let dest;
      try {
        dest = fs.readlinkSync(prefix);
      } catch {
        return current;
      }
      current = path.resolve(path.dirname(prefix), dest, ...parts.slice(i + 1));
      restarted = true;
      break;
    }
    if (!restarted) return current;
  }
  return current;
}

// Non-throwing containment test for directory walks: true when absPath's
// real location is inside root's real location (symlinks resolved).
export function isWithinRoot(root, absPath) {
  return isWithin(resolveReal(path.resolve(root)), resolveReal(path.resolve(absPath)));
}

export function safeJoin(root, p) {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, p);
  if (!isWithin(absRoot, abs)) throw new Error(`path escapes the project root: ${p}`);
  if (!isWithin(resolveReal(absRoot), resolveReal(abs))) {
    throw new Error(`path escapes the project root: ${p}`);
  }
  return abs;
}
