// Phase 3 Milestone F: ProfileStore template integration.
// - scaffold copies byte-identical pinned files; refuses overwrites w/o force
// - audit flags unguarded .Mock (high), direct DataStoreService (medium),
//   hardcoded credentials (medium), Data mutations near remotes (low);
//   skips the vendored ProfileStore.luau
// - the Luau lifecycle spec executes the REAL glue + pinned library under
//   the Luau CLI when it is installed (~/.local/bin/luau); when absent the
//   test SKIPS explicitly instead of reporting a fake pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { buildTools } from "../src/tools/index.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = path.join(CLI, "templates", "profilestore");
const TEMPLATE_FILES = ["ProfileStore.luau", "ProfileService.luau", "ProfileBootstrap.server.luau", "README.md", "UPSTREAM.md", "LICENSE"];

async function toolByName(name, cwd) {
  const { tools } = await buildTools({ cfg: {}, cwd, bridgeServer: undefined });
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `tool ${name} registered`);
  return t;
}

function mkProject(t) {
  const dir = fs.mkdtempSync(path.join("/tmp", `sd-ps-${t.pid}-${t.name}-`));
  return dir;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("scaffold copies the pinned template byte-identical", async (t) => {
  const root = mkProject(t);
  const tool = await toolByName("profile_store_scaffold", root);
  assert.equal(tool.requiresApproval, true, "scaffold is approval-gated");
  const out = await tool.execute({});
  assert.match(out, /Scaffolded ProfileStore template/);
  const dest = path.join(root, "ServerScriptService", "ProfileStore");
  for (const f of TEMPLATE_FILES) {
    assert.equal(sha256(path.join(dest, f)), sha256(path.join(TEMPLATE, f)), `${f} byte-identical`);
  }
  assert.match(fs.readFileSync(path.join(dest, "UPSTREAM.md"), "utf8"), /45c9847cbcf1fc260369c50eb335aba7c35aecdd/);
});

test("scaffold refuses to overwrite without force, overwrites with force", async (t) => {
  const root = mkProject(t);
  const tool = await toolByName("profile_store_scaffold", root);
  await tool.execute({});
  const dest = path.join(root, "ServerScriptService", "ProfileStore");
  fs.writeFileSync(path.join(dest, "README.md"), "user edits\n");
  const refused = await tool.execute({});
  assert.match(refused, /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(dest, "README.md"), "utf8"), "user edits\n", "untouched on refusal");
  const forced = await tool.execute({ force: true });
  assert.match(forced, /Scaffolded/);
  assert.equal(sha256(path.join(dest, "README.md")), sha256(path.join(TEMPLATE, "README.md")), "restored by force");
});

test("scaffold rejects destination escaping the project", async (t) => {
  const root = mkProject(t);
  const tool = await toolByName("profile_store_scaffold", root);
  await assert.rejects(() => tool.execute({ dest: "../evil" }), /escapes the project root/);
});

test("audit flags unguarded Mock, direct DataStore, credentials, Data mutation", async (t) => {
  const root = mkProject(t);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "Bad.server.luau"), [
    'local ProfileStore = require(game.ServerScriptService.ProfileStore)',
    'local store = ProfileStore.New("Game")',
    "store.Mock = true -- BUG: unguarded, ships silently non-persistent",
    'local ds = game:GetService("DataStoreService")',
    'local ApiKey = "sk_live_1234567890abcdef"',
    "remote.OnServerEvent:Connect(function(player, intent)",
    "  local p2 = profiles[player]",
    "  p2.Data.Coins = intent.amount -- untrusted client amount",
    "end)",
    "",
  ].join("\n"));
  const tool = await toolByName("profile_store_audit", root);
  const out = await tool.execute({});
  assert.match(out, /\[high\/high\].*ProfileStore\.Mock used without an IsStudio guard/);
  assert.match(out, /\[medium\/high\].*Direct DataStoreService use bypasses/);
  assert.match(out, /\[medium\/medium\].*hardcoded credential/);
  assert.match(out, /\[low\/low\].*Profile\.Data mutated in a file with remote handlers/);
  assert.match(out, /Bad\.server\.luau:3/);
  assert.match(out, /Bad\.server\.luau:4/);
  assert.match(out, /Bad\.server\.luau:5/);
});

test("audit stays quiet for the template pattern and skips vendored bytes", async (t) => {
  const root = mkProject(t);
  const tool = await toolByName("profile_store_scaffold", root);
  await tool.execute({});
  const audit = await toolByName("profile_store_audit", root);
  const out = await audit.execute({});
  assert.match(out, /skipped 1 vendored ProfileStore\.luau/);
  assert.match(out, /\(no findings\)/, "guarded Mock + sibling requires produce no findings");
});

test("vendored ProfileStore matches the UPSTREAM pin (size + SHA-256)", () => {
  const vendored = path.join(TEMPLATE, "ProfileStore.luau");
  const buf = fs.readFileSync(vendored);
  assert.equal(buf.length, 64654, "pinned size");
  assert.equal(sha256(vendored), "ad43737203688b8e88cab34ebe8c483000c157e53bfb41e35f1b49ee89d0c95f", "pinned SHA-256");
  assert.match(buf.toString("utf8", 0, 4000), /MAD STUDIO/);
});

function findLuau() {
  const candidates = [
    process.env.SHIPDOCK_LUAU,
    path.join(process.env.HOME || "", ".local", "bin", "luau"),
    "luau",
  ].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c === "luau" ? "which" : "test", c === "luau" ? ["luau"] : ["-x", c], { encoding: "utf8" });
    if (c === "luau") {
      if (r.status === 0) return "luau";
    } else if (fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

function longString(src) {
  let lvl = 0;
  while (src.includes("]" + "=".repeat(lvl) + "]")) lvl++;
  return "[" + "=".repeat(lvl) + "[" + src + "]" + "=".repeat(lvl) + "]";
}

test("Luau lifecycle spec passes against the real glue + pinned library", (t) => {
  const luau = findLuau();
  if (!luau) {
    t.skip("luau CLI not installed (expected at ~/.local/bin/luau); spec not executed — install Luau to run it");
    return;
  }
  const ps = fs.readFileSync(path.join(TEMPLATE, "ProfileStore.luau"), "utf8");
  const glue = fs.readFileSync(path.join(TEMPLATE, "ProfileService.luau"), "utf8");
  const spec = fs.readFileSync(path.join(TEMPLATE, "ProfileService.spec.luau"), "utf8");
  const runner = `__SHIPDOCK_PROFILESTORE_SRC = ${longString(ps)}\n__SHIPDOCK_PROFILEGLUE_SRC = ${longString(glue)}\n${spec}`;
  const runnerPath = path.join(fs.mkdtempSync(path.join("/tmp", "sd-spec-")), "runner.luau");
  fs.writeFileSync(runnerPath, runner);
  const r = spawnSync(luau, [runnerPath], { encoding: "utf8", timeout: 120000 });
  assert.equal(r.status, 0, `spec exited ${r.status}; output:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /SPEC RESULT: 35\/35 checks passed/);
  assert.match(r.stdout, /PASS T6 second server acquired the profile via polite release/);
  assert.match(r.stdout, /PASS T7 player kicked fail-closed/);
});
