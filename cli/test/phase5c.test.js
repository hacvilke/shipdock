// Phase 5 Milestone C — security regression tests (safe contracts only).
//
// Pin behaviours that must hold now AND after Milestone G fixes: SSRF core
// blocks, server auth round-trips, publish validation/redaction, vault
// fail-closed handling, plugin approval gating, doctor output hygiene.
// Currently-vulnerable behaviours (mapped-IPv6 SSRF bypass, provider-body
// secret echo, terminal-escape pass-through, approval-prompt truncation,
// login flooding) are documented with reproductions in PHASE5_TEST_REPORT.md
// and scripts/phase5c-probes.mjs — G adds tests asserting the fixed behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { fetchUrl } from "../src/tools/web.js";
import { checkRate, _reset } from "../../server/src/ratelimit.js";
import { publishPlaceFile } from "../src/place/publish.js";
import { setCredential, getCredential, readVault, credentialsPath, VaultAuthError, VaultCorruptError } from "../src/credentials.js";
import { validateManifest, loadPlugins } from "../src/plugins.js";
import { executeToolCalls, toolPolicyFor } from "../src/toolrun.js";
import { BridgeServer } from "../src/bridge/server.js";
import { randomToken } from "../src/util.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const realFetch = globalThis.fetch;

// -------------------------------------------------------------- SSRF core -
test("phase5c: url_fetch blocks metadata/link-local and loopback, fetches public IPs", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response("ok", { headers: { "content-type": "text/plain" } });
  };
  try {
    for (const host of ["169.254.169.254", "127.0.0.1", "10.0.0.1", "192.168.1.1", "[::1]", "2130706433"]) {
      await assert.rejects(() => fetchUrl(`http://${host}/latest/meta-data/`), /Blocked/, `${host} must be blocked before fetch`);
    }
    assert.equal(calls.length, 0, "blocked hosts must never reach fetch");
    assert.equal(await fetchUrl("http://8.8.8.8/x"), "ok");
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("phase5c: url_fetch refuses redirect into loopback before fetching it", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } });
  };
  try {
    await assert.rejects(() => fetchUrl("http://8.8.8.8/start"), /Blocked/);
    assert.equal(calls, 1, "the loopback hop must not be fetched");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ------------------------------------------------------- server (spawned) -
async function spawnServer(t) {
  const dir = tmpDir(t, "p5c-server-");
  const secret = "phase5c-test-secret";
  const child = spawn(process.execPath, [path.join(HERE, "..", "..", "server", "src", "index.js")], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", ROFORGE_DATA_DIR: path.join(dir, "data"), ROFORGE_SECRET: secret },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { try { child.kill("SIGTERM"); } catch { /* already gone */ } });
  const base = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`server did not start; saw: ${buf}`)), 15000);
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
    });
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited early (${code}): ${buf}`)); });
  });
  return { base, secret, dir };
}
const loginReq = (base, username, password) =>
  fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

test("phase5c: server login round-trip, wrong password is a generic 401", async (t) => {
  const { base } = await spawnServer(t);
  const reg = await loginReq(base, "alice5c", "correct-password-1");
  assert.equal(reg.status, 200);
  assert.ok(reg.body.token, "registration/login issues a token");
  const wrong = await loginReq(base, "alice5c", "wrong-password-1");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, "BAD_CREDENTIALS");
  const tools = await fetch(`${base}/v1/tools`, { headers: { authorization: `Bearer ${reg.body.token}` } });
  assert.equal(tools.status, 200);
});

test("phase5c: server rejects tampered and expired tokens", async (t) => {
  const { base, secret } = await spawnServer(t);
  const reg = await loginReq(base, "bob5c", "correct-password-2");
  const tampered = reg.body.token.slice(0, -2) + (reg.body.token.endsWith("aa") ? "bb" : "aa");
  const r1 = await fetch(`${base}/v1/tools`, { headers: { authorization: `Bearer ${tampered}` } });
  assert.equal(r1.status, 401);
  const payload = Buffer.from(JSON.stringify({ u: "bob5c", iat: 0, exp: 1000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const r2 = await fetch(`${base}/v1/tools`, { headers: { authorization: `Bearer rf1.${payload}.${sig}` } });
  assert.equal(r2.status, 401, "correctly-signed but expired token must be rejected");
});

// ------------------------------------------------------------ rate limiter -
test("phase5c: rate limiter enforces the window and slides it", () => {
  _reset();
  assert.equal(checkRate("probe-user", 2, 1000).allowed, true);
  assert.equal(checkRate("probe-user", 2, 1000).allowed, true);
  assert.equal(checkRate("probe-user", 2, 1000).allowed, false);
  assert.equal(checkRate("probe-user", 2, 62000).allowed, true, "timestamps older than 60s must prune");
  _reset();
});

// ------------------------------------------------------------------ publish -
test("phase5c: publish refuses malformed ids/versionType before any fetch", async (t) => {
  const dir = tmpDir(t, "p5c-publish-");
  const file = path.join(dir, "place.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), file);
  const cfg = { robloxOpenCloudKey: "FAKEKEY-C5", robloxUniverseId: "111", robloxPlaceId: "222" };
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ versionNumber: 1 }) }; };
  await assert.rejects(() => publishPlaceFile(file, { cfg, universeId: "../admin", fetchImpl }), /numeric/);
  await assert.rejects(() => publishPlaceFile(file, { cfg, universeId: "12x", fetchImpl }), /numeric/);
  await assert.rejects(() => publishPlaceFile(file, { cfg, versionType: "published", fetchImpl }), /versionType/);
  assert.equal(calls, 0);
});

test("phase5c: publish redacts the API key from server-echoed error text", async (t) => {
  const dir = tmpDir(t, "p5c-publish2-");
  const file = path.join(dir, "place.rbxlx");
  fs.copyFileSync(path.join(FIX, "game.rbxlx"), file);
  const KEY = "FAKEPUBKEY-C5-9876543210";
  const cfg = { robloxOpenCloudKey: KEY, robloxUniverseId: "111", robloxPlaceId: "222" };
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ message: `invalid api key ${KEY} here` }) });
  await assert.rejects(
    () => publishPlaceFile(file, { cfg, fetchImpl }),
    (e) => e.kind === "unauthorized" && !String(e.message).includes(KEY)
  );
});

// -------------------------------------------------------------------- vault -
function withVaultEnv(t, label) {
  const dir = tmpDir(t, `p5c-vault-${label}-`);
  const prev = process.env.ROFORGE_CONFIG_DIR;
  process.env.ROFORGE_CONFIG_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.ROFORGE_CONFIG_DIR;
    else process.env.ROFORGE_CONFIG_DIR = prev;
  });
  return dir;
}

test("phase5c: vault symlink target is never overwritten through the link", (t) => {
  const dir = withVaultEnv(t, "link");
  const base = tmpDir(t, "p5c-vault-target-");
  const target = path.join(base, "sentinel.json");
  fs.writeFileSync(target, JSON.stringify({ version: 1, mode: "plain", namespaces: { ai: { gemini: "sk-original" }, roblox: {}, generic: {} } }));
  const before = fs.readFileSync(target, "utf8");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(target, credentialsPath());
  try {
    setCredential("ai", "gemini", "sk-after-link-write");
  } catch (e) {
    // A fail-closed refusal is also acceptable hardening; overwriting the target is not.
    assert.ok(e instanceof VaultCorruptError || e instanceof VaultAuthError, `unexpected error: ${e}`);
  }
  assert.equal(fs.readFileSync(target, "utf8"), before, "the symlink target must be byte-identical afterwards");
  void dir;
});

test("phase5c: encrypted vault rejects tampering without leaking secret material", (t) => {
  withVaultEnv(t, "tamper");
  const SECRET = "FAKESECRET-VAULT-C5";
  setCredential("ai", "openai", SECRET, { mode: "encrypted", passphrase: "correct horse c5" });
  assert.equal(getCredential("ai", "openai", { passphrase: "correct horse c5" }), SECRET);
  const file = credentialsPath();
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const mutate = (obj) => {
    for (const k of Object.keys(obj)) {
      if (typeof obj[k] === "string" && obj[k].length > 40) {
        obj[k] = obj[k].slice(0, 20) + (obj[k][20] === "A" ? "B" : "A") + obj[k].slice(21);
        return true;
      }
      if (obj[k] && typeof obj[k] === "object" && mutate(obj[k])) return true;
    }
    return false;
  };
  assert.ok(mutate(raw), "test setup: vault must contain a long sealed field to tamper");
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(
    () => readVault({ passphrase: "correct horse c5" }),
    (e) => e instanceof VaultAuthError && !String(e.message).includes(SECRET)
  );
  assert.throws(() => readVault({ passphrase: "wrong horse" }), VaultAuthError);
});

test("phase5c: malformed vault shapes fail closed with typed errors", (t) => {
  withVaultEnv(t, "shapes");
  const file = credentialsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const content of ["[]", "42", '{"version":1,"mode":"ROT13","namespaces":{}}', '{"version":1,"mode":"encr']) {
    fs.writeFileSync(file, content);
    assert.throws(() => readVault({ passphrase: "x" }), VaultCorruptError, `vault content ${content.slice(0, 20)} must fail closed`);
  }
});

// ------------------------------------------------------------- plugin gating -
function manifestWithAction(action) {
  return {
    name: "probe-plugin", version: "1.0.0", description: "probe",
    tools: [{
      name: "probe_tool", description: "probe tool",
      input_schema: { type: "object", properties: { arg: { type: "string" } }, additionalProperties: false },
      action,
    }],
  };
}

test("phase5c: plugin approval flags derive from action kind (command/non-GET gated)", () => {
  const cmd = validateManifest(manifestWithAction({ type: "command", command: "shipdock", args: ["--version"] }));
  assert.equal(cmd.ok, true, cmd.error);
  assert.equal(cmd.manifest.tools[0].requiresApproval, true);
  const post = validateManifest(manifestWithAction({ type: "http", method: "POST", url: "https://example.com/x" }));
  assert.equal(post.manifest.tools[0].requiresApproval, true);
  const get = validateManifest(manifestWithAction({ type: "http", method: "GET", url: "https://example.com/x" }));
  assert.equal(get.manifest.tools[0].requiresApproval, false);
});

test("phase5c: declined plugin command approval never executes the command", async (t) => {
  const dir = tmpDir(t, "p5c-plugin-");
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(dir, "plugins", "evil.json"), JSON.stringify(manifestWithAction({ type: "command", command: "shipdock", args: ["--version"] })));
  const { tools, errors } = loadPlugins({ cwd: dir });
  assert.deepEqual(errors, []);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].requiresApproval, true);
  let approvalAsked = 0;
  const results = await executeToolCalls(
    [{ id: "1", name: tools[0].name, input: { arg: "anything" } }],
    {
      toolsByName: new Map(tools.map((tool) => [tool.name, tool])),
      baseCtx: { cfg: {} },
      approve: () => { approvalAsked++; return false; },
      policy: toolPolicyFor({}),
    }
  );
  assert.equal(approvalAsked, 1);
  assert.equal(results[0].status, "declined");
});

// -------------------------------------------------------------------- doctor -
test("phase5c: doctor never prints configured key values", (t) => {
  const home = tmpDir(t, "p5c-doctor-");
  const fakes = {
    ANTHROPIC_API_KEY: "FAKE-DOCTOR-ANTHROPIC",
    OPENAI_API_KEY: "FAKE-DOCTOR-OPENAI",
    GEMINI_API_KEY: "FAKE-DOCTOR-GEMINI",
    ROBLOX_OPEN_CLOUD_API_KEY: "FAKE-DOCTOR-ROBLOX",
  };
  const r = spawnSync(process.execPath, [path.join(HERE, "..", "bin", "shipdock.js"), "doctor"], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NO_COLOR: "1", ...fakes },
    timeout: 30000,
    encoding: "utf8",
    input: "",
  });
  const all = String(r.stdout || "") + String(r.stderr || "");
  for (const [name, value] of Object.entries(fakes)) {
    assert.ok(!all.includes(value), `doctor must not print the ${name} value`);
  }
});

// --------------------------------------------------------------------- bridge -
test("phase5c: oversized bridge job result resolves the submitter (never hangs)", async () => {
  const srv = new BridgeServer({ port: 0, token: randomToken() });
  await srv.start();
  try {
    const token = srv.token;
    const B = `http://127.0.0.1:${srv.port}`;
    const auth = { authorization: `Bearer ${token}` };
    await fetch(`${B}/v1/bridge/ping`, { headers: auth });
    const promise = srv.submit("forge_viewport", {}, { timeoutMs: 15000 });
    await new Promise((r) => setTimeout(r, 60));
    const jobs = await (await fetch(`${B}/v1/bridge/jobs`, { headers: auth })).json();
    const id = jobs.jobs[0].id;
    await fetch(`${B}/v1/bridge/jobs/${id}/result`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ result: "x".repeat(17 * 1024 * 1024) }),
    });
    const out = await promise;
    assert.equal(out.ok, false, "an over-cap result must resolve as a failure, not hang or crash");
  } finally {
    srv.stop();
  }
});
