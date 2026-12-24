// Stage 4: context budgeting & provider-error recovery.
// Covers: error classification detail (TPM numbers, context overflow),
// budget resolution, pre-send fitting, bounded recovery with backoff /
// rung-by-rung shrinkage, TPM-cap learning, and the /context breakdown.
// The live failure this guards: Groq free-tier TPM 413s
// ("Limit 8000, Requested 10585") after a large inspection, with no
// recovery path except giving up.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { Session } = await import("../src/session.js");
const { classifyHttpError, ERROR_KINDS } = await import("../src/providers/errors.js");
const { TUI } = await import("../src/tui/tui.js");

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-ctx-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}

const tpmError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "openai/gpt-oss-120b", status: 413,
  bodyText: JSON.stringify({ error: { message: "Request too large for model openai/gpt-oss-120b on tokens per minute (TPM): Limit 8000, Requested 10585. Please try again in 13s." } }),
});
const ctxError = () => classifyHttpError({
  label: "OpenAI", providerId: "openai", model: "x", status: 400,
  bodyText: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.",
});
const payloadError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "x", status: 413,
  bodyText: JSON.stringify({ error: { message: "Request Entity Too Large" } }),
});
const rateError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "x", status: 429, bodyText: "Rate limit reached", retryAfterSeconds: 7,
});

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

// Session.provider is a getter (fresh routed provider per access) — shadow
// it per-instance for the stub.
function stubProvider(s, p) {
  Object.defineProperty(s, "provider", { value: p, configurable: true });
}

async function makeSession(t, cfgOver = {}) {
  const warns = [];
  const ui = {
    onText() {}, onInfo() {}, onWarn(m) { warns.push(String(m)); }, onStatus() {},
    onToolStart() {}, onToolEnd() {}, onAssistantDone() {}, promptApproval: async () => true,
  };
  const s = new Session({
    cfg: { provider: "groq", model: "openai/gpt-oss-120b", ...cfgOver },
    cwd: tmpDir(t), bridgeServer: null, luauAnalyzePath: null, ui,
  });
  await s.init();
  s._sleep = async () => {}; // tests never really wait
  return { s, warns };
}

test("classification: Groq TPM 413 parses limit/requested; context 400 is too_large/context", () => {
  const tpm = tpmError();
  assert.equal(tpm.kind, ERROR_KINDS.TOO_LARGE);
  assert.equal(tpm.retryable, true);
  assert.equal(tpm.detail.subkind, "tpm");
  assert.equal(tpm.detail.limitTokens, 8000);
  assert.equal(tpm.detail.requestedTokens, 10585);

  const ctx = ctxError();
  assert.equal(ctx.kind, ERROR_KINDS.TOO_LARGE, "context overflow must not be bad_request");
  assert.equal(ctx.detail.subkind, "context");

  const payload = payloadError();
  assert.equal(payload.kind, ERROR_KINDS.TOO_LARGE);
  assert.equal(payload.detail.subkind, "payload");
  assert.equal(payload.detail.limitTokens, 0);

  const rate = rateError();
  assert.equal(rate.kind, ERROR_KINDS.RATE_LIMIT);
  assert.equal(rate.detail.retryAfterSeconds, 7);

  const bad = classifyHttpError({ label: "OpenAI", providerId: "openai", model: "x", status: 400, bodyText: "Invalid parameter: tool_choice" });
  assert.equal(bad.kind, ERROR_KINDS.BAD_REQUEST);
});

test("budget resolution: explicit > learned TPM > window*0.85; unknown stays 0", async (t) => {
  const { s } = await makeSession(t, {});
  assert.equal(s.tokenBudgetTokens(), 0, "nothing known yet");
  s.cfg.contextWindowTokens = 100000;
  assert.equal(s.tokenBudgetTokens(), 85000);
  s._tpmLimit = 8000;
  assert.equal(s.tokenBudgetTokens(), 8000, "learned TPM cap binds below the window");
  s.cfg.tokenBudget = 4000;
  assert.equal(s.tokenBudgetTokens(), 4000, "explicit config wins over everything");
});

test("estimate: request estimate is sum of system + tools + history", async (t) => {
  const { s } = await makeSession(t, {});
  const est = s.estimateRequestTokens(s.systemPrompt());
  assert.ok(est.system > 1000, "system prompt measured");
  assert.ok(est.tools > 100, "core tools measured");
  assert.equal(est.total, est.system + est.tools + est.history);
  s.history.push({ role: "user", text: "x".repeat(4000) });
  const est2 = s.estimateRequestTokens(s.systemPrompt());
  assert.ok(est2.history >= 1000, "history growth counted");
});

test("recovery: TPM 413 learns the cap, waits, retries same payload, succeeds", async (t) => {
  const { s, warns } = await makeSession(t, {});
  const provider = fakeProvider([{ throw: tpmError() }, { ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("hello");
  assert.equal(out.ok, true);
  assert.equal(provider.calls(), 2);
  assert.equal(s._tpmLimit, 8000, "cap learned from the 413 body");
  assert.equal(s.tokenBudgetTokens(), 8000);
  assert.ok(warns.some((w) => w.includes("learned this route's cap")), "learning is announced");
  assert.ok(warns.some((w) => w.includes("waiting ~5s")), "backoff announced");
});

test("recovery: context-overflow compresses history (digest kept) then succeeds", async (t) => {
  const { s, warns } = await makeSession(t, {});
  // ~4 turns x 8k-char tool results (~2000 tok each) — over an 8000 budget
  // once system+tools are counted, under the agent's legacy 48k-char cap.
  for (let i = 0; i < 4; i++) {
    s.history.push({ role: "user", text: `turn ${i} objective` });
    s.history.push({ role: "assistant", text: "working", calls: [] });
    s.history.push({ role: "tool", id: String(i), name: "place_inspect", result: "y".repeat(8000) });
    s.history.push({ role: "assistant", text: `turn ${i} done` });
  }
  const provider = fakeProvider([{ throw: ctxError() }, { ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("next question");
  assert.equal(out.ok, true);
  assert.equal(provider.calls(), 2);
  assert.ok(s.history.some((h) => h.role === "user" && String(h.text).includes("compressed")), "evidence digest inserted");
  assert.ok(warns.some((w) => w.includes("compressed earlier turns")), "compression announced");
  assert.ok(s.history.some((h) => String(h.text || "").includes("next question")), "active turn intact");
});

test("recovery: payload 413 with searched tools loaded unloads them and retries (core set)", async (t) => {
  const { s, warns } = await makeSession(t, {});
  const deferred = s.tools.find((x) => !s.requestTools().some((r) => r.name === x.name));
  assert.ok(deferred, "a deferred tool exists to load");
  s._loadTool(deferred.name);
  assert.ok(s.loadedTools.size > 0);
  stubProvider(s, fakeProvider([{ throw: payloadError() }, { ok: true }]));
  const out = await s.send("hi");
  assert.equal(out.ok, true);
  assert.equal(s.loadedTools.size, 0, "searched tools unloaded on retry");
  assert.ok(warns.some((w) => w.includes("unloaded searched tools, retrying with the core set")));
});

test("recovery: persistent TPM failure is bounded, explains, and keeps the conversation", async (t) => {
  const { s, warns } = await makeSession(t, {});
  const provider = fakeProvider([{ throw: tpmError() }]); // repeats forever
  stubProvider(s, provider);
  const out = await s.send("hello");
  assert.equal(out.ok, false, "gives up after bounded attempts");
  assert.ok(provider.calls() <= 4, `bounded retries, got ${provider.calls()} calls`);
  assert.ok(provider.calls() >= 2, "did retry");
  assert.ok(warns.some((w) => w.includes("still failing after")), "final explanation shown");
  assert.ok(warns.some((w) => w.includes("never switches models silently")), "no silent model switch");
  assert.ok(s.history.some((h) => h.role === "user" && h.text === "hello"), "user turn preserved");
});

test("pre-send fit: over-budget request sheds searched tools before the first call", async (t) => {
  const { s, warns } = await makeSession(t, { tokenBudget: 50 });
  const deferred = s.tools.find((x) => !s.requestTools().some((r) => r.name === x.name));
  s._loadTool(deferred.name);
  const provider = fakeProvider([{ ok: true }]);
  stubProvider(s, provider);
  const out = await s.send("hi");
  assert.equal(out.ok, true);
  assert.equal(provider.calls(), 1, "no failure needed — fitted before sending");
  assert.equal(s.loadedTools.size, 0);
  assert.ok(warns.some((w) => w.includes("over budget") && w.includes("unloaded searched tools")));
});

test("/context: component table with budget lines; no-session handled", () => {
  const writes = [];
  const ui = new TUI({ tools: [] }, { out: { write: (s) => writes.push(String(s)) } });
  ui.session = {
    systemPrompt: () => "word ".repeat(400),
    requestTools: () => [{ name: "tool_a", description: "d", inputSchema: {} }],
    history: [{ role: "user", text: "hello" }],
    lazyTools: true,
    loadedTools: new Set(["tool_a"]),
    tokenBudgetTokens: () => 8000,
    contextWindowTokens: 0,
    _tpmLimit: 8000,
    totalUsage: { input_tokens: 1234, output_tokens: 56, cached_tokens: 0 },
  };
  ui._slash("/context");
  const out = writes.join("");
  const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(plain, /Context budget/);
  assert.match(plain, /┌/);
  assert.match(plain, /System prompt/);
  assert.match(plain, /Tools sent \(1; 1 searched loaded\)/);
  assert.match(plain, /per-minute cap learned from provider: ~8,000 tok\/min/);
  assert.match(plain, /effective budget: 8,000 tok/);
  assert.match(plain, /provider-reported\): ↑1,234 ↓56 tok/);

  writes.length = 0;
  ui.session = null;
  ui._slash("/context");
  assert.match(writes.join(""), /no active session/);
});
