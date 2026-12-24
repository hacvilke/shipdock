// Phase 5 Milestone A evidence probes (preserved evidence; fake secrets
// only, disposable tmp fixtures). Re-run: node scripts/phase5a-probes.mjs
// P1 symlink escape (project_read/write) · P2 bridge auth · P3 SSRF guard
// P4 corrupt tasks journal · P6 deep-nesting XML parse.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { fileURLToPath, pathToFileURL } from "node:url";
const CLI = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "src") + "/").href;
const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5a-"));

// ---- P1: symlink escape through project tools (safeJoin has no realpath)
const { projectTools } = await import(new URL("tools/project.js", CLI));
const proj = path.join(base, "proj");
fs.mkdirSync(proj);
fs.writeFileSync(path.join(base, "secret.txt"), "OUTSIDE-SECRET");
fs.symlinkSync(path.join(base, "secret.txt"), path.join(proj, "link.txt"));
const byName = (n) => projectTools({ cwd: proj }).find((t) => t.name === n);
try {
  const out = await byName("project_read").execute({ path: "link.txt" });
  console.log("P1 project_read via symlink:", out.includes("OUTSIDE-SECRET") ? "ESCAPED (outside content returned)" : `other: ${String(out).slice(0, 80)}`);
} catch (e) {
  console.log("P1 project_read blocked:", e.message.slice(0, 100));
}
fs.mkdirSync(path.join(base, "outside-dir"));
fs.symlinkSync(path.join(base, "outside-dir"), path.join(proj, "linkdir"), "dir");
try {
  await byName("project_write").execute({ path: "linkdir/pwned.txt", content: "pwned" });
  console.log("P1b project_write via symlink dir:", fs.existsSync(path.join(base, "outside-dir", "pwned.txt")) ? "ESCAPED (file created outside project)" : "not created outside");
} catch (e) {
  console.log("P1b project_write blocked:", e.message.slice(0, 100));
}

// ---- P2: bridge auth (no token / wrong token / correct token)
const { BridgeServer } = await import(new URL("bridge/server.js", CLI));
const bridge = new BridgeServer({ port: 0, host: "127.0.0.1", token: "test-token-123" });
await bridge.start();
const bport = bridge.port;
async function bprobe(p, token) {
  const r = await fetch(`http://127.0.0.1:${bport}${p}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return r.status;
}
console.log("P2 /health noauth:", await bprobe("/health"));
console.log("P2 /v1/bridge/ping noauth:", await bprobe("/v1/bridge/ping"));
console.log("P2 /v1/bridge/ping wrong-token:", await bprobe("/v1/bridge/ping", "nope"));
console.log("P2 /v1/bridge/ping correct-token:", await bprobe("/v1/bridge/ping", "test-token-123"));
bridge.stop();

// ---- P3: url_fetch SSRF guard vs loopback spellings
const { fetchUrl } = await import(new URL("tools/web.js", CLI));
const srv = http.createServer((req, res) => {
  res.setHeader("content-type", "text/plain");
  res.end("LOCAL-SECRET-SERVER");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const lp = srv.address().port;
for (const u of [`http://127.0.0.1:${lp}/`, `http://0.0.0.0:${lp}/`, `http://[::1]:${lp}/`]) {
  try {
    const out = await fetchUrl(u);
    console.log("P3", u.replace(/:[0-9]+/, ":PORT"), "=> FETCHED:", String(out).slice(0, 50));
  } catch (e) {
    console.log("P3", u.replace(/:[0-9]+/, ":PORT"), "=> blocked:", e.message.slice(0, 90));
  }
}
srv.close();

// ---- P4: corrupt tasks journal
const { loadTasks } = await import(new URL("tasks.js", CLI));
const proj2 = path.join(base, "proj2");
fs.mkdirSync(path.join(proj2, ".shipdock"), { recursive: true });
fs.writeFileSync(path.join(proj2, ".shipdock", "tasks.json"), "{corrupt!!");
try {
  const t = loadTasks(proj2);
  console.log("P4 loadTasks(corrupt) =>", Array.isArray(t) ? `array len ${t.length} (silently empty)` : typeof t);
} catch (e) {
  console.log("P4 loadTasks THREW:", `${e.constructor.name}: ${e.message}`.slice(0, 120));
}

// ---- P6: deeply nested XML place parse (recursion / stack safety)
const { parsePlaceFile } = await import(new URL("place/build.js", CLI));
const depth = 20000;
const nested = `<roblox version="4">${"<Item class=\"Folder\">".repeat(depth)}${"</Item>".repeat(depth)}</roblox>`;
const deepFile = path.join(base, "deep.rbxlx");
fs.writeFileSync(deepFile, nested);
const t0 = Date.now();
try {
  const m = parsePlaceFile(deepFile);
  console.log(`P6 depth ${depth} parsed in ${Date.now() - t0}ms; roots=${m.roots?.length}`);
} catch (e) {
  console.log(`P6 depth ${depth} threw ${e.constructor.name} after ${Date.now() - t0}ms: ${String(e.message).slice(0, 120)}`);
}

fs.rmSync(base, { recursive: true, force: true });
console.log("DONE");
process.exit(0);
