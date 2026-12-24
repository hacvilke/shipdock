// Pipeline reliability audit (0.31.2): the request/response lifecycle
// behind the stale-greeting incident. Covers, with deterministic mocks:
//  - TUI live-region segment lifecycle: a failed attempt's partial text
//    must not re-render above the recovery answer, and a previous turn's
//    greeting must never reappear inside a later turn
//  - outbound maxTokens fitted to the known budget headroom (input +
//    max_completion_tokens counted against per-minute caps)
//  - recovery unloads only tools loaded during the failing turn first
//  - tool_search relevance cap + compact signatures (no double-billed
//    full schemas in the discovery result)
//  - consecutive-turn history integrity (no response substitution)
//  - identical provider errors printed once per turn, not per attempt
//  - Groq TPM wording: tokens/minute is input + output combined
// All provider traffic is mocked; no live-provider claims from this file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { Session } = await import("../src/session.js");
const { runAgent } = await import("../src/agent.js");
const { classifyHttpError, ERROR_KINDS, resetRateHints } = await import("../src/providers/errors.js");
const { getAdapter } = await import("../src/providers/index.js");
const { TUI } = await import("../src/tui/tui.js");

try { Object.defineProperty(process.stdout, "columns", { configurable: true, get: () => 72 }); } catch { /* ignore */ }

// ---- fake terminal (same emulator pattern as tui-live.test.js) -------------
class FakeTerm {
  constructor(cols = 72, rows = 40) {
    this.cols = cols; this.rows = rows;
    this.grid = Array.from({ length: rows }, () => new Array(cols).fill(" "));
    this.x = 0; this.y = 0;
  }
  _scroll() { this.grid.shift(); this.grid.push(new Array(this.cols).fill(" ")); this.y = this.rows - 1; }
  _advance() { this.x++; if (this.x >= this.cols) { this.x = 0; this.y++; if (this.y >= this.rows) this._scroll(); } }
  write(s) {
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === "\x1b" && s[i + 1] === "[") {
        let j = i + 2, params = "";
        while (j < s.length && /[0-9;]/.test(s[j])) params += s[j++];
        const letter = s[j], n = parseInt(params || "1", 10) || 1;
        if (letter === "A") this.y = Math.max(0, this.y - n);
        else if (letter === "B") this.y = Math.min(this.rows - 1, this.y + n);
        else if (letter === "G") this.x = Math.max(0, n - 1);
        else if (letter === "K" && params === "2") for (let x = 0; x < this.cols; x++) this.grid[this.y][x] = " ";
        else if (letter === "K") for (let x = this.x; x < this.cols; x++) this.grid[this.y][x] = " ";
        i = j + 1; continue;
      }
      if (c === "\n") { this.x = 0; this.y++; if (this.y >= this.rows) this._scroll(); i++; continue; }
      if (c === "\r") { this.x = 0; i++; continue; }
      this.grid[this.y][this.x] = c; this._advance(); i++;
    }
  }
  linesWith(needle) {
    return this.grid.map((r) => r.join("")).filter((l) => l.includes(needle)).length;
  }
}

// ---- session harness (same pattern as context_budget.test.js) --------------
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-pipe-"));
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
      if (step && step.result) return step.result;
      return { text: "done", toolCalls: [], usage: { input_tokens: 10, output_tokens: 2 } };
    },
  };
}

function stubProvider(s, p) {
  Object.defineProperty(s, "provider", { value: p, configurable: true });
}

async function makeSession(t, cfgOver = {}) {
  const warns = [], errs = [];
  const ui = {
    onText() {}, onInfo() {}, onWarn(m) { warns.push(String(m)); }, onStatus() {},
    onToolStart() {}, onToolEnd() {}, onAssistantDone() {},
    onError(m) { errs.push(String(m)); },
    promptApproval: async () => true,
  };
  const s = new Session({
    cfg: { provider: "groq", model: "openai/gpt-oss-120b", ...cfgOver },
    cwd: tmpDir(t), bridgeServer: null, luauAnalyzePath: null, ui,
  });
  await s.init();
  s._sleep = async () => {}; // tests never really wait
  return { s, warns, errs };
}

const payloadError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "x", status: 413,
  bodyText: JSON.stringify({ error: { message: "Request Entity Too Large" } }),
});
const rateError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "x", status: 429, bodyText: "Rate limit reached", retryAfterSeconds: 7,
});
const tpmError = () => classifyHttpError({
  label: "Groq", providerId: "groq", model: "openai/gpt-oss-120b", status: 413,
  bodyText: JSON.stringify({ error: { message: "Request too large for model openai/gpt-oss-120b on tokens per minute (TPM): Limit 8000, Requested 10585. Please try again in 13s." } }),
});

// ------------------------------------------------------------- TUI lifecycle
test("tui: recovery retry does not re-render the failed attempt's partial segment", async () => {
  const term = new FakeTerm();
  const fakeSession = {
    tools: [],
    async send() {
      tui.onText("PARTIAL-DRAFT");
      tui.onError("Rate limit hit (tokens/minute)");
      tui.onText("FULL ANSWER");
      tui.onAssistantDone("FULL ANSWER");
      return { ok: true };
    },
  };
  const tui = new TUI(fakeSession, { out: term, live: true });
  await tui._runTurn("q");
  assert.equal(term.linesWith("PARTIAL-DRAFT"), 1, "partial shown once (committed at the error), not replayed above the retry");
  assert.equal(term.linesWith("FULL ANSWER"), 1);
});

test("tui: a later turn never re-displays the previous turn's greeting (stale-response regression)", async () => {
  const term = new FakeTerm();
  let step = 0;
  const fakeSession = {
    tools: [],
    async send() {
      step++;
      if (step === 1) {
        // Turn 1 mirrors the incident: partial stream, TPM error, retry
        // streams the greeting to completion.
        tui.onText("Hello! How can I assist");
        tui.onError("Rate limit hit (tokens/minute)");
        tui.onText("Hello! How can I assist you today?");
        tui.onAssistantDone("Hello! How can I assist you today?");
        return { ok: true };
      }
      // Turn 2 fails fast (the incident's repeated rate-limit failures).
      tui.onError("Rate limit hit (tokens/minute)");
      return { ok: false };
    },
  };
  const tui = new TUI(fakeSession, { out: term, live: true });
  await tui._runTurn("hello");
  assert.equal(term.linesWith("How can I assist you today?"), 1, "greeting shown once after turn 1");
  await tui._runTurn("show me a table of well known roblox devs from the web");
  assert.equal(term.linesWith("How can I assist you today?"), 1, "turn 2 must not replay turn 1's greeting");
  assert.ok(term.linesWith("Rate limit hit") >= 1, "turn 2's error is still shown");
});

// ------------------------------------------------------------ maxTokens cap
async function captureMaxTokens(cfg, history) {
  let seen = null;
  const provider = {
    async chatStream(_cfg, params) {
      seen = params.maxTokens;
      return { text: "ok", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
  };
  const io = { shouldAbort: () => false, onText() {}, onError() {}, approve: async () => true };
  const tools = [{ name: "t_tool", description: "d", inputSchema: { type: "object", properties: {} } }];
  const out = await runAgent({ maxIterations: 2, ...cfg }, provider, history, "s".repeat(4000), tools, io);
  assert.equal(out.ok, true);
  return seen;
}

test("agent: outbound maxTokens is fitted to the known budget headroom", async () => {
  const history = [{ role: "user", text: "x".repeat(12000) }];
  const seen = await captureMaxTokens({ maxTokens: 8000, _sessionBudgetTokens: 8000 }, history);
  assert.ok(seen < 8000, `cap applied (got ${seen})`);
  assert.ok(seen >= 256, `floor respected (got ${seen})`);
  assert.ok(seen <= 4500, `input estimate (~4000+ tok) + cap fits the 8000 budget (got ${seen})`);
});

test("agent: no known budget basis leaves maxTokens unchanged; unset maxTokens still gets capped when a basis is known", async () => {
  const history = [{ role: "user", text: "x".repeat(12000) }];
  assert.equal(await captureMaxTokens({ maxTokens: 8000 }, history), 8000);
  const seen = await captureMaxTokens({ _sessionBudgetTokens: 8000 }, history);
  assert.ok(seen >= 256 && seen < 8000, `synthesized cap fits budget (got ${seen})`);
});

// ------------------------------------------------------- recovery unload rung
test("recovery: first shrink unloads only tools loaded during this turn; earlier tools survive", async (t) => {
  const { s, warns } = await makeSession(t, { tokenBudget: 100000 });
  const deferredA = s.tools.find((x) => !s.requestTools().some((r) => r.name === x.name));
  assert.ok(deferredA, "a deferred tool exists");
  s._loadTool(deferredA.name); // loaded BEFORE the turn — session state

  const provider = fakeProvider([
    { result: { text: "", toolCalls: [{ id: "c1", name: "tool_search", input: { query: "blast radius impact dependencies" } }], usage: { input_tokens: 10, output_tokens: 2 } } },
    { throw: payloadError() },
    { result: { text: "recovered", toolCalls: [], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]);
  stubProvider(s, provider);
  const out = await s.send("show me the impact");
  assert.equal(out.ok, true, "recovery retry succeeds");
  assert.ok(s.loadedTools.has(deferredA.name), "tool loaded in an earlier turn is kept");
  assert.ok(!s.loadedTools.has("intel_impact"), "tool loaded during this turn was unloaded");
  assert.ok(warns.some((w) => w.includes("loaded during this turn")), "surgical unload announced truthfully");
});

test("recovery: TPM wait earns its retry even after the unload rung ran first (live-smoke regression)", async (t) => {
  // Live Groq shape: tool_search loads tools -> TPM 413 -> unload retry
  // still TPM -> only the wait can help. The wait must be followed by a
  // retry while attempts remain (buckets refill continuously; a single
  // retry-after can undershoot). Bounded retry-after honoured.
  const { s, warns } = await makeSession(t, { tokenBudget: 100000 });
  const provider = fakeProvider([
    { result: { text: "", toolCalls: [{ id: "c1", name: "tool_search", input: { query: "blast radius impact dependencies" } }], usage: { input_tokens: 10, output_tokens: 2 } } },
    { throw: tpmError() },
    { throw: tpmError() },
    { result: { text: "recovered after wait", toolCalls: [], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]);
  stubProvider(s, provider);
  const out = await s.send("show me the impact");
  assert.equal(out.ok, true, "post-wait retry succeeds");
  assert.equal(provider.calls(), 4, "initial x2 iterations + unload retry + post-wait retry");
  assert.ok(warns.some((w) => w.includes("loaded during this turn")), "unload rung ran first");
  assert.ok(warns.some((w) => /waiting ~\d+s/.test(w)), "backoff announced");
});

// ------------------------------------------------------------ tool discovery
test("tool_search: strong name-segment matches cap the load and prioritize the right tool (web query)", async (t) => {
  const { s } = await makeSession(t, { tokenBudget: 100000 });
  const out = s.searchTools({ query: "web search", limit: 5 });
  assert.ok(s.loadedTools.has("web_search"), "web_search loaded for a web query");
  assert.ok(s.loadedTools.size <= 3, `load capped at 3 (got ${s.loadedTools.size})`);
  assert.match(out, /parameters:/);
  assert.ok(!out.includes('"properties"'), "discovery result carries compact signatures, not full JSON schemas");
});

test("tool_search: roblox lookup query loads the roblox user lookup tool; user-style web query stays capped", async (t) => {
  const { s } = await makeSession(t, { tokenBudget: 100000 });
  s.searchTools({ query: "roblox user lookup", limit: 5 });
  assert.ok(s.loadedTools.has("roblox_user_lookup"), "roblox_user_lookup loaded");
  assert.ok(s.loadedTools.size <= 3);

  const { s: s2 } = await makeSession(t, { tokenBudget: 100000 });
  s2.searchTools({ query: "well known roblox devs from the web", limit: 5 });
  assert.ok(s2.loadedTools.size <= 3, `incident query loads at most 3 tools (got ${[...s2.loadedTools].join(", ")})`);
});

// ------------------------------------------------------- turn integrity pair
test("session: consecutive turns keep their own responses — no substitution, no duplicates", async (t) => {
  const { s } = await makeSession(t, { tokenBudget: 100000 });
  stubProvider(s, fakeProvider([
    { result: { text: "Hello! How can I assist you today?", toolCalls: [], usage: { input_tokens: 10, output_tokens: 5 } } },
    { result: { text: "TABLE: devs\n| Dev | Game |", toolCalls: [], usage: { input_tokens: 10, output_tokens: 9 } } },
  ]));
  const o1 = await s.send("hello");
  const o2 = await s.send("show me a table of well known roblox devs from the web");
  assert.equal(o1.text, "Hello! How can I assist you today?");
  assert.equal(o2.text, "TABLE: devs\n| Dev | Game |");
  const assistants = s.history.filter((h) => h.role === "assistant").map((h) => h.text);
  assert.deepEqual(assistants, ["Hello! How can I assist you today?", "TABLE: devs\n| Dev | Game |"]);
  const users = s.history.filter((h) => h.role === "user").map((h) => h.text);
  assert.deepEqual(users, ["hello", "show me a table of well known roblox devs from the web"]);
});

test("session: identical provider errors print once per turn across recovery attempts", async (t) => {
  const { s, errs } = await makeSession(t, { tokenBudget: 100000 });
  const provider = fakeProvider([{ throw: rateError() }]);
  stubProvider(s, provider);
  const out = await s.send("hello");
  assert.equal(out.ok, false, "bounded failure");
  assert.ok(provider.calls() >= 2, "did retry");
  assert.equal(errs.length, 1, "same core error not re-printed per attempt");
});

// ------------------------------------------------------------------- wording
test("openai core: Groq TPM 429 is labelled tokens/minute (input + output combined), subkind tpm", async (t) => {
  t.after(() => resetRateHints());
  const Groq = getAdapter("groq");
  const cfg = { groqKey: "k-test", groqBaseUrl: "https://example.test/openai" };
  const fetchImpl = async () => ({
    ok: false,
    status: 429,
    headers: { get: (n) => ({ "retry-after": "3", "x-ratelimit-limit-tokens": "8000" }[String(n).toLowerCase()] ?? null) },
    text: async () => JSON.stringify({ error: { message: "Rate limit reached for model m-test on tokens per minute (TPM)" } }),
    json: async () => ({ error: { message: "Rate limit reached" } }),
  });
  await assert.rejects(
    Groq.chatStream(cfg, { model: "m-test", messages: [{ role: "user", text: "hi" }], fetchImpl }, {}),
    (e) => {
      assert.equal(e.kind, ERROR_KINDS.RATE_LIMIT);
      assert.ok(e.message.includes("tokens/minute (input + output combined)"), `TPM wording accurate: ${e.message}`);
      assert.ok(!e.message.includes("output tokens/minute"), "TPM is not an output-only cap");
      assert.equal(e.detail.subkind, "tpm");
      assert.equal(e.detail.limitTokens, 8000);
      return true;
    }
  );
});
