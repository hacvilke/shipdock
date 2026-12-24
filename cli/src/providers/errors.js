// Provider error taxonomy (Phase 4, Milestone B).
//
// Every adapter failure surfaces as a ProviderError carrying:
//   - kind:      a stable machine-readable category (see ERROR_KINDS)
//   - retryable: whether retrying the SAME provider/model could succeed
//   - status:    the HTTP status, when the failure came from an API response
//   - providerId / model: which route failed (never the API key)
//
// The agent/router layer uses `kind` + `isFallbackEligible` to decide
// whether to offer the user a fallback route. Messages are written for
// humans: they say what happened and what to do next, and they NEVER
// contain credentials (adapters must not interpolate keys into errors).

export const ERROR_KINDS = {
  // No key / no model / no base URL configured for this route. Retrying the
  // same route cannot help until config changes; another route may work.
  CONFIG: "config",
  // The provider rejected the credentials (401/403 auth-class). The same
  // key will keep failing; a different provider with a valid key may work.
  AUTH: "auth",
  // Rate limit (429). May succeed after the provider's reset window; a
  // fallback route with separate quota may succeed immediately.
  RATE_LIMIT: "rate_limit",
  // The account cannot pay for this request right now (402 credits,
  // billing/quota error codes, hard spend limits). Waiting or retrying
  // the same route will not clear it; a different route with its own
  // billing may work immediately.
  BILLING: "billing",
  // The request payload exceeds the provider's per-minute token cap
  // (HTTP 413; e.g. Groq free tier 8,000 TPM). The same payload on the
  // same route can never succeed; a route with a higher cap can.
  TOO_LARGE: "too_large",
  // The requested model does not exist / is unavailable on this provider
  // (404-class, retired slugs). A fallback route can succeed right away.
  MODEL_UNAVAILABLE: "model_unavailable",
  // The request itself was rejected as malformed (400-class). Retrying the
  // same request anywhere will fail the same way — do not fall back.
  BAD_REQUEST: "bad_request",
  // Provider-side failure (5xx). Worth one retry or a fallback.
  SERVER: "server",
  // The request never got a usable HTTP response (DNS, connect, reset).
  NETWORK: "network",
  // Our own per-attempt deadline fired. A retry may succeed.
  TIMEOUT: "timeout",
  // The user cancelled (Ctrl+C). Never retry, never fall back.
  ABORTED: "aborted",
  // Anything else. Treat cautiously: not retryable by default.
  UNKNOWN: "unknown",
};

export class ProviderError extends Error {
  // `detail` carries machine-readable extras for session-level recovery:
  // { subkind: "tpm"|"payload"|"context"|"rate_limit"|"rpm"|"tpd"|"rpd"|
  //   "billing"|"transient_budget", limitTokens?, requestedTokens?,
  //   retryAfterSeconds?, shouldRetry? } — null when the
  // provider gave us nothing parseable.
  constructor(message, { kind = ERROR_KINDS.UNKNOWN, retryable = false, status = null, providerId = null, model = null, detail = null } = {}) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.retryable = retryable;
    this.status = status;
    this.providerId = providerId;
    this.model = model;
    this.detail = detail;
  }
}

// Kinds where trying a DIFFERENT route (another provider/model the user
// configured) has a real chance of succeeding. Deliberately excludes
// BAD_REQUEST (same payload fails everywhere) and ABORTED (user intent).
const FALLBACK_ELIGIBLE_KINDS = new Set([
  ERROR_KINDS.TOO_LARGE,
  ERROR_KINDS.CONFIG,
  ERROR_KINDS.AUTH,
  ERROR_KINDS.RATE_LIMIT,
  ERROR_KINDS.BILLING,
  ERROR_KINDS.MODEL_UNAVAILABLE,
  ERROR_KINDS.NETWORK,
  ERROR_KINDS.TIMEOUT,
  ERROR_KINDS.SERVER,
]);

export function isFallbackEligible(error) {
  return error instanceof ProviderError && FALLBACK_ELIGIBLE_KINDS.has(error.kind);
}

function shortBodyText(bodyText) {
  const text = String(bodyText || "").trim().replace(/\s+/g, " ");
  return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

// B-11: some providers echo the caller's key back inside error bodies
// (OpenAI-style invalid-key errors do this by design). Anything derived
// from a response body must be scrubbed of configured secret material
// before it can reach a terminal, transcript, or log.
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 8) out = out.split(s).join("***");
  }
  return out;
}

/** Collect plausible secret values from a resolved config object. */
export function secretsFromConfig(cfg = {}) {
  const vals = [];
  for (const [k, v] of Object.entries(cfg || {})) {
    if (typeof v === "string" && v.length >= 8 && /key|token|secret/i.test(k)) vals.push(v);
  }
  return vals;
}

// --- Rate-limit response headers -------------------------------------------
// Providers report their buckets on ordinary responses, not just errors
// (OpenAI/Groq: x-ratelimit-limit-tokens etc.; Anthropic: anthropic-
// ratelimit-*). Recording the token ceiling lets the session fit requests
// to the route's per-minute cap BEFORE the first 413, instead of learning
// it from a failure. Hints are keyed by providerId and are advisory only:
// explicit config / 413-learned caps still bind tighter in the budget.
const _rateHints = new Map();

function headerValue(headers, ...names) {
  if (!headers || typeof headers.get !== "function") return null;
  for (const n of names) {
    try {
      const v = headers.get(n);
      if (v != null && v !== "") return v;
    } catch { /* hostile headers object — ignore */ }
  }
  return null;
}
function headerNum(headers, ...names) {
  const v = headerValue(headers, ...names);
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const TPM_HEADER_NAMES = ["x-ratelimit-limit-tokens", "anthropic-ratelimit-input-tokens-limit", "anthropic-ratelimit-tokens-limit"];

export function tpmLimitFromHeaders(headers) {
  return headerNum(headers, ...TPM_HEADER_NAMES);
}

export function retryAfterFromHeaders(headers) {
  const ms = headerNum(headers, "retry-after-ms");
  if (ms > 0) return Math.ceil(ms / 1000);
  return headerNum(headers, "retry-after");
}

// x-should-retry: false is an explicit provider stop signal (OpenAI docs:
// "stop retrying even if the response includes a delay"). Null = no signal.
export function shouldRetryFromHeaders(headers) {
  const v = headerValue(headers, "x-should-retry");
  return v == null ? null : String(v).toLowerCase() !== "false";
}

export function noteRateHints(providerId, headers) {
  if (!providerId || !headers) return null;
  const tpmLimit = tpmLimitFromHeaders(headers);
  const rpmLimit = headerNum(headers, "x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit");
  if (!(tpmLimit > 0) && !(rpmLimit > 0)) return rateHintsFor(providerId);
  const prev = _rateHints.get(providerId) || {};
  const next = { ...prev, updatedAt: Date.now() };
  if (tpmLimit > 0) next.tpmLimit = tpmLimit;
  if (rpmLimit > 0) next.rpmLimit = rpmLimit;
  _rateHints.set(providerId, next);
  return { ...next };
}
export function rateHintsFor(providerId) {
  const h = _rateHints.get(providerId);
  return h ? { ...h } : null;
}
export function resetRateHints() {
  _rateHints.clear();
}

// Bodies that mean "this account/quota cannot pay", as opposed to a
// transient rate bucket. Shared by classifyHttpError and the OpenAI-core
// 429 fast path so both classify billing the same way.
export function isBillingLikeBody(text) {
  return /insufficient_quota|credit_balance_exhausted|billing_not_active|spend[_ ]limit|spending cap|insufficient credit|credits? (?:exhausted|depleted)|billing (?:issue|problem|not active)/i.test(String(text || ""));
}

/**
 * Turn an HTTP error response into a classified ProviderError.
 *
 * `label` is the human provider name ("Anthropic"). Provider-specific
 * friendly messages (e.g. OpenRouter's retired-free-slug hint, Groq's
 * tokens-per-minute wording) stay in their adapters, which call this only
 * as the generic fallback.
 */
export function classifyHttpError({ label, providerId, model, status, bodyText = "", retryAfterSeconds = 0, secrets = [], headers = null }) {
  const detail = redactSecrets(shortBodyText(bodyText), secrets);
  const base = { providerId, model, status };
  // Header-derived retry guidance (an explicit retryAfterSeconds still
  // wins, for back-compat with callers that already parsed it).
  const retryAfter = retryAfterSeconds || retryAfterFromHeaders(headers) || 0;
  const shouldRetry = shouldRetryFromHeaders(headers);
  const headerTpmLimit = tpmLimitFromHeaders(headers);

  if (status === 401 || status === 403) {
    return new ProviderError(
      `${label} rejected the credentials (HTTP ${status}). Check the configured key for this provider, ` +
        `or pick another route: /model <provider:model>.${detail ? ` Provider said: ${detail}` : ""}`,
      { ...base, kind: ERROR_KINDS.AUTH, retryable: false }
    );
  }
  if (status === 404) {
    return new ProviderError(
      `${label} has no model "${model || "(none set)"}" (HTTP 404). It may be retired or mistyped — ` +
        `list live models with \`shipdock providers --models ${providerId}\`, or pin another route with /model.${detail ? ` Provider said: ${detail}` : ""}`,
      { ...base, kind: ERROR_KINDS.MODEL_UNAVAILABLE, retryable: false }
    );
  }
  if (status === 402) {
    // OpenRouter splits 402 by error.metadata.limit_source: the in-flight
    // budget variant is transient (honor Retry-After); credits/key-limit
    // variants are account billing. Anthropic 402 is billing outright.
    const src = /"limit_source"\s*:\s*"([^"]+)"/.exec(detail);
    const limitSource = src ? src[1] : "";
    if (limitSource === "openrouter_in_flight_budget") {
      const waitHint = retryAfter > 0 ? ` Wait ~${retryAfter}s, then send again.` : " Wait a moment, then send again.";
      return new ProviderError(
        `${label} is temporarily at its in-flight request budget (HTTP 402).${waitHint}${detail ? ` Provider said: ${detail}` : ""}`,
        { ...base, kind: ERROR_KINDS.RATE_LIMIT, retryable: true, detail: { subkind: "transient_budget", retryAfterSeconds: retryAfter } }
      );
    }
    return new ProviderError(
      `${label} reports a billing limit (HTTP 402): this key/account cannot pay for the request right now. ` +
        `Waiting or retrying the same route will not clear it — check credits/spend limits for this key, ` +
        `or pick another route: /model <provider:model>.${detail ? ` Provider said: ${detail}` : ""}`,
      { ...base, kind: ERROR_KINDS.BILLING, retryable: false, detail: { subkind: "billing" } }
    );
  }
  if (status === 429) {
    // Hard spend limits and billing codes also arrive as 429, and
    // x-should-retry: false is an explicit stop signal — none of those
    // clear by waiting seconds. Billing is its own non-retryable kind.
    if (isBillingLikeBody(detail)) {
      return new ProviderError(
        `${label} reports a billing/spend limit (HTTP 429): this account/key is out of quota or credits. ` +
          `Waiting or retrying the same route will not clear it — check credits/spend limits for this key, ` +
          `or pick another route: /model <provider:model>.${detail ? ` Provider said: ${detail}` : ""}`,
        { ...base, kind: ERROR_KINDS.BILLING, retryable: false, detail: { subkind: "billing", retryAfterSeconds: retryAfter } }
      );
    }
    const waitHint = retryAfter > 0 ? ` Wait ~${retryAfter}s, then send again.` : " Wait a moment, then send again.";
    const errDetail = { subkind: "rate_limit", retryAfterSeconds: retryAfter };
    if (shouldRetry === false) errDetail.shouldRetry = false;
    if (headerTpmLimit > 0) errDetail.limitTokens = headerTpmLimit;
    return new ProviderError(
      `${label} rate limit hit (HTTP 429).${waitHint}${detail ? ` Provider said: ${detail}` : ""} ` +
        `To switch now: /model <provider:model> (e.g. /model gemini:gemini-2.5-flash).`,
      { ...base, kind: ERROR_KINDS.RATE_LIMIT, retryable: shouldRetry !== false, detail: errDetail }
    );
  }
  if (status === 413) {
    // Groq-style TPM rejections carry the numbers ("Limit 8000, Requested
    // 8900"): parse them so the session can learn this route's cap and
    // shrink/wait instead of repeating the identical oversized request.
    const lim = /(?:limit|maximum)\s*[:\s]*(\d[\d,]*)/i.exec(detail);
    const req = /requested\s*[:\s]*(\d[\d,]*)/i.exec(detail);
    const limitTokens = lim ? Number(lim[1].replace(/,/g, "")) : 0;
    const requestedTokens = req ? Number(req[1].replace(/,/g, "")) : 0;
    const isTpm = /tokens per minute|per-minute|\btpm\b/i.test(detail) || (limitTokens > 0 && requestedTokens > 0);
    const learned = limitTokens > 0 ? ` ShipDock will remember this cap (~${limitTokens.toLocaleString()} tokens/min) and shrink requests to fit.` : "";
    return new ProviderError(
      `${label} rejected the request as too large for its per-minute token limit (HTTP 413). ` +
        `ShipDock's fixed overhead (system prompt + tools) counts against that limit, so even a short ` +
        `first message can exceed free-tier caps (e.g. Groq free: 8,000 tokens/minute).${learned} ` +
        `Switch to a model with a higher limit: /model gemini:gemini-2.5-flash \u2014 or wait ~1 minute and retry.${detail ? ` Provider said: ${detail}` : ""}`,
      { ...base, kind: ERROR_KINDS.TOO_LARGE, retryable: isTpm, detail: { subkind: isTpm ? "tpm" : "payload", limitTokens, requestedTokens, retryAfterSeconds: retryAfter } }
    );
  }
  if (status === 400 || status === 422) {
    // Context-window overflow arrives as a 400 ("maximum context length is
    // N tokens"). That is recoverable by shrinking the conversation —
    // classify it TOO_LARGE/context, not BAD_REQUEST.
    if (/maximum context length|context_length_exceeded|context window|too many tokens|prompt is too long|input is too long/i.test(detail)) {
      return new ProviderError(
        `${label} reports the conversation exceeds the model's context window (HTTP ${status}). ` +
          `ShipDock compresses earlier turns (keeping an evidence digest) and retries automatically.${detail ? ` Provider said: ${detail}` : ""}`,
        { ...base, kind: ERROR_KINDS.TOO_LARGE, retryable: false, detail: { subkind: "context" } }
      );
    }
    return new ProviderError(
      `${label} rejected the request as malformed (HTTP ${status}).${detail ? ` Provider said: ${detail}` : ""} ` +
        `If this persists across models, please report it with the provider message above.`,
      { ...base, kind: ERROR_KINDS.BAD_REQUEST, retryable: false }
    );
  }
  if (status >= 500) {
    return new ProviderError(
      `${label} had a server error (HTTP ${status}).${detail ? ` Provider said: ${detail}` : ""} ` +
        `Retrying in a moment often works; a fallback route may work immediately.`,
      { ...base, kind: ERROR_KINDS.SERVER, retryable: true }
    );
  }
  return new ProviderError(
    `${label} HTTP ${status}${detail ? `: ${detail}` : ""}`,
    { ...base, kind: ERROR_KINDS.UNKNOWN, retryable: false }
  );
}

/** The standard "no key configured" error for a provider route. */
export function missingKeyError({ label, providerId, model, envVar, loginProvider }) {
  return new ProviderError(
    `No ${label} API key. Run \`shipdock login --provider ${loginProvider}\` or set ${envVar}.`,
    { kind: ERROR_KINDS.CONFIG, retryable: false, providerId, model }
  );
}
