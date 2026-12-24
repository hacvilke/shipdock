// Hidden stdin prompt for secrets (API keys, vault passphrases).
//
// Extracted from bin/shipdock.js `login` (Phase 4E) so the credentials
// commands share the exact same behaviour: raw mode hides typed input
// on TTYs; legacy consoles without raw mode fall back to a visible
// paste instead of crashing. Writes the label to stderr so stdout
// stays clean for piped output. Returns the entered text (raw-mode
// input is returned as typed; the fallback path is trimmed).
export async function promptHidden(label) {
  process.stderr.write(label);
  let val = "";
  let raw = false;
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    try {
      process.stdin.setRawMode(true);
      raw = true;
    } catch {
      raw = false;
    }
  }
  if (raw) {
    for await (const chunk of process.stdin) {
      for (const ch of String(chunk)) {
        if (ch === "\r" || ch === "\n" || ch === "\x04") {
          try {
            process.stdin.setRawMode(false);
          } catch {
            /* ignore */
          }
          console.error("");
          return val;
        }
        if (ch === "\x7f" || ch === "\b") val = val.slice(0, -1);
        else if (ch >= " " || ch === "\t") val += ch;
      }
    }
    // stdin ended without Enter (piped input): raw mode was on, restore it.
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* ignore */
    }
    console.error("");
    return val;
  }
  process.stderr.write("(raw input unsupported — paste the value and press Enter)\n");
  for await (const chunk of process.stdin) val += String(chunk);
  return val.trim();
}
