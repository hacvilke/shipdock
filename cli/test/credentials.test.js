// Phase 4 Milestone E: secure credential vault — plain/encrypted storage,
// namespace isolation, env > vault > legacy-config resolution, locked/
// corrupt fallbacks, and legacy migration with config scrubbing.
// All secrets here are fake test strings; no live credentials involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CREDENTIAL_NAMESPACES,
  VaultAuthError,
  VaultCorruptError,
  VaultLockedError,
  credentialsPath,
  getCredential,
  listCredentials,
  listLegacyConfigSecrets,
  migrateLegacyCredentials,
  readVault,
  removeCredential,
  secretFieldFor,
  secretFieldMap,
  setCredential,
  writeVault,
} from "../src/credentials.js";
import { PROVIDERS, configFile, resolveConfig, saveFileConfig } from "../src/config.js";
import { describeProvider } from "../src/providers/index.js";

const TOUCHED_ENV = [
  "SHIPDOCK_CONFIG_DIR",
  "ROFORGE_CONFIG_DIR",
  "SHIPDOCK_VAULT_PASSPHRASE",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "SHIPDOCK_LOCAL_API_KEY",
  "SHIPDOCK_COMPAT_API_KEY",
  "ROBLOX_OPEN_CLOUD_API_KEY",
  "SHIPDOCK_MACHINE_TOKEN",
];

// Run fn with a throwaway config dir and a clean credential-related env,
// restoring everything afterwards (tests in this file mutate env vars).
async function withTempConfigDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-vault-"));
  const saved = {};
  for (const key of TOUCHED_ENV) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SHIPDOCK_CONFIG_DIR = dir;
  try {
    return await fn();
  } finally {
    for (const key of TOUCHED_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("plain vault: set/get/list/remove round-trip, 0600 perms, values never listed", async () => {
  await withTempConfigDir(async () => {
    assert.equal(getCredential("ai", "gemini"), "");
    setCredential("ai", "gemini", "sk-test-gemini");
    setCredential("roblox", "openCloudApiKey", "rbx-test-key");
    assert.equal(getCredential("ai", "gemini"), "sk-test-gemini");

    const listed = listCredentials();
    assert.equal(listed.mode, "plain");
    assert.deepEqual(listed.entries, [
      { namespace: "ai", name: "gemini" },
      { namespace: "roblox", name: "openCloudApiKey" },
    ]);
    assert.ok(!JSON.stringify(listed).includes("sk-test"), "listing must never contain values");

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(credentialsPath()).mode & 0o777, 0o600, "vault file is 0600");
    }

    assert.equal(removeCredential("ai", "gemini"), true);
    assert.equal(removeCredential("ai", "gemini"), false, "second remove reports not-present");
    assert.equal(getCredential("ai", "gemini"), "");
    assert.equal(getCredential("roblox", "openCloudApiKey"), "rbx-test-key", "namespaces are isolated");
  });
});

test("encrypted vault: round-trip, no plaintext on disk, wrong/missing passphrase and tampering rejected", async () => {
  await withTempConfigDir(async () => {
    const passphrase = "correct horse battery staple";
    setCredential("ai", "openai", "sk-secret-ai", { mode: "encrypted", passphrase });

    const rawText = fs.readFileSync(credentialsPath(), "utf8");
    assert.ok(!rawText.includes("sk-secret-ai"), "ciphertext must not contain the secret");
    assert.equal(getCredential("ai", "openai", { passphrase }), "sk-secret-ai");
    assert.throws(() => getCredential("ai", "openai"), VaultLockedError, "no passphrase -> locked, not plaintext fallback");
    assert.throws(() => getCredential("ai", "openai", { passphrase: "wrong" }), VaultAuthError);

    // Passphrase rotation (the `credentials encrypt` path): unlock with the
    // old passphrase, rewrite encrypted under the new one.
    const { namespaces } = readVault({ passphrase });
    namespaces.ai.anthropic = "sk-ant-secret";
    writeVault(namespaces, { mode: "encrypted", passphrase: "new pass phrase" });
    assert.throws(() => getCredential("ai", "openai", { passphrase }), VaultAuthError, "old passphrase stops working");
    assert.equal(getCredential("ai", "openai", { passphrase: "new pass phrase" }), "sk-secret-ai");

    // Tamper detection: flipping one ciphertext character must fail GCM auth.
    const tampered = JSON.parse(fs.readFileSync(credentialsPath(), "utf8"));
    const data = tampered.cipher.data;
    tampered.cipher.data = (data[0] === "A" ? "B" : "A") + data.slice(1);
    fs.writeFileSync(credentialsPath(), JSON.stringify(tampered));
    assert.throws(() => getCredential("ai", "openai", { passphrase: "new pass phrase" }), VaultAuthError);
  });
});

test("config resolution: env > vault > legacy config, with per-field sources", async () => {
  await withTempConfigDir(async () => {
    saveFileConfig({ geminiKey: "legacy-gemini", groqKey: "legacy-groq" });
    let cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "legacy-gemini");
    assert.equal(cfg._credentialSources.geminiKey, "config");
    assert.equal(cfg._credentialSources.openaiKey, "none");
    assert.equal(cfg._vault.mode, null, "no vault file yet");

    setCredential("ai", "gemini", "vault-gemini");
    cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "vault-gemini", "vault beats legacy config");
    assert.equal(cfg._credentialSources.geminiKey, "vault");
    assert.equal(cfg._credentialSources.groqKey, "config", "untouched legacy key still resolves");
    assert.equal(describeProvider(cfg, "gemini").keySource, "vault");

    process.env.GEMINI_API_KEY = "env-gemini";
    cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "env-gemini", "env beats vault");
    assert.equal(cfg._credentialSources.geminiKey, "env");
    delete process.env.GEMINI_API_KEY;

    // roblox + generic namespaces resolve the same way as ai keys
    saveFileConfig({ robloxOpenCloudKey: "legacy-rbx", serperKey: "legacy-serper" });
    setCredential("roblox", "openCloudApiKey", "vault-rbx");
    cfg = resolveConfig();
    assert.equal(cfg.robloxOpenCloudKey, "vault-rbx");
    assert.equal(cfg._credentialSources.robloxOpenCloudKey, "vault");
    assert.equal(cfg.serperKey, "legacy-serper");
    assert.equal(cfg._credentialSources.serperKey, "config");
    assert.equal(cfg._vault.mode, "plain");
  });
});

test("locked or corrupt vault never breaks resolveConfig (env/legacy keys still work)", async () => {
  await withTempConfigDir(async () => {
    saveFileConfig({ geminiKey: "legacy-gemini" });
    setCredential("ai", "gemini", "vault-gemini", { mode: "encrypted", passphrase: "pw-one-two" });

    let cfg = resolveConfig(); // no passphrase in env -> locked
    assert.equal(cfg.geminiKey, "legacy-gemini", "locked vault falls back to legacy config");
    assert.equal(cfg._vault.locked, true);
    assert.equal(cfg._vault.mode, "encrypted");
    assert.equal(cfg._credentialSources.geminiKey, "config");

    process.env.SHIPDOCK_VAULT_PASSPHRASE = "pw-one-two";
    cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "vault-gemini", "env passphrase unlocks the vault");
    assert.equal(cfg._vault.locked, false);
    assert.equal(cfg._credentialSources.geminiKey, "vault");
    delete process.env.SHIPDOCK_VAULT_PASSPHRASE;

    fs.writeFileSync(credentialsPath(), "{ not json!!");
    cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "legacy-gemini", "corrupt vault falls back instead of crashing");
    assert.equal(cfg._vault.locked, true);
    assert.match(cfg._vault.error, /not valid JSON/);
    assert.throws(() => readVault(), VaultCorruptError);
  });
});

test("migrate: legacy config secrets move into the vault and are scrubbed from config.json", async () => {
  await withTempConfigDir(async () => {
    fs.writeFileSync(
      configFile(),
      JSON.stringify({
        geminiKey: "sk-legacy-gemini",
        robloxOpenCloudKey: "rbx-legacy",
        model: "",
        bridge: { token: "bridgetok", OPENAI_API_KEY: "sk-nested-openai" },
      })
    );

    const result = migrateLegacyCredentials();
    assert.deepEqual(result.migrated.sort(), ["geminiKey", "openaiKey", "robloxOpenCloudKey"]);

    const configText = fs.readFileSync(configFile(), "utf8");
    for (const secret of ["sk-legacy-gemini", "rbx-legacy", "sk-nested-openai"]) {
      assert.ok(!configText.includes(secret), `config.json must be scrubbed of ${secret}`);
    }
    assert.ok(configText.includes("bridgetok"), "non-secret config survives migration untouched");

    assert.equal(getCredential("ai", "gemini"), "sk-legacy-gemini");
    assert.equal(getCredential("ai", "openai"), "sk-nested-openai");
    assert.equal(getCredential("roblox", "openCloudApiKey"), "rbx-legacy");

    const cfg = resolveConfig();
    assert.equal(cfg.geminiKey, "sk-legacy-gemini", "keys keep resolving after migration");
    assert.equal(cfg._credentialSources.geminiKey, "vault");
    assert.deepEqual(listLegacyConfigSecrets(), []);

    const again = migrateLegacyCredentials();
    assert.deepEqual(again.migrated, [], "migration is idempotent");
    assert.deepEqual(again.alreadyInVault, []);
  });
});

test("secret field map covers every provider plus roblox/generic; bad namespaces rejected", () => {
  const map = secretFieldMap();
  for (const providerId of Object.keys(PROVIDERS)) {
    const entry = map.find((candidate) => candidate.namespace === "ai" && candidate.name === providerId);
    assert.ok(entry, `ai/${providerId} is mapped`);
    assert.equal(entry.field, PROVIDERS[providerId].keyField);
  }
  assert.ok(secretFieldFor("roblox", "openCloudApiKey"));
  assert.ok(secretFieldFor("generic", "serper"));
  assert.ok(secretFieldFor("generic", "brave"));
  assert.ok(secretFieldFor("generic", "shipdockMachineToken"));
  assert.deepEqual(CREDENTIAL_NAMESPACES, ["ai", "roblox", "generic"]);
  assert.throws(() => setCredential("nope", "x", "v"), /unknown credential namespace/);
});
