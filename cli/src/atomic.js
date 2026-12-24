// Atomic file writes + corrupt-store quarantine (Phase 5 A-03 fix).
//
// writeFileAtomicSync writes to a tmp file in the destination directory
// and rename()s it over the target: a crash or power loss mid-write can
// only ever damage the tmp file, never the live store. This is the same
// pattern transactions.js and the credential vault already used; config,
// tasks, project files, and place builds now share it.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function writeFileAtomicSync(file, data, { mode } = {}) {
  // Preserve read-only semantics: rename() would happily replace a
  // chmod-444 file in a writable directory, which direct writes refused.
  if (fs.existsSync(file)) {
    try {
      fs.accessSync(file, fs.constants.W_OK);
    } catch {
      const err = new Error(`EACCES: permission denied, open '${file}'`);
      err.code = "EACCES";
      throw err;
    }
  }
  const tmp = `${file}.shipdock-tmp-${randomUUID().slice(0, 8)}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, data, mode === undefined ? {} : { mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
  return file;
}

// Move a corrupt store file aside (preserving its bytes for manual
// recovery) so loaders can fail soft without silently discarding data.
// Best-effort: never throws.
export function quarantineCorruptFile(file) {
  try {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    /* best effort — the loader still fails soft */
  }
}
