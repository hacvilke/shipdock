// Provider header/billing correctness (research-first directive, decisions
// D1–D6 in SHIPDOCK_RESEARCH_NOTES.md):
//  - rate-limit ceilings learned from RESPONSE headers (not only 413s)
//  - billing/spend/credits rejections classified non-retryable; never
//    waited on or resent (x-should-retry: false honored)
//  - OpenRouter 402 branched on error.metadata.limit_source
//  - TPM-shaped failures shrink before waiting; impossible requests are
//    not resent unchanged
//  - Anthropic system prefix carries a cache_control breakpoint
//  - count_tokens/countTokens adapters + one-shot session calibration
// All provider traffic is mocked (headers/bodies shaped per the official
// docs); no live-provider claims are made from these tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { Session } = await import("../src/session.js");
const {
  classifyHttpError, ERROR_KINDS, ProviderError,
  noteRateHints, rateHintsFor, resetRateHints,
} = await import("../src/providers/errors.js");
const { getAdapter } = await import("../src/providers/index.js");

function fakeHeaders(map = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(map)) lower[k.toLowerCase()] = String(v);
  return { get: (n) => (n && n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) };
}

function fakeJsonFetch(payload, { status = 200, capture = null, headers = null } = {}) {
  return async (url, opts = {}) => {
    if (capture) capture.push({ url, opts });
    return {
      ok: status < 400,
      status,
      headers: headers || { get: () => null },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    };
  };
}

// Minimal ok-SSE response for the Anthropic adapter: one message_start
// chunk, then done. createSSE only needs well-formed event/data lines.
function fakeSseResponse(headers) {
  const chunk = new TextEncoder().encode(
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  );
  let sent = false;
  return {
    ok: true,
    status: 200,
    headers,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: chunk };
        },
      }),
    },
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-hdr-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}

function fakeProvider(script) {
  let calls = 0;
  return {
    calls: () => calls,
    async chatStream() {
      const step = script[Math.min(calls, script.length - 1)];
      calls++;
      if (step && step.throw) throw step.throw;
      return { text: "done", toolCalls: [], usage: { input_tokens: 10, output_tokens: 2 } };
    },
  };
}
function stubProvider(s, p) {
  Object.defineProperty(s, "provider", { value: p, configurable: true });
}
async function makeSession(t, cfgOver = {}) {
  const warns = [];
  const infos = [];
  const ui = {
    onText() {}, onInfo(m) { infos.push(String(m)); }, onWarn(m) { warns.push(String(m)); },
    onStatus() {}, onToolStart() {}, onToolEnd() {}, onAssistantDone() {}, promptApproval: async () => true,
  };
  const s = new Session({
    cfg: { provider: "groq", model: "openai/gpt-oss-120b", ...cfgOver },
    cwd: tmpDir(t), bridgeServer: null, luauAnalyzePath: null, ui,
  });
  await s.init();
  s._sleep = async () => {};
  return { s, warns, infos };
}

// ------------------------------------------------------------- classifier
test("classify: x-should-retry:false on 429 is non-retryable with shouldRetry detail", () => {
  const e = classifyHttpError({
    label: "OpenAI", providerId: "openai", model: "x", status: 429,
    bodyText: "Rate limit reached", headers: fakeHeaders({ "x-should-retry": "false", "retry-after-ms": "56000" }),
  });
  assert.equal(e.kind, ERROR_KINDS.RATE_LIMIT);
  assert.equal(e.retryable, false, "provider stop signal must not be retried");
  assert.equal(e.detail.shouldRetry, false);
  assert.equal(e.detail.retryAfterSeconds, 56, "retry-after-ms derives seconds");
});

test("classify: billing-code 429s are BILLING, never retryable rate limits", () => {
  for (const body of [
    JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }),
    JSON.stringify({ error: { code: "credit_balance_exhausted", message: "credits exhausted" } }),
    "You have reached your spend limit for this organization",
  ]) {
    const e = classifyHttpError({ label: "OpenAI", providerId: "openai", model: "x", status: 429, bodyText: body });
    assert.equal(e.kind, ERROR_KINDS.BILLING, body);
    assert.equal(e.retryable, false);
    assert.equal(e.detail.subkind, "billing");
  }
});

test("classify: plain 429 stays retryable rate_limit (back-compat)", () => {
  const e = classifyHttpError({ label: "Groq", providerId: "groq", model: "x", status: 429, bodyText: "Rate limit reached", retryAfterSeconds: 7 });
  assert.equal(e.kind, ERROR_KINDS.RATE_LIMIT);
  assert.equal(e.retryable, true);
  assert.equal(e.detail.retryAfterSeconds, 7);
  const withTpm = classifyHttpError({
    label: "OpenAI", providerId: "openai", model: "x", status: 429, bodyText: "Rate limit reached",
    headers: fakeHeaders({ "x-ratelimit-limit-tokens": "150000" }),
  });
  assert.equal(withTpm.detail.limitTokens, 150000, "TPM ceiling carried from headers");
});

test("classify: OpenRouter 402 branches on metadata.limit_source", () => {
  const transient = classifyHttpError({
    label: "OpenRouter", providerId: "openrouter", model: "x", status: 402,
    bodyText: JSON.stringify({ error: { code: 402, message: "in-flight budget", metadata: { limit_source: "openrouter_in_flight_budget" } } }),
    headers: fakeHeaders({ "retry-after": "9" }),
  });
  assert.equal(transient.kind, ERROR_KINDS.RATE_LIMIT);
  assert.equal(transient.retryable, true);
  assert.equal(transient.detail.subkind, "transient_budget");
  assert.equal(transient.detail.retryAfterSeconds, 9);

  const credits = classifyHttpError({
    label: "OpenRouter", providerId: "openrouter", model: "x", status: 402,
    bodyText: JSON.stringify({ error: { code: 402, message: "insufficient credits", metadata: { limit_source: "openrouter_credits" } } }),
  });
  assert.equal(credits.kind, ERROR_KINDS.BILLING);
  assert.equal(credits.retryable, false);

  const anthropic402 = classifyHttpError({
    label: "Anthropic", providerId: "anthropic", model: "x", status: 402,
    bodyText: JSON.stringify({ error: { type: "billing_error", message: "billed" } }),
  });
  assert.equal(anthropic402.kind, ERROR_KINDS.BILLING, "402 without transient marker is billing");
});

// ------------------------------------------------------------------ hints
test("hints: TPM learned from success headers per provider; reset clears", (t) => {
  resetRateHints();
  t.after(() => resetRateHints());
  assert.equal(rateHintsFor("groq"), null);
  noteRateHints("groq", fakeHeaders({ "x-ratelimit-limit-tokens": "8000", "x-ratelimit-limit-requests": "30" }));
  assert.equal(rateHintsFor("groq").tpmLimit, 8000);
  assert.equal(rateHintsFor("groq").rpmLimit, 30);
  noteRateHints("anthropic", fakeHeaders({ "anthropic-ratelimit-input-tokens-limit": "50000" }));
  assert.equal(rateHintsFor("anthropic").tpmLimit, 50000);
  assert.equal(rateHintsFor("groq").tpmLimit, 8000, "providers do not overwrite each other");
  // A later response without limit headers must not erase what was learned.
  noteRateHints("groq", fakeHeaders({ "x-ratelimit-remaining-tokens": "100" }));
  assert.equal(rateHintsFor("groq").tpmLimit, 8000);
  resetRateHints();
  assert.equal(rateHintsFor("groq"), null);
});

test("session budget: header-learned TPM binds before any 413; explicit config still wins", async (t) => {
  resetRateHints();
  t.after(() => resetRateHints());
  const { s } = await makeSession(t, {});
  assert.equal(s.tokenBudgetTokens(), 0, "nothing known yet");
  noteRateHints("groq", fakeHeaders({ "x-ratelimit-limit-tokens": "8000" }));
  assert.equal(s.tokenBudgetTokens(), 8000, "header cap fits requests proactively");
  const { s: s2 } = await makeSession(t, { tokenBudget: 4000 });
  assert.equal(s2.tokenBudgetTokens(), 4000, "explicit config beats header hints");
});

// --------------------------------------------------------------- recovery
test("recovery: billing error ends the turn immediately — no retry, no wait", async (t) => {
  const billing = classifyHttpError({
    label: "OpenAI", providerId: "openai", model: "x", status: 429,
    bodyText: JSON.stringify({ error: { code: "insufficient_quota", message: "quota" } }),
  });
  const { s, warns } = await makeSession(t, {});
  const provider = fakeProvider([{ throw: billing }, { ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("hello");
  assert.equal(out.ok, false);
  assert.equal(provider.calls(), 1, "same-route resend must not happen");
  assert.ok(warns.some((w) => w.includes("not retrying")), "operator told why");
  assert.ok(!warns.some((w) => w.includes("waiting ~")), "no pointless wait");
  assert.ok(s.history.some((h) => h.role === "user" && h.text === "hello"), "conversation intact");
});

test("recovery: x-should-retry:false rate limit is terminal (no wait/retry)", async (t) => {
  const stop = new ProviderError("rate limited, provider says stop", {
    kind: ERROR_KINDS.RATE_LIMIT, retryable: false, providerId: "openai", model: "x",
    detail: { subkind: "rate_limit", retryAfterSeconds: 30, shouldRetry: false },
  });
  const { s, warns } = await makeSession(t, {});
  const provider = fakeProvider([{ throw: stop }, { ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("hello");
  assert.equal(out.ok, false);
  assert.equal(provider.calls(), 1);
  assert.ok(warns.some((w) => w.includes("not retrying") || w.includes("asked us not to retry")));
});

test("recovery: TPM 429 shrinks history BEFORE any wait (no waiting warn)", async (t) => {
  const { s, warns } = await makeSession(t, {});
  for (let i = 0; i < 4; i++) {
    s.history.push({ role: "user", text: `turn ${i} objective` });
    s.history.push({ role: "assistant", text: "working", calls: [] });
    s.history.push({ role: "tool", id: String(i), name: "place_inspect", result: "y".repeat(8000) });
    s.history.push({ role: "assistant", text: `turn ${i} done` });
  }
  const tpm429 = new ProviderError("tpm rate limit", {
    kind: ERROR_KINDS.RATE_LIMIT, retryable: true, providerId: "openai", model: "x",
    detail: { subkind: "tpm", limitTokens: 8000, requestedTokens: 9000, retryAfterSeconds: 30 },
  });
  const provider = fakeProvider([{ throw: tpm429 }, { ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("next question");
  assert.equal(out.ok, true);
  assert.equal(provider.calls(), 2);
  assert.ok(warns.some((w) => w.includes("learned this route's cap")), "cap learned from the 429 detail");
  assert.ok(warns.some((w) => w.includes("compressed earlier turns")), "shrunk first");
  assert.ok(!warns.some((w) => w.includes("waiting ~")), "no 30s wait before an available shrink");
});

// ------------------------------------------------------- anthropic adapter
test("anthropic: system block carries cache_control; success headers noted", async (t) => {
  resetRateHints();
  t.after(() => resetRateHints());
  const Anthropic = getAdapter("anthropic");
  const capture = [];
  const headers = fakeHeaders({ "anthropic-ratelimit-input-tokens-limit": "50000" });
  const fetchImpl = async (url, opts = {}) => {
    capture.push({ url, opts });
    return fakeSseResponse(headers);
  };
  const res = await Anthropic.chatStream(
    { anthropicKey: "k-test", anthropicBaseUrl: "https://api.anthropic.com" },
    {
      model: "claude-test", system: "SYS-PREFIX",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object" } }],
      fetchImpl,
    },
    {}
  );
  assert.equal(res.usage.input_tokens, 5);
  assert.equal(capture.length, 1);
  const body = JSON.parse(capture[0].opts.body);
  assert.equal(body.system[0].text, "SYS-PREFIX");
  assert.equal(body.system[0].cache_control.type, "ephemeral", "static prefix cached");
  assert.equal(rateHintsFor("anthropic").tpmLimit, 50000, "success headers learned");
});

test("anthropic countTokens: returns input_tokens; null on HTTP error or missing key", async () => {
  const Anthropic = getAdapter("anthropic");
  const capture = [];
  const ok = await Anthropic.countTokens(
    { anthropicKey: "k-test", anthropicBaseUrl: "https://api.anthropic.com" },
    {
      model: "claude-test", system: "S",
      messages: [{ role: "user", text: "hello" }],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object" } }],
      fetchImpl: fakeJsonFetch({ input_tokens: 1234 }, { capture }),
    }
  );
  assert.equal(ok, 1234);
  assert.ok(capture[0].url.endsWith("/v1/messages/count_tokens"));
  const body = JSON.parse(capture[0].opts.body);
  assert.equal(body.system[0].cache_control.type, "ephemeral", "count mirrors the sent payload");
  const bad = await Anthropic.countTokens(
    { anthropicKey: "k-test", anthropicBaseUrl: "https://api.anthropic.com" },
    { model: "claude-test", messages: [{ role: "user", text: "hi" }], fetchImpl: fakeJsonFetch({ error: {} }, { status: 429 }) }
  );
  assert.equal(bad, null);
  assert.equal(await Anthropic.countTokens({}, { model: "claude-test", messages: [] }), null, "no key -> null, no throw");
});

// ---------------------------------------------------------- gemini adapter
test("gemini countTokens: returns totalTokens; null on HTTP error", async () => {
  const Gemini = getAdapter("gemini");
  const capture = [];
  const n = await Gemini.countTokens(
    { geminiKey: "k-test", geminiBaseUrl: "https://generativelanguage.googleapis.com" },
    {
      model: "gemini-test", system: "S",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object", properties: {} } }],
      fetchImpl: fakeJsonFetch({ totalTokens: 4321 }, { capture }),
    }
  );
  assert.equal(n, 4321);
  assert.ok(capture[0].url.includes(":countTokens"), capture[0].url);
  const body = JSON.parse(capture[0].opts.body);
  assert.equal(body.systemInstruction.parts[0].text, "S");
  assert.equal(body.tools[0].functionDeclarations[0].name, "t");
  assert.ok(Array.isArray(body.contents));
  const bad = await Gemini.countTokens(
    { geminiKey: "k-test", geminiBaseUrl: "https://generativelanguage.googleapis.com" },
    { model: "gemini-test", messages: [{ role: "user", text: "hi" }], fetchImpl: fakeJsonFetch({ error: {} }, { status: 429 }) }
  );
  assert.equal(bad, null);
});

// --------------------------------------------------- openai-core 429 path
test("openai core: billing 429 throws BILLING; x-should-retry:false is non-retryable tpm detail", async (t) => {
  t.after(() => resetRateHints());
  const Groq = getAdapter("groq");
  const cfg = { groqKey: "k-test", groqBaseUrl: "https://example.test/openai" };
  const params = (fetchImpl) => ({ model: "m-test", messages: [{ role: "user", text: "hi" }], fetchImpl });

  await assert.rejects(
    Groq.chatStream(cfg, params(fakeJsonFetch(
      { error: { code: "insufficient_quota", message: "quota" } }, { status: 429 }
    )), {}),
    (e) => e.kind === ERROR_KINDS.BILLING && e.retryable === false
  );

  await assert.rejects(
    Groq.chatStream(cfg, params(fakeJsonFetch(
      { error: { message: "Rate limit reached for model m-test on tokens per minute (TPM)" } },
      { status: 429, headers: fakeHeaders({ "x-should-retry": "false", "x-ratelimit-limit-tokens": "8000", "retry-after": "3" }) }
    )), {}),
    (e) => {
      assert.equal(e.kind, ERROR_KINDS.RATE_LIMIT);
      assert.equal(e.retryable, false);
      assert.equal(e.detail.subkind, "tpm");
      assert.equal(e.detail.shouldRetry, false);
      assert.equal(e.detail.limitTokens, 8000);
      return true;
    }
  );
});

// ------------------------------------------------------------- calibration
test("calibration: boundary estimate triggers one exact count; factor applies; once per session", async (t) => {
  let fetches = 0;
  let answer = 0;
  const mkFetch = () => async () => {
    fetches++;
    return {
      ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ input_tokens: answer }), text: async () => "{}",
    };
  };
  const cfgOver = {
    provider: "anthropic", anthropicKey: "k-test",
    anthropicBaseUrl: "https://api.anthropic.com", fetchImpl: mkFetch(),
  };
  const { s, infos } = await makeSession(t, cfgOver);
  Object.defineProperty(s, "route", { value: { providerId: "anthropic", model: "claude-test", reason: "test" }, configurable: true });
  const system = "s".repeat(4000);
  s.history.push({ role: "user", text: "u".repeat(4000) });
  const est = s.estimateRequestTokens(system).total;
  assert.ok(est >= 1600, `estimate ${est} must reach the 2000-budget boundary zone in this fixture`);
  answer = Math.round(est * 1.25);
  await s._calibrateTokens(system, 2000);
  assert.equal(fetches, 1, "exactly one count call");
  assert.equal(s._tokenCalibration, 1.25);
  assert.ok(infos.some((m) => m.includes("calibrated token estimates")), "calibration announced");
  assert.ok(s.estimateRequestTokens(system).total > est, "later estimates use the factor");
  await s._calibrateTokens(system, 2000);
  assert.equal(fetches, 1, "never re-counts within a session");

  // Below the boundary the provider is never called.
  const { s: s2 } = await makeSession(t, cfgOver);
  Object.defineProperty(s2, "route", { value: { providerId: "anthropic", model: "claude-test", reason: "test" }, configurable: true });
  s2.history.push({ role: "user", text: "u".repeat(4000) });
  await s2._calibrateTokens(system, 10_000_000);
  assert.equal(fetches, 1, "no count call far below the boundary");
  assert.equal(s2._tokenCalibration, 1);
});
