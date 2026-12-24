// ShipDock CLI configuration.
// Precedence: env vars > ~/.roforge/config.json > defaults.
//
// Privacy: API keys resolve env > credentials vault > this config file
// (Phase 4E, see credentials.js) and are sent ONLY to their provider.
// The Studio bridge and MCP traffic are local-only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomToken } from "./util.js";
import { writeFileAtomicSync, quarantineCorruptFile } from "./atomic.js";
import { loadVaultForConfig, secretFieldMap } from "./credentials.js";

// Resolved lazily so SHIPDOCK_CONFIG_DIR / ROFORGE_CONFIG_DIR changes
// (tests, late env) are honored. ShipDock is the new product name; the
// config dir migrates ~/.roforge → ~/.shipdock only when the old dir has
// no config yet, so existing keys/tokens keep working untouched.
export function configDir() {
  if (process.env.SHIPDOCK_CONFIG_DIR) return process.env.SHIPDOCK_CONFIG_DIR;
  if (process.env.ROFORGE_CONFIG_DIR) return process.env.ROFORGE_CONFIG_DIR;
  const legacy = path.join(os.homedir(), ".roforge");
  if (fs.existsSync(path.join(legacy, "config.json"))) return legacy;
  return path.join(os.homedir(), ".shipdock");
}
export function configFile() {
  return path.join(configDir(), "config.json");
}
// (static snapshot — display only; read/write go through configFile())
export const CONFIG_FILE = configFile();

// Provider registry. "auto" (default) picks the first configured provider,
// free-tier providers first (gemini → groq → openrouter → anthropic → openai).
// Two providers are EXPLICIT-ONLY (never auto-picked): "local" (a local
// OpenAI-compatible server such as Ollama/LM Studio — usually keyless) and
// "compatible" (a user-configured OpenAI-compatible endpoint). Pin them
// with /model local:<id> / provider=local. Adapter implementations and
// capabilities live in src/providers/ (see providers/index.js).
export const PROVIDERS = {
  gemini: {
    label: "Google Gemini",
    keyField: "geminiKey",
    env: "GEMINI_API_KEY",
    baseField: "geminiBaseUrl",
    defaultModel: "gemini-2.5-flash",
    freeModel: "gemini-2.5-flash", // free tier: ~1,500 req/day, no card
    hasFreeTier: true,
  },
  groq: {
    label: "Groq",
    keyField: "groqKey",
    env: "GROQ_API_KEY",
    baseField: "groqBaseUrl",
    defaultModel: "llama-3.3-70b-versatile",
    freeModel: "llama-3.3-70b-versatile", // free tier: ~1,000 req/day per model
    hasFreeTier: true,
  },
  openrouter: {
    label: "OpenRouter",
    keyField: "openrouterKey",
    env: "OPENROUTER_API_KEY",
    baseField: "openrouterBaseUrl",
    defaultModel: "qwen/qwen3-coder",
    // Free tier rotates — this is the live free model verified 2026-09-13
    // via the public OpenRouter models API + a real request. When it dies,
    // check https://openrouter.ai/models?max_price=0 and update here.
    freeModel: "nvidia/nemotron-3-super-120b-a12b:free",
    hasFreeTier: true,
  },
  anthropic: {
    label: "Anthropic",
    keyField: "anthropicKey",
    env: "ANTHROPIC_API_KEY",
    baseField: "anthropicBaseUrl",
    defaultModel: "claude-sonnet-4-5",
    freeModel: null,
    hasFreeTier: false,
  },
  openai: {
    label: "OpenAI",
    keyField: "openaiKey",
    env: "OPENAI_API_KEY",
    baseField: "openaiBaseUrl",
    defaultModel: "gpt-4.1",
    freeModel: null,
    hasFreeTier: false,
  },
  local: {
    label: "Local (OpenAI-compatible)",
    keyField: "localKey",
    env: "SHIPDOCK_LOCAL_API_KEY",
    baseField: "localBaseUrl",
    // No default model: local servers host whatever was pulled locally.
    // Discover live ids with `shipdock providers --models local`.
    defaultModel: null,
    freeModel: null,
    hasFreeTier: false,
    explicitOnly: true,
    keyless: true, // key optional; explicit selection is the gate
  },
  compatible: {
    label: "Custom OpenAI-compatible",
    keyField: "compatibleKey",
    env: "SHIPDOCK_COMPAT_API_KEY",
    baseField: "compatibleBaseUrl",
    defaultModel: null, // no sensible default for a user endpoint
    freeModel: null,
    hasFreeTier: false,
    explicitOnly: true,
    baseRequired: true, // configured only when a base URL is set (key optional)
  },
};

// auto-routing order. freeFirst (default) prefers the free tiers so the CLI
// works out of the box with a free AI Studio key.
const ORDER_FREE_FIRST = ["gemini", "groq", "openrouter", "anthropic", "openai"];
const ORDER_PAID_FIRST = ["anthropic", "openai", "gemini", "groq", "openrouter"];

const DEFAULTS = {
  provider: "auto", // auto | gemini | groq | openrouter | anthropic | openai | local | compatible
  model: "", // empty = provider default; "provider:model" pins a provider
  // Per-task model overrides (Phase 4B routing): keys are task kinds
  // ("search" | "edit" | "debug" | "architecture" | "chat"); values are
  // "provider:model" refs or a bare model for the effective provider.
  // Manual overrides always win over automatic selection, and the active
  // route is always shown to the user (never silently switched).
  taskModels: {},
  // Ordered fallback routes tried when the primary route fails with a
  // fallback-eligible error (auth/rate-limit/model-gone/network/server).
  // Entries are "provider:model" refs. Switches are announced, never silent.
  fallbacks: [],
  // Token dashboard / compaction (Phase 4C): known context window in
  // tokens (0 = unknown — never guessed). modelContextLengths caches
  // provider-REPORTED windows from `shipdock providers --models`.
  contextWindowTokens: 0,
  modelContextLengths: {},
  // Tool execution policy (Phase 4D, see toolrun.js)
  toolTimeoutMs: 120000,
  maxToolCallsPerTurn: 24,
  freeFirst: true, // auto mode: prefer free-tier providers/models
  geminiKey: "",
  groqKey: "",
  openrouterKey: "",
  anthropicKey: "",
  openaiKey: "",
  localKey: "",
  compatibleKey: "",
  geminiBaseUrl: "https://generativelanguage.googleapis.com",
  groqBaseUrl: "https://api.groq.com/openai",
  openrouterBaseUrl: "https://openrouter.ai/api",
  anthropicBaseUrl: "https://api.anthropic.com",
  openaiBaseUrl: "https://api.openai.com",
  // Local default: Ollama's OpenAI-compatible surface. LM Studio users set
  // localBaseUrl/SHIPDOCK_LOCAL_BASE_URL to http://localhost:1234/v1.
  localBaseUrl: "http://localhost:11434/v1",
  compatibleBaseUrl: "", // required for the "compatible" provider
  maxTokens: 8000,
  // ShipDock multi-step tasks (inspect → plan → edit → build → verify) need
  // more headroom than a chat answer; the loop still stops on done/abort.
  maxIterations: 30,
  // web search
  searchProvider: "auto", // auto | serper | brave | wikipedia
  serperKey: "",
  braveKey: "",
  // studio connection
  studioMode: "auto", // auto | mcp | bridge
  mcpUrl: "http://localhost:3004/mcp",
  bridge: {
    port: 8790,
    host: "127.0.0.1",
    token: "",
  },
  // approvals: "ask" (default) or "yolo"
  approve: "ask",
  // approximate pricing per 1M tokens (USD) for the cost display.
  // Free-tier models are 0/0.
  pricing: {
    "claude-sonnet-4-5": { input: 3, output: 15 },
    "claude-opus-4-5": { input: 5, output: 25 },
    "claude-haiku-4-5": { input: 1, output: 5 },
    "gpt-4.1": { input: 2, output: 8 },
    "gpt-4o": { input: 2.5, output: 10 },
    "gemini-2.5-flash": { input: 0, output: 0 },
    "llama-3.3-70b-versatile": { input: 0, output: 0 },
    "nvidia/nemotron-3-super-120b-a12b:free": { input: 0, output: 0 },
    "nvidia/nemotron-3-ultra-550b-a55b:free": { input: 0, output: 0 },
  },
};

export function loadFileConfig() {
  const file = configFile();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return {}; // missing/unreadable: defaults apply (unchanged)
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config file is not a JSON object");
    }
    return parsed;
  } catch {
    // Corrupt (torn hand-edit, truncated write): preserve the bytes for
    // manual recovery instead of silently discarding the whole config.
    quarantineCorruptFile(file);
    return {};
  }
}

export function saveFileConfig(patch) {
  const current = loadFileConfig();
  const next = deepMerge(current, patch);
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  // Atomic tmp+rename (A-03): a crash mid-save leaves the previous config
  // intact; the 0600 mode is set on the tmp file before the rename.
  writeFileAtomicSync(configFile(), JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

const POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function deepMerge(a, b) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(a)) {
    if (POLLUTION_KEYS.has(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(b)) {
    if (POLLUTION_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" ? deepMerge(a[k], v) : v;
  }
  return out;
}

// Lenient import: env-var-style keys (GEMINI_API_KEY, OPENROUTER_API_KEY, …)
// accepted from ANYWHERE in the config file (top-level or nested, e.g. under
// "bridge"), mapped onto the canonical key fields.
const ENV_STYLE_KEY_FIELDS = {
  GEMINI_API_KEY: "geminiKey",
  GROQ_API_KEY: "groqKey",
  OPENROUTER_API_KEY: "openrouterKey",
  ANTHROPIC_API_KEY: "anthropicKey",
  OPENAI_API_KEY: "openaiKey",
  SHIPDOCK_LOCAL_API_KEY: "localKey",
  SHIPDOCK_COMPAT_API_KEY: "compatibleKey",
};
export function collectEnvStyleKeys(node, out) {
  if (!node || typeof node !== "object") return out;
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === "string" && v && ENV_STYLE_KEY_FIELDS[k] && !out[ENV_STYLE_KEY_FIELDS[k]]) {
      out[ENV_STYLE_KEY_FIELDS[k]] = v;
    } else if (v && typeof v === "object") {
      collectEnvStyleKeys(v, out);
    }
  }
  return out;
}

// Resolved, runtime config (env overrides applied, defaults filled).
/** Host to SHOW in bridge URLs (printed in the terminal, typed into the
 * Studio plugin). Roblox HttpService refuses literal private IPs with
 * "Request to private/reserved IP addresses is not allowed" but accepts
 * the localhost hostname — while the server keeps binding 127.0.0.1. */
export function bridgeDisplayHost(host) {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0" ? "localhost" : host;
}

export function bridgeDisplayUrl(cfg) {
  return `http://${bridgeDisplayHost(cfg.bridge.host)}:${cfg.bridge.port}`;
}

export function resolveConfig() {
  const file = loadFileConfig();
  const cfg = deepMerge(DEFAULTS, file);

  // Shape-guard the bridge block (D-05): a hand-edited config with
  // `"bridge": null` or `"bridge": "x"` used to crash startup with a
  // TypeError. Coerce to defaults instead; wrong-typed fields reset.
  if (!cfg.bridge || typeof cfg.bridge !== "object" || Array.isArray(cfg.bridge)) cfg.bridge = {};
  if (typeof cfg.bridge.host !== "string" || !cfg.bridge.host) cfg.bridge.host = "127.0.0.1";
  if (typeof cfg.bridge.port !== "number" || !Number.isFinite(cfg.bridge.port)) cfg.bridge.port = 8790;
  if (typeof cfg.bridge.token !== "string") cfg.bridge.token = "";

  // env-var-style keys anywhere in the file (e.g. {"bridge": {"OPENROUTER_API_KEY": "…"}})
  const envStyle = collectEnvStyleKeys(file, {});
  for (const [field, val] of Object.entries(envStyle)) {
    if (!cfg[field]) cfg[field] = val;
  }

  // Credential resolution (Phase 4E): env > vault > legacy config field,
  // for every secret in the field map (provider keys, Roblox Open Cloud
  // key, search keys, ShipDock machine token). The vault load NEVER
  // throws — a locked/corrupt vault leaves env/config keys working and
  // is recorded on cfg._vault for doctor/status surfaces. Per-field
  // provenance lands on cfg._credentialSources ("env"|"vault"|"config"|"none")
  // so `providers`/`doctor` can show WHERE a key comes from (never values).
  const vaultInfo = loadVaultForConfig();
  cfg._vault = { exists: vaultInfo.exists, mode: vaultInfo.mode, locked: vaultInfo.locked, error: vaultInfo.error };
  const credentialSources = {};
  for (const entry of secretFieldMap()) {
    const envVar = entry.envVars.find((name) => process.env[name]);
    const vaultValue = vaultInfo.namespaces[entry.namespace]?.[entry.name] || "";
    if (envVar) {
      cfg[entry.field] = process.env[envVar];
      credentialSources[entry.field] = "env";
    } else if (vaultValue) {
      cfg[entry.field] = vaultValue;
      credentialSources[entry.field] = "vault";
    } else {
      credentialSources[entry.field] = cfg[entry.field] ? "config" : "none";
    }
  }
  cfg._credentialSources = credentialSources;

  cfg.model = process.env.SHIPDOCK_MODEL || process.env.ROFORGE_MODEL || cfg.model;
  if (process.env.SHIPDOCK_PROVIDER || process.env.ROFORGE_PROVIDER) cfg.provider = process.env.SHIPDOCK_PROVIDER || process.env.ROFORGE_PROVIDER;
  if (process.env.SHIPDOCK_LOCAL_BASE_URL) cfg.localBaseUrl = process.env.SHIPDOCK_LOCAL_BASE_URL;
  if (process.env.SHIPDOCK_COMPAT_BASE_URL) cfg.compatibleBaseUrl = process.env.SHIPDOCK_COMPAT_BASE_URL;
  if ((process.env.SHIPDOCK_MCP_URL || process.env.ROFORGE_MCP_URL)) cfg.mcpUrl = (process.env.SHIPDOCK_MCP_URL || process.env.ROFORGE_MCP_URL);
  if ((process.env.SHIPDOCK_BRIDGE_PORT || process.env.ROFORGE_BRIDGE_PORT)) cfg.bridge.port = Number((process.env.SHIPDOCK_BRIDGE_PORT || process.env.ROFORGE_BRIDGE_PORT));
  if ((process.env.SHIPDOCK_BRIDGE_TOKEN || process.env.ROFORGE_BRIDGE_TOKEN)) cfg.bridge.token = (process.env.SHIPDOCK_BRIDGE_TOKEN || process.env.ROFORGE_BRIDGE_TOKEN);
  if ((process.env.SHIPDOCK_STUDIO_MODE || process.env.ROFORGE_STUDIO_MODE)) cfg.studioMode = (process.env.SHIPDOCK_STUDIO_MODE || process.env.ROFORGE_STUDIO_MODE);
  if ((process.env.SHIPDOCK_MAX_ITERATIONS || process.env.ROFORGE_MAX_ITERATIONS)) cfg.maxIterations = Number((process.env.SHIPDOCK_MAX_ITERATIONS || process.env.ROFORGE_MAX_ITERATIONS));
  if ((process.env.SHIPDOCK_FREE_FIRST || process.env.ROFORGE_FREE_FIRST) === "0" || (process.env.SHIPDOCK_FREE_FIRST || process.env.ROFORGE_FREE_FIRST) === "false") cfg.freeFirst = false;
  // ShipDock build/publish integration (machine credential token)
  if (process.env.SHIPDOCK_URL) cfg.shipdockUrl = process.env.SHIPDOCK_URL;
  // (SHIPDOCK_MACHINE_TOKEN resolves in the credential loop above.)
  if (process.env.SHIPDOCK_WORKSPACE_ID) cfg.shipdockWorkspaceId = process.env.SHIPDOCK_WORKSPACE_ID;
  if (process.env.SHIPDOCK_GAME_ID) cfg.shipdockGameId = process.env.SHIPDOCK_GAME_ID;
  // Roblox Open Cloud place publishing (publish_place tool / shipdock publish):
  // ROBLOX_OPEN_CLOUD_API_KEY resolves in the credential loop above.
  if (process.env.ROBLOX_UNIVERSE_ID) cfg.robloxUniverseId = process.env.ROBLOX_UNIVERSE_ID;
  if (process.env.ROBLOX_PLACE_ID) cfg.robloxPlaceId = process.env.ROBLOX_PLACE_ID;
  // maxIterations aliases (ShipDock name first, legacy ShipDock respected)
  if (process.env.SHIPDOCK_MAX_ITERATIONS) cfg.maxIterations = Number(process.env.SHIPDOK_MAX_ITERATIONS);
  if (process.env.SHIPDOCK_CONTEXT_WINDOW) cfg.contextWindowTokens = Number(process.env.SHIPDOCK_CONTEXT_WINDOW) || 0;
  if (process.env.SHIPDOCK_TOOL_TIMEOUT_MS) cfg.toolTimeoutMs = Number(process.env.SHIPDOCK_TOOL_TIMEOUT_MS) || cfg.toolTimeoutMs;
  if (process.env.SHIPDOCK_MAX_TOOL_CALLS) cfg.maxToolCallsPerTurn = Number(process.env.SHIPDOCK_MAX_TOOL_CALLS) || cfg.maxToolCallsPerTurn;

  if (!cfg.bridge.token) {
    cfg.bridge.token = randomToken(24);
    // persist so the token survives restarts (the plugin stores it once)
    try {
      saveFileConfig({ bridge: { token: cfg.bridge.token } });
    } catch {
      /* non-fatal */
    }
  }
  return cfg;
}

export function providerMeta(name) {
  return PROVIDERS[name] || null;
}

export function providerHasKey(cfg, name) {
  const meta = PROVIDERS[name];
  if (!meta) return false;
  // Keyless providers (local servers) count as configured — explicit
  // selection, not a key, is their gate. Base-required providers count as
  // configured when their endpoint is set (their key stays optional).
  if (meta.keyless) return true;
  if (meta.baseRequired) return Boolean(cfg[meta.baseField]);
  return Boolean(cfg[meta.keyField]);
}

// The provider that will actually serve requests:
// an explicit (valid, key-held) cfg.provider wins; otherwise "auto" walks
// the configured providers free-tier-first (or paid-first when freeFirst=false).
export function effectiveProvider(cfg) {
  if (cfg.provider && cfg.provider !== "auto") {
    return PROVIDERS[cfg.provider] && providerHasKey(cfg, cfg.provider) ? cfg.provider : null;
  }
  const order = cfg.freeFirst === false ? ORDER_PAID_FIRST : ORDER_FREE_FIRST;
  return order.find((p) => providerHasKey(cfg, p)) || null;
}

// "gemini:gemini-2.5-flash" → {provider:"gemini", model:"gemini-2.5-flash"}.
// Models may contain ":" themselves (OpenRouter), so only the FIRST segment
// counts as a provider prefix.
export function parseModelRef(model) {
  if (typeof model === "string" && model.includes(":")) {
    const i = model.indexOf(":");
    const p = model.slice(0, i);
    const rest = model.slice(i + 1);
    if (PROVIDERS[p] && rest) return { provider: p, model: rest };
  }
  return null;
}

export function modelFor(cfg) {
  // an explicit model ref like "provider:model" pins both
  const ref = parseModelRef(cfg.model);
  if (ref && providerHasKey(cfg, ref.provider)) {
    return ref.model;
  }
  const prov = ref ? null : effectiveProvider(cfg);
  const meta = prov && PROVIDERS[prov];
  if (!meta) return cfg.model || "claude-sonnet-4-5";
  // Providers without a default model (local/compatible) use an explicitly
  // configured bare model; with none set they surface "" and callers must
  // point the user at /model <provider>:<id> instead of guessing.
  if (!meta.defaultModel) return cfg.model && !parseModelRef(cfg.model) ? cfg.model : "";
  // auto mode + freeFirst → the provider's free model; explicit provider →
  // its default model
  const wantFree = cfg.provider === "auto" && cfg.freeFirst !== false;
  return wantFree && meta.freeModel ? meta.freeModel : meta.defaultModel;
}

export function apiKeyFor(cfg) {
  const prov = effectiveProvider(cfg);
  const meta = prov && PROVIDERS[prov];
  return meta ? cfg[meta.keyField] || "" : "";
}

export function estimateCost(cfg, usage) {
  if (!usage) return null;
  const p = cfg.pricing && cfg.pricing[modelFor(cfg)];
  if (!p) return { tokens: usage, cost: null };
  const cost = ((usage.input_tokens || 0) * p.input + (usage.output_tokens || 0) * p.output) / 1_000_000;
  return { tokens: usage, cost };
}
