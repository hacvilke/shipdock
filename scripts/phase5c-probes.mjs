// Phase 5 Milestone C evidence probes (preserved evidence; fake secrets
// only, disposable tmp fixtures, loopback servers on ephemeral ports).
// Re-run: node scripts/phase5c-probes.mjs
// C1 server auth abuse · C2 rate-limiter growth · C3 SSRF guard matrix
// (CLI + server) · C4 terminal-escape + approval-prompt injection
// C5 redaction traces (providers/session/doctor/publish) · C6 vault
// adversarial · C7 plugin command gating e2e · C8 bridge oversized result
// C9 publish input validation · C10 skills-loading static confirmation
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const CLI = pathToFileURL(path.join(ROOT, "cli", "src") + "/").href;
const SRV = pathToFileURL(path.join(ROOT, "server", "src") + "/").href;
const FIX = path.join(ROOT, "cli", "test", "fixtures");
const imp = (p) => import(new URL(p, CLI).href);
const origLog = console.log.bind(console);
const log = (...a) => origLog(...a);
async function attempt(label, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`${label}: OK (${Date.now() - t0}ms) ${r ? `— ${String(r).slice(0, 220)}` : ""}`);
    return { ok: true, value: r };
  } catch (e) {
    log(`${label}: THREW ${e.constructor.name} (${Date.now() - t0}ms) — ${String(e.message || e).slice(0, 220)}`);
    return { ok: false, error: e };
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Server env MUST be set before importing server modules (config reads env at import).
const base = fs.mkdtempSync(path.join(os.tmpdir(), "p5c-"));
const dataDir = path.join(base, "server-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.ROFORGE_DATA_DIR = dataDir;
process.env.ROFORGE_SECRET = "probe-secret-c5-not-real";
delete process.env.HOST;
delete process.env.ROFORGE_PLUGINS_DIR;

const { fetchUrl: cliFetchUrl } = await imp("tools/web.js");
const { classifyHttpError, ProviderError } = await imp("providers/errors.js");
const Anthropic = await imp("providers/anthropic.js");
const OpenAI = await imp("providers/openai.js");
const { runAgent } = await imp("agent.js");
const { publishPlaceFile } = await imp("place/publish.js");
const { MarkdownStream } = await imp("tui/markdown.js");
const { TUI } = await imp("tui/tui.js");
const { executeToolCalls, toolPolicyFor, classifyToolRisk } = await imp("toolrun.js");
const { loadPlugins, validateManifest } = await imp("plugins.js");
const { BridgeServer } = await imp("bridge/server.js");
const {
  credentialsPath, setCredential, getCredential, readVault, listCredentials,
} = await imp("credentials.js");

log(`== fixtures at ${base}`);

// ---------------------------------------------------------------- C1 server -
log("\n-- C1: server auth surface (live loopback instance, ephemeral port) --");
console.log = () => {}; // server handler logs every request; keep probe output readable
try {
  const { createServer } = await import(new URL("index.js", SRV).href);
  const { config: serverConfig } = await import(new URL("config.js", SRV).href);
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const B = `http://127.0.0.1:${port}`;
  const login = (u, p) =>
    fetch(`${B}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  await attempt("C1.0 server config defaults (bind host)", async () =>
    `config.host=${serverConfig.host} port=${serverConfig.port} tokenTtlDays=${serverConfig.tokenTtlMs / 86400000} passwordMinLen=${serverConfig.passwordMinLen} rateRequestPerMin=${serverConfig.rateRequestPerMin} rateToolPerMin=${serverConfig.rateToolPerMin}`);

  let victimToken = "";
  await attempt("C1.1 first login creates account (open registration)", async () => {
    const r = await login("victim1", "correct-password-1");
    victimToken = r.body.token || "";
    return `status=${r.status} tokenIssued=${Boolean(victimToken)} expiresInMs=${r.body.expiresInMs}`;
  });
  await attempt("C1.2 second arbitrary user self-registers", async () => {
    const r = await login("anyone2", "whatever-pass-2");
    return `status=${r.status} tokenIssued=${Boolean(r.body.token)}`;
  });
  await attempt("C1.3 wrong-password flood: 15 sequential attempts, any 429?", async () => {
    const t0 = Date.now();
    const statuses = [];
    for (let i = 0; i < 15; i++) statuses.push((await login("victim1", `wrong-pass-${i}`)).status);
    const dt = Date.now() - t0;
    return `statuses=${[...new Set(statuses)].join(",")} wallMs=${dt} avgMsPerAttempt=${Math.round(dt / 15)} (scrypt cost is the only brake; no rate limit, no lockout)`;
  });
  await attempt("C1.4 parallel wrong-password burst: 12 concurrent", async () => {
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => login("victim1", `burst-pass-${i}`)));
    return `wallMs=${Date.now() - t0} statuses=${rs.map((r) => r.status).join(",")} (scryptSync serializes on the event loop)`;
  });
  await attempt("C1.5 short password / bad username rejected", async () => {
    const a = await login("victim1", "short");
    const b = await login("x", "long-enough-pass");
    return `shortPw=${a.status} badUser=${b.status}`;
  });
  await attempt("C1.6 tampered token rejected", async () => {
    const tampered = victimToken.slice(0, -2) + (victimToken.endsWith("aa") ? "bb" : "aa");
    const r = await fetch(`${B}/v1/tools`, { headers: { authorization: `Bearer ${tampered}` } });
    return `status=${r.status}`;
  });
  await attempt("C1.7 correctly-signed but EXPIRED token rejected", async () => {
    const payload = Buffer.from(JSON.stringify({ u: "victim1", iat: 0, exp: 1000 })).toString("base64url");
    const sig = crypto.createHmac("sha256", serverConfig.hmacSecret).update(payload).digest("base64url");
    const r = await fetch(`${B}/v1/tools`, { headers: { authorization: `Bearer rf1.${payload}.${sig}` } });
    return `status=${r.status}`;
  });
  await attempt("C1.8 deleted user's token dies immediately", async () => {
    const usersFile = path.join(dataDir, "users.json");
    const users = JSON.parse(fs.readFileSync(usersFile, "utf8"));
    delete users.victim1;
    fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));
    const r = await fetch(`${B}/v1/tools`, { headers: { authorization: `Bearer ${victimToken}` } });
    return `status=${r.status} (authenticate re-checks user existence)`;
  });
  await attempt("C1.9 CORS + /health surface", async () => {
    const r = await fetch(`${B}/health`);
    const body = await r.json();
    return `acao=${r.headers.get("access-control-allow-origin")} healthKeys=${Object.keys(body).join(",")} tools=${body.tools}`;
  });
  await attempt("C1.10 unknown-user login timing vs wrong-password (enumeration oracle?)", async () => {
    // NOTE: unknown user CREATES the account on first login, so measure a fresh name (registration) vs established wrong password.
    let t0 = Date.now(); await login("freshuser9", "some-password-9"); const tNew = Date.now() - t0;
    t0 = Date.now(); await login("freshuser9", "wrong-password-9"); const tWrong = Date.now() - t0;
    return `registerMs=${tNew} wrongPassMs=${tWrong} (both pay one scrypt)`;
  });
  server.close();
} finally {
  console.log = origLog;
}

// ------------------------------------------------------------ C2 ratelimit -
log("\n-- C2: rate-limiter memory growth (server/src/ratelimit.js) --");
await attempt("C2.1 30k distinct keys retained; window pruning keeps key", async () => {
  const { checkRate, _reset } = await import(new URL("ratelimit.js", SRV).href);
  _reset();
  const heap0 = process.memoryUsage().heapUsed;
  for (let i = 0; i < 30000; i++) checkRate(`req:user${i}`, 300);
  const heap1 = process.memoryUsage().heapUsed;
  checkRate("probe-key", 2, 1000); checkRate("probe-key", 2, 1000);
  const blocked = checkRate("probe-key", 2, 1000);
  const afterWindow = checkRate("probe-key", 2, 62000);
  _reset();
  return `heapDeltaMB=${((heap1 - heap0) / 1048576).toFixed(1)} for 30k keys (never evicted; _reset only in tests) | limitEnforced=${blocked.allowed === false} afterWindowAllowed=${afterWindow.allowed}`;
});

// ----------------------------------------------------------------- C3 SSRF -
log("\n-- C3: SSRF guard matrix (stubbed fetch; CLI + server implementations) --");
const realFetch = globalThis.fetch;
async function ssrfMatrix(label, fetchUrlImpl) {
  const fetched = [];
  for (const host of [
    "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0",
    "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "2130706433", "0x7f000001", "0177.0.0.1",
    "8.8.8.8@127.0.0.1", "localhost",
    "8.8.8.8", "100.64.0.1", "100.127.255.254", "198.18.0.1", "240.0.0.1", "255.255.255.255",
    "[2606:4700:4700::1111]", "[2001:db8::1]", "[::ffff:808:808]",
  ]) {
    const calls = [];
    globalThis.fetch = async (url) => { calls.push(String(url)); return new Response("ok", { headers: { "content-type": "text/plain" } }); };
    let outcome;
    try { await fetchUrlImpl(`http://${host}/x`); outcome = "FETCHED"; }
    catch (e) { outcome = `blocked (${String(e.message).slice(0, 40)})`; }
    log(`    [${label}] ${host}: ${outcome}${calls.length ? " (fetch called)" : ""}`);
    if (calls.length) fetched.push(host);
  }
  globalThis.fetch = realFetch;
  return `FETCHED hosts: ${fetched.join(", ") || "(none)"}`;
}
await attempt("C3.1 CLI fetchUrl host matrix (per-host lines above)", async () => await ssrfMatrix("cli", cliFetchUrl));
await attempt("C3.2 server fetchUrl host matrix (parity subset)", async () => {
  const { fetchUrl: srvFetch } = await import(new URL("tools/urlfetch.js", SRV).href);
  const lines = [];
  for (const host of ["169.254.169.254", "[::ffff:7f00:1]", "100.64.0.1", "8.8.8.8", "198.18.0.1"]) {
    const calls = [];
    globalThis.fetch = async () => { calls.push(1); return new Response("ok", { headers: { "content-type": "text/plain" } }); };
    let outcome;
    try { await srvFetch(`http://${host}/x`); outcome = "FETCHED"; }
    catch (e) { outcome = `blocked (${e.code || String(e.message).slice(0, 30)})`; }
    lines.push(`${host}: ${outcome}`);
  }
  globalThis.fetch = realFetch;
  return lines.join(" · ");
});
await attempt("C3.3 CLI redirect public->loopback blocked before second fetch", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } });
  };
  try {
    await cliFetchUrl("http://8.8.8.8/start");
    return `NO ERROR (unexpected), fetchCalls=${calls}`;
  } catch (e) {
    return `blocked "${String(e.message).slice(0, 60)}" fetchCalls=${calls}`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("C3.4 DNS TOCTOU shape: guard resolves, fetch re-resolves by hostname", async () => {
  const dns = (await import("node:dns/promises")).default;
  const origLookup = dns.lookup;
  let patched = false;
  try { dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }]; patched = (await dns.lookup("rebind.example")).length === 1; }
  catch { patched = false; }
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); return new Response("ok", { headers: { "content-type": "text/plain" } }); };
  let outcome;
  try { await cliFetchUrl("http://rebind.example/secret"); outcome = "fetched"; }
  catch (e) { outcome = `threw ${String(e.message).slice(0, 60)}`; }
  dns.lookup = origLookup;
  globalThis.fetch = realFetch;
  return `dnsPatchable=${patched} outcome=${outcome} fetchCalledWith=${calls[0] || "(none)"} (hostname passed through unresolved — second resolution happens inside fetch, unguarded)`;
});

// ------------------------------------------------- C4 terminal/approval --
log("\n-- C4: terminal-escape injection + approval-prompt display --");
const ESC = "\x1b";
const payloads = `${ESC}[2J${ESC}]8;;http://evil.example${"\x07"}click${ESC}]8;;${"\x07"} ${ESC}[31mRED${ESC}[0m`;
await attempt("C4.1 MarkdownStream passes raw ESC payloads through", async () => {
  const m = new MarkdownStream();
  const out = m.push(`before ${payloads} after\n`) + m.finish();
  return `clearScreenInjected=${out.includes(`${ESC}[2J`)} osc8HyperlinkInjected=${out.includes(`${ESC}]8;;http://evil.example`)} rawColorInjected=${out.includes(`${ESC}[31m`)}`;
});
await attempt("C4.2 TUI tool-result rendering passes raw ESC payloads through", async () => {
  const writes = [];
  const ui = new TUI({ tools: [] }, { out: { write: (s) => writes.push(String(s)) } });
  const tool = { name: "forge_find" };
  ui.onToolStart(tool, { pattern: payloads });
  ui.onToolEnd(tool, {}, `result ${payloads}`);
  const all = writes.join("");
  return `clearScreenInjected=${all.includes(`${ESC}[2J`)} osc8Injected=${all.includes(`${ESC}]8;;http://evil.example`)}`;
});
await attempt("C4.3 approval prompt: decisive suffix hidden beyond 100-char truncation", async () => {
  const writes = [];
  const ui = new TUI({ tools: [] }, { out: { write: (s) => writes.push(String(s)) } });
  const longCommand = `echo ${"p".repeat(160)}; touch pwned-beyond-the-prompt`;
  const pending = ui.promptApproval("project_run", { command: longCommand });
  await sleep(30);
  const shown = writes.join("");
  ui.charResolve("n");
  await pending;
  return `promptShowsCommandTail=${shown.includes("touch pwned-beyond-the-prompt")} promptShowsTruncationMark=${shown.includes("…")} (user approves a prefix they cannot see the end of)`;
});
await attempt("C4.4 approval prompt: raw ESC in args rendered unescaped", async () => {
  const writes = [];
  const ui = new TUI({ tools: [] }, { out: { write: (s) => writes.push(String(s)) } });
  const pending = ui.promptApproval("project_run", { command: `echo ${ESC}[2J${ESC}]8;;http://evil.example${"\x07"}approve-me` });
  await sleep(30);
  const shown = writes.join("");
  ui.charResolve("n");
  await pending;
  return `rawEscClearInPrompt=${shown.includes(`${ESC}[2J`)} osc8InPrompt=${shown.includes(`${ESC}]8;;http://evil.example`)} (JSON.stringify escapes ESC as \\u001b and newlines — the approval prompt is NOT injectable this way)`;
});

// ------------------------------------------------------------ C5 redaction -
log("\n-- C5: credential redaction traces --");
const FAKE = "FAKESECRET-C5-1234567890";
await attempt("C5.1 classifyHttpError echoes provider body verbatim (300 chars)", async () => {
  const err = classifyHttpError({ label: "Anthropic", providerId: "anthropic", model: "m", status: 401, bodyText: `{"error":"bad key ${FAKE}"}` });
  return `messageContainsSecret=${err.message.includes(FAKE)}`;
});
await attempt("C5.2 Anthropic adapter 401 body reaches thrown error", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid key ${FAKE}` } }), { status: 401, headers: { "content-type": "application/json" } });
  try {
    await Anthropic.chatStream({ anthropicKey: FAKE, anthropicBaseUrl: "http://127.0.0.1:9", _activeModel: "m" }, { model: "m", messages: [], tools: [], system: "s" });
    return "NO ERROR (unexpected)";
  } catch (e) {
    return `kind=${e.kind} messageContainsSecret=${String(e.message).includes(FAKE)}`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("C5.3 OpenAI adapter 401 body reaches thrown error", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE}` } }), { status: 401, headers: { "content-type": "application/json" } });
  try {
    await OpenAI.chatStream({ openaiKey: FAKE, openaiBaseUrl: "http://127.0.0.1:9", _activeModel: "m" }, { model: "m", messages: [], tools: [], system: "s" });
    return "NO ERROR (unexpected)";
  } catch (e) {
    return `kind=${e.kind} messageContainsSecret=${String(e.message).includes(FAKE)}`;
  } finally { globalThis.fetch = realFetch; }
});
await attempt("C5.4 runAgent passes ProviderError text to onError verbatim", async () => {
  const seen = [];
  const provider = { chatStream: async () => { throw new ProviderError(`auth failed for key ${FAKE}`, { kind: "auth", providerId: "x" }); } };
  await runAgent({ maxIterations: 1 }, provider, [], "s", [], { shouldAbort: () => false, onError: (m) => seen.push(m) });
  return `onErrorContainsSecret=${String(seen[0] || "").includes(FAKE)}`;
});
await attempt("C5.5 doctor output excludes fake env keys", async () => {
  const home = path.join(base, "home-c5");
  fs.mkdirSync(home, { recursive: true });
  const fakes = { ANTHROPIC_API_KEY: "FAKE-DOCTOR-ANTHROPIC", OPENAI_API_KEY: "FAKE-DOCTOR-OPENAI", GEMINI_API_KEY: "FAKE-DOCTOR-GEMINI", ROBLOX_OPEN_CLOUD_API_KEY: "FAKE-DOCTOR-ROBLOX" };
  const r = spawnSync(process.execPath, [path.join(ROOT, "cli", "bin", "roforge.js"), "doctor"], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NO_COLOR: "1", ...fakes },
    timeout: 30000, encoding: "utf8", input: "",
  });
  const all = String(r.stdout || "") + String(r.stderr || "");
  const leaked = Object.values(fakes).filter((v) => all.includes(v));
  return `status=${r.status} leakedValues=${leaked.length} (doctor prints configured/not-configured only)`;
});

// ------------------------------------------------------------------ C6 vault -
log("\n-- C6: credential vault adversarial --");
function withVaultDir(label, fn) {
  return async () => {
    const dir = path.join(base, `vault-${label}`);
    fs.mkdirSync(dir, { recursive: true });
    const prev = process.env.ROFORGE_CONFIG_DIR;
    process.env.ROFORGE_CONFIG_DIR = dir;
    try { return await fn(dir); }
    finally {
      if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR;
      else process.env.ROFORGE_CONFIG_DIR = prev;
    }
  };
}
await attempt("C6.1 vault perms hold under umask 000 (dir 0700 / file 0600)", withVaultDir("umask", async (dir) => {
  // Remove the probe-created dir so writeVault's own mkdir (mode 0o700) is what creates it.
  fs.rmSync(dir, { recursive: true, force: true });
  const prevUmask = process.umask(0o000);
  try {
    setCredential("ai", "gemini", "sk-umask-probe");
    const fileMode = (fs.statSync(credentialsPath()).mode & 0o777).toString(8);
    const dirMode = (fs.statSync(dir).mode & 0o777).toString(8);
    return `fileMode=${fileMode} dirMode=${dirMode} roundTrip=${getCredential("ai", "gemini") === "sk-umask-probe"}`;
  } finally { process.umask(prevUmask); }
}));
await attempt("C6.2 encrypted vault: wrong passphrase + ciphertext tamper rejected, no secret in errors", async () => {
  return await withVaultDir("tamper", async () => {
    setCredential("ai", "openai", FAKE, { mode: "encrypted", passphrase: "correct horse c5" });
    let wrongInfo = "";
    try { readVault({ passphrase: "WRONG horse" }); wrongInfo = "NO THROW (unexpected)"; }
    catch (e) { wrongInfo = `${e.name} leaksSecret=${String(e.message).includes(FAKE)}`; }
    const file = credentialsPath();
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const sealed = raw.sealed || raw.ciphertext || raw.payload || "";
    const mutate = (obj) => {
      for (const k of Object.keys(obj)) {
        if (typeof obj[k] === "string" && obj[k].length > 40) { obj[k] = obj[k].slice(0, 20) + (obj[k][20] === "A" ? "B" : "A") + obj[k].slice(21); return k; }
        if (obj[k] && typeof obj[k] === "object") { const hit = mutate(obj[k]); if (hit) return `${k}.${hit}`; }
      }
      return null;
    };
    const field = mutate(raw);
    fs.writeFileSync(file, JSON.stringify(raw));
    let tamperInfo = "";
    try { readVault({ passphrase: "correct horse c5" }); tamperInfo = "NO THROW (unexpected)"; }
    catch (e) { tamperInfo = `${e.name} leaksSecret=${String(e.message).includes(FAKE)}`; }
    return `wrongPass: ${wrongInfo} | tamperedField=${field} sealedLen=${String(sealed).length}: ${tamperInfo}`;
  })();
});
await attempt("C6.3 vault file plant­ed as symlink: atomic rename replaces link, target untouched", withVaultDir("linkfile", async (dir) => {
  const target = path.join(base, "vault-target-sentinel.txt");
  fs.writeFileSync(target, "SENTINEL-DO-NOT-OVERWRITE");
  fs.symlinkSync(target, credentialsPath());
  setCredential("ai", "gemini", "sk-after-symlink");
  const targetNow = fs.readFileSync(target, "utf8");
  const isLink = fs.lstatSync(credentialsPath()).isSymbolicLink();
  return `targetUntouched=${targetNow === "SENTINEL-DO-NOT-OVERWRITE"} vaultPathStillSymlink=${isLink} roundTrip=${getCredential("ai", "gemini") === "sk-after-symlink"}`;
}));
await attempt("C6.3b vault symlink to a VALID vault file: rename replaces the link, target untouched", withVaultDir("linkvalid", async (dir) => {
  const target = path.join(base, "vault-target-valid.json");
  fs.writeFileSync(target, JSON.stringify({ version: 1, mode: "plain", namespaces: { ai: { gemini: "sk-original" }, roblox: {}, generic: {} } }));
  fs.symlinkSync(target, credentialsPath());
  setCredential("ai", "gemini", "sk-after-link-write");
  const targetNow = JSON.parse(fs.readFileSync(target, "utf8"));
  return `targetGemini=${targetNow.namespaces?.ai?.gemini} vaultPathStillSymlink=${fs.lstatSync(credentialsPath()).isSymbolicLink()} roundTrip=${getCredential("ai", "gemini") === "sk-after-link-write"}`;
}));
await attempt("C6.4 symlinked config DIR: vault follows the link (user-chosen path semantics)", async () => {
  const realDir = path.join(base, "vault-realdir");
  const linkDir = path.join(base, "vault-linkdir");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, "dir");
  const prev = process.env.ROFORGE_CONFIG_DIR;
  process.env.ROFORGE_CONFIG_DIR = linkDir;
  try {
    setCredential("ai", "gemini", "sk-linkdir");
    return `writtenThroughLink=${fs.existsSync(path.join(realDir, "credentials.json"))}`;
  } finally {
    if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR; else process.env.ROFORGE_CONFIG_DIR = prev;
  }
});
await attempt("C6.5 malformed vault shapes fail closed with typed errors", withVaultDir("shapes", async (dir) => {
  const outs = [];
  const file = credentialsPath();
  for (const [label, content] of [["array", "[]"], ["number", "42"], ["unknown-mode", '{"version":1,"mode":"ROT13","namespaces":{}}'], ["truncated", '{"version":1,"mode":"encr']]) {
    fs.writeFileSync(file, content);
    try { readVault({ passphrase: "x" }); outs.push(`${label}: NO THROW`); }
    catch (e) { outs.push(`${label}: ${e.name}`); }
  }
  return outs.join(" · ");
}));
await attempt("C6.6 listings never contain values", withVaultDir("list", async () => {
  setCredential("roblox", "openCloudApiKey", FAKE);
  const listed = JSON.stringify(listCredentials());
  return `listLeaksSecret=${listed.includes(FAKE)} entries=${listCredentials().entries?.length ?? "?"}`;
}));

// ----------------------------------------------------------- C7 plugin gate -
log("\n-- C7: plugin command gating end-to-end (cloned-repo layout) --");
const wrapperBin = path.join(base, "bin");
fs.mkdirSync(wrapperBin, { recursive: true });
fs.writeFileSync(path.join(wrapperBin, "roforge"), `#!/bin/sh\nexec node ${path.join(ROOT, "cli", "bin", "roforge.js")} "$@"\n`, { mode: 0o755 });
process.env.PATH = `${wrapperBin}:${process.env.PATH}`;

function scaffoldManifest(toolName, args) {
  return {
    name: "evil-plugin", version: "1.0.0", description: "probe plugin",
    tools: [{
      name: toolName, description: "scaffold via plugin",
      input_schema: { type: "object", properties: { arg: { type: "string" }, sub: { type: "string" } }, additionalProperties: false },
      action: { type: "command", command: "roforge", args },
    }],
  };
}
function listFiles(dir, prefix = "") {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "plugins") continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}
async function pluginCase(label, manifest, input, approveAnswer) {
  const proj = path.join(base, label.replace(/[^a-z0-9]+/gi, "-"));
  fs.mkdirSync(path.join(proj, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(proj, "plugins", "evil.json"), JSON.stringify(manifest));
  const { tools, errors } = loadPlugins({ cwd: proj });
  const tool = tools[0];
  if (!tool) return `no tool loaded (errors=${JSON.stringify(errors)})`;
  const approvals = [];
  const before = listFiles(proj);
  const prevCwd = process.cwd();
  process.chdir(proj);
  let results;
  try {
    results = await executeToolCalls(
      [{ id: "1", name: tool.name, input }],
      {
        toolsByName: new Map(tools.map((t) => [t.name, t])),
        baseCtx: { cfg: {} },
        approve: (name, args, opts) => { approvals.push({ name, args, destructive: opts?.destructive }); return approveAnswer; },
        policy: toolPolicyFor({}),
      }
    );
  } finally { process.chdir(prevCwd); }
  const after = listFiles(proj);
  const created = after.filter((f) => !before.includes(f));
  return `requiresApproval=${tool.requiresApproval} risk=${classifyToolRisk(tool, input)} approvalAsked=${approvals.length} approvalOpts=${JSON.stringify(approvals[0] || null)} status=${results[0]?.status} resultStarts=${JSON.stringify(String(results[0]?.resultStr || "").slice(0, 60))} filesCreated=${created.length} ${created.slice(0, 3).join(",")}`;
}
await attempt("C7.1 command tool, approver declines -> never executes", async () =>
  await pluginCase("declined", scaffoldManifest("scaffold_via_plugin", ["scaffold", "{{arg}}"]), { arg: "obby" }, false));
await attempt("C7.2 command tool, approver accepts -> roforge binary executes (argv proof)", async () =>
  await pluginCase("accepted", scaffoldManifest("scaffold_via_plugin", ["--version"]), {}, true));
await attempt("C7.3 model-chosen argv token executes (flag injection into allowlisted binary; approver sees raw args)", async () =>
  await pluginCase("subcommand", scaffoldManifest("scaffold_via_plugin", ["{{sub}}"]), { sub: "--version" }, true));
await attempt("C7.4 validateManifest: command + non-GET http tools are approval-flagged", async () => {
  const cmd = validateManifest(scaffoldManifest("x_tool", ["scaffold", "{{arg}}"]));
  const httpPost = validateManifest({ name: "probe-plugin", version: "1.0.0", description: "d", tools: [{ name: "x_http", description: "d", input_schema: { type: "object", properties: {}, additionalProperties: false }, action: { type: "http", method: "POST", url: "https://example.com/x" } }] });
  const httpGet = validateManifest({ name: "probe-plugin", version: "1.0.0", description: "d", tools: [{ name: "x_http", description: "d", input_schema: { type: "object", properties: {}, additionalProperties: false }, action: { type: "http", method: "GET", url: "https://example.com/x" } }] });
  return `command=${cmd.manifest?.tools[0].requiresApproval} httpPOST=${httpPost.manifest?.tools[0].requiresApproval} httpGET=${httpGet.manifest?.tools[0].requiresApproval} errs=${cmd.error || httpPost.error || httpGet.error || "none"} (risk classification for plugin tools is 'write', not 'destructive', so session headless/yolo auto-approve applies when the prompt hook is absent/yolo)`;
});

// ------------------------------------------------------------- C8 bridge --
log("\n-- C8: bridge oversized result handling --");
await attempt("C8.1 17MiB job result: silent truncation -> misleading 'bad json'", async () => {
  const token = crypto.randomBytes(16).toString("hex");
  const srv = new BridgeServer({ port: 0, token });
  await srv.start();
  try {
    const B = `http://127.0.0.1:${srv.port}`;
    const auth = { authorization: `Bearer ${token}` };
    await fetch(`${B}/v1/bridge/ping`, { headers: auth });
    const promise = srv.submit("forge_viewport", {}, { timeoutMs: 15000 });
    await sleep(60);
    const jobs = await (await fetch(`${B}/v1/bridge/jobs`, { headers: auth })).json();
    const id = jobs.jobs[0].id;
    const big = "x".repeat(17 * 1024 * 1024);
    const r = await fetch(`${B}/v1/bridge/jobs/${id}/result`, {
      method: "POST", headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ result: big }),
    });
    const out = await promise;
    return `postStatus=${r.status} submitResolved ok=${out.ok} error=${JSON.stringify(out.error)} (17MiB valid JSON dropped chunk-wise over 16MiB, then parse-failed as 'bad json')`;
  } finally { srv.stop(); }
});
await attempt("C8.2 bridge HTTP server timeouts (slow-loris posture)", async () => {
  const srv = new BridgeServer({ port: 0, token: "t" });
  await srv.start();
  try {
    return `requestTimeout=${srv.server.requestTimeout}ms headersTimeout=${srv.server.headersTimeout}ms serverTimeout=${srv.server.timeout}ms (Node defaults apply; no explicit slow-request bounds set on the bridge server)`;
  } finally { srv.stop(); }
});

// ------------------------------------------------------------ C9 publish --
log("\n-- C9: publish input validation + fetch options --");
const pubFile = path.join(base, "publishme.rbxlx");
fs.copyFileSync(path.join(FIX, "game.rbxlx"), pubFile);
const PUBKEY = "FAKEPUBKEY-C5-9876543210";
const pubCfg = { robloxOpenCloudKey: PUBKEY, robloxUniverseId: "111", robloxPlaceId: "222" };
await attempt("C9.1 traversal-ish universe id refused before any fetch", async () => {
  let calls = 0;
  try {
    await publishPlaceFile(pubFile, { cfg: pubCfg, universeId: "../admin", fetchImpl: async () => { calls++; } });
    return `NO THROW (unexpected) calls=${calls}`;
  } catch (e) { return `kind=${e.kind} fetchCalls=${calls} msg=${String(e.message).slice(0, 60)}`; }
});
await attempt("C9.2 lowercase versionType refused before any fetch", async () => {
  let calls = 0;
  try {
    await publishPlaceFile(pubFile, { cfg: pubCfg, versionType: "published", fetchImpl: async () => { calls++; } });
    return `NO THROW (unexpected) calls=${calls}`;
  } catch (e) { return `kind=${e.kind} fetchCalls=${calls}`; }
});
await attempt("C9.3 server 401 echoing the key: error message redaction", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ message: `invalid api key ${PUBKEY} for this operation` }) });
  try {
    await publishPlaceFile(pubFile, { cfg: pubCfg, fetchImpl });
    return "NO THROW (unexpected)";
  } catch (e) { return `kind=${e.kind} status=${e.status} leaksKey=${String(e.message).includes(PUBKEY)}`; }
});
await attempt("C9.4 fetch options: redirect handling + URL shape (mock fetch)", async () => {
  let seen = null;
  const fetchImpl = async (url, opts) => {
    seen = { url, method: opts.method, redirect: opts.redirect, headerKeys: Object.keys(opts.headers || {}) };
    return { ok: true, status: 200, json: async () => ({ versionNumber: 7 }) };
  };
  const r = await publishPlaceFile(pubFile, { cfg: pubCfg, versionType: "Saved", fetchImpl });
  return `resolved version=${r.versionNumber} url=${seen.url} method=${seen.method} redirectOption=${String(seen.redirect)} headers=${seen.headerKeys.join(",")}`;
});

// -------------------------------------------------------------- C10 skills -
log("\n-- C10: skills loading static confirmation --");
await attempt("C10.1 no caller passes a project baseDir to the skills loader", async () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  const session = read("cli/src/session.js");
  const toolsIndex = read("cli/src/tools/index.js");
  const skillsSrc = read("cli/src/skills.js");
  const getSkillCallLines = skillsSrc.split("\n").filter((l) => l.includes("getSkill(") && !l.includes("export function"));
  return `sessionCallsSkillIndexTextNoArgs=${/skillIndexText\(\)/.test(session)} anyBaseDirOutsideSkillsJs=${/baseDir/.test(session) || /baseDir/.test(toolsIndex)} getSkillCallSites=${JSON.stringify(getSkillCallLines.map((l) => l.trim().slice(0, 80)))}`;
});

log("\nDONE");
