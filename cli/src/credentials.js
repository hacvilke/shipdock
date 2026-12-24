// Secure credential store (Phase 4, Milestone E).
//
// One vault file — <configDir>/credentials.json — holding every secret
// ShipDock needs, split into namespaces that must never be confused:
//
//   ai       provider API keys, keyed by provider id (gemini, groq, …)
//   roblox   Roblox Open Cloud key (used by publishing, Milestone F)
//   generic  other machine credentials (serper/brave search, ShipDock
//            Cloud machine token)
//
// Two storage modes, and the difference is stated honestly everywhere:
//
//   plain      JSON on disk, 0600 perms. This is PLAINTEXT — protected
//              only by file permissions. Every surface that writes or
//              reports this mode says so and points at `credentials
//              encrypt`.
//   encrypted  The namespaces JSON is encrypted with AES-256-GCM under a
//              key derived from a user passphrase via scrypt (params
//              stored in the file). The passphrase comes from the
//              SHIPDOCK_VAULT_PASSPHRASE env var or from an interactive
//              prompt by the CALLER (login / credentials commands) — this
//              module never prompts and never invents a fallback secret:
//              no passphrase available means "locked", never plaintext.
//
// Resolution precedence (applied in config.js resolveConfig):
//   env var  >  vault  >  legacy config.json field
// Legacy fields keep working untouched (old installs, hand-edited
// configs); `shipdock credentials migrate` moves them into the vault and
// scrubs the plaintext copies out of config.json.
//
// This module is CLI-only BY DESIGN: agent tools must never read or
// write the vault, and secret VALUES never enter prompts, tool results,
// logs, or this module's error messages. Callers display names/sources
// only. (Listings return namespace/name pairs — never values.)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { configDir, configFile, collectEnvStyleKeys, PROVIDERS } from "./config.js";

export const VAULT_PASSPHRASE_ENV = "SHIPDOCK_VAULT_PASSPHRASE";
export const VAULT_FILE_NAME = "credentials.json";
export const CREDENTIAL_NAMESPACES = ["ai", "roblox", "generic"];

const VAULT_VERSION = 1;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }; // interactive-login strength, ~100ms
const KEY_LENGTH_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12; // AES-GCM standard nonce size

// The vault exists and is encrypted, but no passphrase was supplied.
export class VaultLockedError extends Error {
  constructor(message = `credentials vault is encrypted — set ${VAULT_PASSPHRASE_ENV} or unlock it with shipdock login/credentials`) {
    super(message);
    this.name = "VaultLockedError";
  }
}

// Decryption failed: wrong passphrase, or the file was tampered with.
// (GCM authentication makes these indistinguishable — deliberately.)
export class VaultAuthError extends Error {
  constructor(message = "could not decrypt the credentials vault — wrong passphrase, or the vault file was tampered with") {
    super(message);
    this.name = "VaultAuthError";
  }
}

// The vault file exists but is not a recognisable vault.
export class VaultCorruptError extends Error {
  constructor(message) {
    super(message);
    this.name = "VaultCorruptError";
  }
}

export function credentialsPath() {
  return path.join(configDir(), VAULT_FILE_NAME);
}

export function vaultPassphraseFromEnv() {
  const value = process.env[VAULT_PASSPHRASE_ENV];
  return typeof value === "string" ? value : "";
}

export function emptyNamespaces() {
  const namespaces = {};
  for (const namespace of CREDENTIAL_NAMESPACES) namespaces[namespace] = {};
  return namespaces;
}

function assertNamespace(namespace) {
  if (!CREDENTIAL_NAMESPACES.includes(namespace)) {
    throw new Error(`unknown credential namespace "${namespace}" (expected one of: ${CREDENTIAL_NAMESPACES.join(", ")})`);
  }
}

// Coerce untrusted on-disk JSON into the canonical shape: only known
// namespaces, only non-empty string values. Anything else is dropped
// rather than trusted (hand-edited/corrupt vaults must not crash chat).
function normalizeNamespaces(raw) {
  const namespaces = emptyNamespaces();
  if (!raw || typeof raw !== "object") return namespaces;
  for (const namespace of CREDENTIAL_NAMESPACES) {
    const entries = raw[namespace];
    if (!entries || typeof entries !== "object") continue;
    for (const [name, value] of Object.entries(entries)) {
      if (typeof value === "string" && value) namespaces[namespace][name] = value;
    }
  }
  return namespaces;
}

// Every config field that holds a secret, mapped to its vault slot.
// Built lazily (function call, not module top level) because config.js
// imports this module and vice versa — PROVIDERS must exist by call time.
export function secretFieldMap() {
  const map = Object.entries(PROVIDERS).map(([providerId, meta]) => ({
    field: meta.keyField,
    namespace: "ai",
    name: providerId,
    envVars: meta.env ? [meta.env] : [],
  }));
  map.push(
    { field: "robloxOpenCloudKey", namespace: "roblox", name: "openCloudApiKey", envVars: ["ROBLOX_OPEN_CLOUD_API_KEY"] },
    { field: "serperKey", namespace: "generic", name: "serper", envVars: [] },
    { field: "braveKey", namespace: "generic", name: "brave", envVars: [] },
    { field: "shipdockToken", namespace: "generic", name: "shipdockMachineToken", envVars: ["SHIPDOCK_MACHINE_TOKEN"] }
  );
  return map;
}

export function secretFieldFor(namespace, name) {
  return secretFieldMap().find((entry) => entry.namespace === namespace && entry.name === name) || null;
}

// --------------------------------------------------------------- vault IO

// Returns the parsed vault file, or null when it does not exist yet.
// Throws VaultCorruptError on unparseable JSON (callers that must never
// crash — config resolution — go through loadVaultForConfig instead).
function readRawVaultFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new VaultCorruptError(
      `credentials vault at ${filePath} is not valid JSON — fix or delete it (env/config keys still work without the vault)`
    );
  }
}

// Metadata without decrypting: does a vault exist, which mode, is it
// locked for want of a passphrase? Safe to show anywhere (no values).
export function vaultStatus({ filePath = credentialsPath(), passphrase } = {}) {
  const raw = readRawVaultFile(filePath);
  if (!raw) return { exists: false, mode: null, locked: false };
  if (raw.mode === "encrypted") {
    const candidate = passphrase ?? vaultPassphraseFromEnv();
    return { exists: true, mode: "encrypted", locked: !candidate };
  }
  if (raw.mode === "plain") return { exists: true, mode: "plain", locked: false };
  throw new VaultCorruptError(`credentials vault at ${filePath} has an unrecognised mode — fix or delete it`);
}

function decryptNamespaces(raw, passphrase) {
  try {
    const salt = Buffer.from(raw.kdf.salt, "base64");
    const key = crypto.scryptSync(passphrase, salt, KEY_LENGTH_BYTES, {
      N: raw.kdf.N,
      r: raw.kdf.r,
      p: raw.kdf.p,
    });
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(raw.cipher.iv, "base64"));
    decipher.setAuthTag(Buffer.from(raw.cipher.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(raw.cipher.data, "base64")),
      decipher.final(),
    ]);
    return normalizeNamespaces(JSON.parse(plaintext.toString("utf8")));
  } catch {
    // Wrong passphrase and tampering are indistinguishable under GCM
    // authentication; never echo passphrase or key material here.
    throw new VaultAuthError();
  }
}

// Read and unlock the vault. Missing file → empty namespaces, mode null.
// Encrypted + no passphrase → VaultLockedError. `passphrase` defaults to
// the SHIPDOCK_VAULT_PASSPHRASE env var; pass "" explicitly to force locked.
export function readVault({ filePath = credentialsPath(), passphrase } = {}) {
  const raw = readRawVaultFile(filePath);
  if (!raw) return { mode: null, namespaces: emptyNamespaces() };
  if (raw.mode === "plain") return { mode: "plain", namespaces: normalizeNamespaces(raw.namespaces) };
  if (raw.mode === "encrypted") {
    const candidate = passphrase ?? vaultPassphraseFromEnv();
    if (!candidate) throw new VaultLockedError();
    return { mode: "encrypted", namespaces: decryptNamespaces(raw, candidate) };
  }
  throw new VaultCorruptError(`credentials vault at ${filePath} has an unrecognised mode — fix or delete it`);
}

function encryptNamespaces(namespaces, passphrase) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = crypto.scryptSync(passphrase, salt, KEY_LENGTH_BYTES, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(namespaces), "utf8"), cipher.final()]);
  return {
    version: VAULT_VERSION,
    mode: "encrypted",
    kdf: { name: "scrypt", ...SCRYPT_PARAMS, salt: salt.toString("base64") },
    cipher: {
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    },
    updatedAt: new Date().toISOString(),
  };
}

// Atomic write (tmp + rename in the same dir) with 0700 dir / 0600 file —
// same discipline as config.json and the memory journal. Fresh salt+IV
// on every encrypted write.
function writeFileAtomic600(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600); // writeFileSync mode is ignored on existing files
  } catch {
    /* best effort (e.g. Windows) */
  }
}

// Persist namespaces. Mode: explicit opts.mode, else encrypted iff a
// passphrase is supplied, else plain. Returns the mode written.
export function writeVault(namespaces, { filePath = credentialsPath(), mode, passphrase } = {}) {
  const clean = normalizeNamespaces(namespaces);
  const resolvedMode = mode || (passphrase ? "encrypted" : "plain");
  let payload;
  if (resolvedMode === "encrypted") {
    if (!passphrase) throw new VaultLockedError("a passphrase is required to write an encrypted vault");
    payload = encryptNamespaces(clean, passphrase);
  } else {
    payload = { version: VAULT_VERSION, mode: "plain", namespaces: clean, updatedAt: new Date().toISOString() };
  }
  writeFileAtomic600(filePath, JSON.stringify(payload, null, 2));
  return resolvedMode;
}

// Cross-process lock for read-modify-write cycles (D-02): without it,
// concurrent writers (CLI + agent + tools) each read-modify-write and
// silently lose each other's updates (measured: 43 of 120 lost). The lock
// is an O_EXCL-created sidecar file; waiters spin briefly, and a lock
// abandoned by a crashed holder is broken after STALE_LOCK_MS.
const LOCK_TIMEOUT_MS = 15000;
const STALE_LOCK_MS = 30000;
function withVaultLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        return fn();
      } finally {
        try { fs.closeSync(fd); } catch { /* already closed */ }
        try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          try { fs.unlinkSync(lockPath); } catch { /* another waiter won */ }
          continue;
        }
      } catch {
        continue; // holder released between open and stat — retry at once
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for the vault lock (${lockPath}) — another process may be hung; if no writer is running, delete the lock file`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

// Decide {mode, passphrase} for a write against the CURRENT vault mode.
// An encrypted vault stays encrypted (passphrase from opts/env required);
// a plain/new vault upgrades to encrypted when a passphrase is available
// (opts or env), and stays plain otherwise — callers must warn about
// plain (the CLI does, loudly).
function resolveWriteOptions(currentMode, opts) {
  const envPassphrase = vaultPassphraseFromEnv();
  let mode = opts.mode || null;
  if (!mode) {
    if (currentMode === "encrypted") mode = "encrypted";
    else if (opts.passphrase || envPassphrase) mode = "encrypted";
    else mode = "plain";
  }
  const passphrase = mode === "encrypted" ? opts.passphrase || envPassphrase || "" : "";
  if (mode === "encrypted" && !passphrase) throw new VaultLockedError();
  return { mode, passphrase };
}

// ---------------------------------------------------------- vault entries

export function setCredential(namespace, name, value, opts = {}) {
  assertNamespace(namespace);
  if (typeof value !== "string" || !value) {
    throw new Error("credential value must be a non-empty string (use removeCredential to delete)");
  }
  const filePath = opts.filePath || credentialsPath();
  return withVaultLock(filePath, () => {
    const current = readVault({ filePath, passphrase: opts.passphrase });
    const { mode, passphrase } = resolveWriteOptions(current.mode, opts);
    current.namespaces[namespace][name] = value;
    writeVault(current.namespaces, { filePath, mode, passphrase });
    return { namespace, name, mode };
  });
}

export function removeCredential(namespace, name, opts = {}) {
  assertNamespace(namespace);
  const filePath = opts.filePath || credentialsPath();
  return withVaultLock(filePath, () => {
    const current = readVault({ filePath, passphrase: opts.passphrase });
    if (!current.namespaces[namespace][name]) return false;
    delete current.namespaces[namespace][name];
    const { mode, passphrase } = resolveWriteOptions(current.mode, opts);
    writeVault(current.namespaces, { filePath, mode, passphrase });
    return true;
  });
}

export function getCredential(namespace, name, opts = {}) {
  assertNamespace(namespace);
  const { namespaces } = readVault({ filePath: opts.filePath, passphrase: opts.passphrase });
  return namespaces[namespace][name] || "";
}

// Names only — this is the ONLY credential listing safe to display/log.
export function listCredentials(opts = {}) {
  const { mode, namespaces } = readVault(opts);
  const entries = [];
  for (const namespace of CREDENTIAL_NAMESPACES) {
    for (const name of Object.keys(namespaces[namespace]).sort()) {
      entries.push({ namespace, name });
    }
  }
  return { mode, entries };
}

// Config-resolution loader: NEVER throws. A locked/corrupt vault must
// not break chat — env and legacy config keys still resolve; the caller
// records {locked/error} for doctor/status display instead.
export function loadVaultForConfig(opts = {}) {
  const filePath = opts.filePath || credentialsPath();
  try {
    const { mode, namespaces } = readVault({ filePath, passphrase: opts.passphrase });
    return { exists: mode !== null, mode, locked: false, error: null, namespaces };
  } catch (error) {
    if (error instanceof VaultLockedError) {
      return { exists: true, mode: "encrypted", locked: true, error: null, namespaces: emptyNamespaces() };
    }
    return { exists: true, mode: null, locked: true, error: error.message, namespaces: emptyNamespaces() };
  }
}

// ------------------------------------------------------- legacy migration

function readConfigJson(configPath) {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
}

// Secrets still sitting in config.json (top-level fields or env-style
// keys nested anywhere — the same lenient import resolveConfig uses).
// Returns vault slots + config field names; NEVER values to display
// beyond what the caller already holds in memory.
function collectLegacySecrets(fileConfig) {
  const envStyle = collectEnvStyleKeys(fileConfig, {});
  const found = [];
  for (const entry of secretFieldMap()) {
    const value =
      (typeof fileConfig[entry.field] === "string" && fileConfig[entry.field]) || envStyle[entry.field] || "";
    if (value) found.push({ entry, value });
  }
  return found;
}

// Names of secrets still stored in config.json — for `credentials list`
// warnings and doctor. No values.
export function listLegacyConfigSecrets({ configPath = configFile() } = {}) {
  return collectLegacySecrets(readConfigJson(configPath)).map(({ entry }) => ({
    namespace: entry.namespace,
    name: entry.name,
    field: entry.field,
  }));
}

function scrubSecretsDeep(node, keys) {
  if (Array.isArray(node)) {
    for (const item of node) scrubSecretsDeep(item, keys);
    return node;
  }
  if (node && typeof node === "object") {
    for (const key of Object.keys(node)) {
      if (keys.has(key)) delete node[key];
      else scrubSecretsDeep(node[key], keys);
    }
  }
  return node;
}

// Move plaintext secrets out of config.json into the vault, then scrub
// every copy (top-level fields AND nested env-style keys) from the file.
// Vault values win over config copies on conflict; config copies are
// scrubbed regardless — leaving them behind would defeat the migration.
// Idempotent: a second run migrates nothing. Returns field NAMES only.
export function migrateLegacyCredentials(opts = {}) {
  const filePath = opts.filePath || credentialsPath();
  return withVaultLock(filePath, () => migrateLegacyCredentialsLocked(opts, filePath));
}

function migrateLegacyCredentialsLocked(opts, filePath) {
  const configPath = opts.configPath || configFile();
  const fileConfig = readConfigJson(configPath);
  const found = collectLegacySecrets(fileConfig);
  const current = readVault({ filePath, passphrase: opts.passphrase });
  const { mode, passphrase } = resolveWriteOptions(current.mode, opts);

  const migrated = [];
  const alreadyInVault = [];
  for (const { entry, value } of found) {
    if (current.namespaces[entry.namespace][entry.name]) {
      alreadyInVault.push(entry.field);
      continue;
    }
    current.namespaces[entry.namespace][entry.name] = value;
    migrated.push(entry.field);
  }

  if (migrated.length > 0) {
    writeVault(current.namespaces, { filePath, mode, passphrase });
  }
  if (found.length > 0) {
    const scrubKeys = new Set(secretFieldMap().flatMap((entry) => [entry.field, ...entry.envVars]));
    const scrubbed = scrubSecretsDeep(JSON.parse(JSON.stringify(fileConfig)), scrubKeys);
    writeFileAtomic600(configPath, JSON.stringify(scrubbed, null, 2));
  }
  return {
    migrated,
    alreadyInVault,
    mode: migrated.length > 0 ? mode : current.mode,
  };
}
