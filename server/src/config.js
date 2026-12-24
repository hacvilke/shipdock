// ShipDock server configuration. Everything is driven by environment
// variables (see .env.example). No runtime dependencies.
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;

// Env vars read as SHIPDOCK_<NAME> first, falling back to legacy ROFORGE_<NAME>.
function int(name, dflt) {
  const v = parseInt(env["SHIPDOCK_" + name] ?? env["ROFORGE_" + name] ?? "", 10);
  return Number.isFinite(v) ? v : dflt;
}
function str(name, dflt) {
  const raw = env["SHIPDOCK_" + name] || env["ROFORGE_" + name];
  return (raw && String(raw).trim()) || dflt;
}

let hmacSecret = str("SECRET", "");
if (!hmacSecret) {
  hmacSecret = crypto.randomBytes(32).toString("hex");
  console.warn(
    "[config] SHIPDOCK_SECRET not set — using a random ephemeral secret. " +
      "Sessions will not survive a restart. Set SHIPDOCK_SECRET in production."
  );
}

export const config = {
  port: int("PORT", 8787),
  // A-06: loopback by default — the server was reachable on every
  // interface out of the box. Set HOST=0.0.0.0 explicitly to expose it.
  host: str("HOST", "127.0.0.1"),
  version: "0.1.0",

  // auth
  hmacSecret,
  dataDir: str("DATA_DIR", path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data")),
  tokenTtlMs: int("TOKEN_TTL_MS", 7 * 24 * 60 * 60 * 1000), // 7 days
  passwordMinLen: 8,

  // rate limits (per user, per minute)
  rateLoginPerMin: int("RATE_LOGIN_PER_MIN", 10),
  rateToolPerMin: int("RATE_TOOL_PER_MIN", 60),
  rateRequestPerMin: int("RATE_REQUEST_PER_MIN", 300),

  // web search
  searchProvider: str("SEARCH_PROVIDER", "auto"), // auto | serper | brave | wikipedia
  serperApiKey: str("SERPER_API_KEY", ""),
  braveApiKey: str("BRAVE_API_KEY", ""),
  searchMaxResults: int("SEARCH_MAX_RESULTS", 6),

  // url_fetch
  fetchTimeoutMs: int("FETCH_TIMEOUT_MS", 15000),
  fetchMaxBytes: int("FETCH_MAX_BYTES", 512 * 1024),
  fetchMaxChars: 60000,

  // roblox api
  robloxTimeoutMs: int("ROBLOX_TIMEOUT_MS", 10000),
  userAgent: "ShipDock/0.1 (+https://github.com/shipdock/shipdock)",

  // request body limit
  maxBodyBytes: 256 * 1024,
};
