// Payload-budget guardrails (0.28.2) + deferred tool loading (0.29.0).
//
// The fixed first-turn overhead — system prompt + tool definitions sent
// with every request — must fit low-limit free tiers (Groq free: 8,000
// tokens/minute). Sending all ~75 tool schemas once requested 9,143
// tokens on a first "hi" (HTTP 413). Since 0.29.0 only a core tool set
// ships by default; the rest load on demand via tool_search. These
// ceilings fail loudly if the payload regrows. chars/4 approximates
// provider tokenization well for this payload shape (the original
// 9,143-token incident measured 9,171 by chars/4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { buildTools } = await import("../src/tools/index.js");
const { Session } = await import("../src/session.js");
const { runAgent } = await import("../src/agent.js");
const { ProviderError, ERROR_KINDS } = await import("../src/providers/errors.js");

function toolPayloadChars(tools) {
  return tools.reduce(
    (a, t) => a + JSON.stringify({ name: t.name, description: t.description || "", parameters: t.inputSchema || {} }).length,
    0
  );
}
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-budget-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
}
const fakeBridge = { submit: async () => ({ ok: true, result: "x" }) };
const fakeCfg = { provider: "groq", model: "openai/gpt-oss-120b" };
const uiStub = { onText() {}, onInfo() {}, onWarn() {}, onStatus() {}, onToolStart() {}, onToolEnd() {}, onAssistantDone() {}, promptApproval: async () => true };

test("payload budget: full tool registry stays within ceilings (description-bloat guard)", async () => {
  const noBridge = await buildTools({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: undefined });
  assert.ok(toolPayloadChars(noBridge.tools) <= 24000, `no-bridge registry ${toolPayloadChars(noBridge.tools)} chars exceeds 24,000`);
  const withBridge = await buildTools({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: fakeBridge });
  assert.ok(toolPayloadChars(withBridge.tools) <= 33500, `with-bridge registry ${toolPayloadChars(withBridge.tools)} chars exceeds 33,500`);
});

test("payload budget: lazy first turn (core tools + system prompt) fits the 8,000 TPM cap with Studio connected", async (t) => {
  const s = new Session({ cfg: fakeCfg, cwd: tmpDir(t), bridgeServer: fakeBridge, luauAnalyzePath: null, ui: uiStub });
  await s.init();
  const req = s.requestTools();
  assert.ok(req.length < s.tools.length, "lazy mode must send fewer than all tools");
  assert.ok(req.some((x) => x.name === "tool_search"), "tool_search must always be advertised");
  const total = toolPayloadChars(req) + s.systemPrompt().length;
  assert.ok(total <= 17000, `lazy first-turn overhead ${total} chars (~${Math.round(total / 4)} tok) exceeds 17,000-char budget`);
});

test("payload budget: system prompt fits, has deferred section, no redundant tool list", async (t) => {
  const s = new Session({ cfg: fakeCfg, cwd: tmpDir(t), bridgeServer: null, luauAnalyzePath: null, ui: uiStub });
  await s.init();
  const prompt = s.systemPrompt();
  assert.ok(prompt.length <= 7800, `system prompt ${prompt.length} chars exceeds 7,800-char budget`);
  assert.ok(prompt.includes("tool_search"), "system prompt must tell the model about tool_search deferral");
  assert.ok(!prompt.includes("\n- Tools:"), "system prompt must not duplicate the tool-name list");
});

test("lazy tools: tool_search loads matches and requestTools grows; full mode sends everything", async (t) => {
  const s = new Session({ cfg: fakeCfg, cwd: tmpDir(t), bridgeServer: fakeBridge, luauAnalyzePath: null, ui: uiStub });
  await s.init();
  assert.ok(!s.requestTools().some((x) => x.name === "intel_impact"), "intel_impact starts deferred");
  const out = s.searchTools({ query: "blast radius impact dependencies" });
  assert.match(out, /intel_impact/);
  assert.match(out, /parameters:/);
  assert.ok(s.loadedTools.has("intel_impact"));
  assert.ok(s.requestTools().some((x) => x.name === "intel_impact"), "loaded tool is advertised next request");
  assert.match(s.searchTools({ query: "zzzznomatchqqq" }), /No deferred tools match/);

  const prev = process.env.SHIPDOCK_LAZY_TOOLS;
  process.env.SHIPDOCK_LAZY_TOOLS = "0";
  t.after(() => { if (prev === undefined) delete process.env.SHIPDOCK_LAZY_TOOLS; else process.env.SHIPDOCK_LAZY_TOOLS = prev; });
  const full = new Session({ cfg: fakeCfg, cwd: tmpDir(t), bridgeServer: fakeBridge, luauAnalyzePath: null, ui: uiStub });
  await full.init();
  assert.equal(full.lazyTools, false);
  assert.equal(full.requestTools().length, full.tools.length, "full mode advertises the whole registry");
});

test("agent: too_large provider errors surface errorKind for session retry", async () => {
  const provider = {
    chatStream: async () => {
      throw new ProviderError("Groq too large (HTTP 413)", { kind: ERROR_KINDS.TOO_LARGE, status: 413, providerId: "groq", model: "openai/gpt-oss-120b" });
    },
  };
  const out = await runAgent({ maxIterations: 2 }, provider, [{ role: "user", text: "hi" }], "sys", [], {});
  assert.equal(out.ok, false);
  assert.equal(out.errorKind, "too_large");
});

test("lazy tools: HTTP 413 with loaded tools unloads them and retries with the core set", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const sse = (chunks) =>
    new Response(
      chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  let calls = 0;
  const seenToolCounts = [];
  globalThis.fetch = async (_url, init) => {
    calls++;
    try { seenToolCounts.push(JSON.parse(init.body).tools?.length || 0); } catch { seenToolCounts.push(-1); }
    if (calls === 1) {
      return new Response(
        JSON.stringify({ error: { message: "Request too large on tokens per minute (TPM): Limit 8000, Requested 14000" } }),
        { status: 413, headers: { "content-type": "application/json" } }
      );
    }
    return sse([
      { choices: [{ delta: { content: "recovered with core tools" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ]);
  };
  const cfg = {
    provider: "openai", openaiKey: "fake-key", openaiBaseUrl: "https://api.openai.com",
    studioMode: "bridge", maxIterations: 4, fallbacks: [],
  };
  const session = new Session({ cfg, cwd: tmpDir(t), bridgeServer: undefined, ui: uiStub });
  await session.init();
  session.searchTools({ query: "impact analysis" });
  assert.ok(session.loadedTools.size > 0, "precondition: a deferred tool is loaded");
  const out = await session.send("hello");
  assert.equal(out.ok, true, "retry with core set succeeds");
  assert.equal(session.loadedTools.size, 0, "loaded deferred tools were unloaded for the retry");
  assert.ok(seenToolCounts[0] > 0 && seenToolCounts[0] < session.tools.length, `first request advertised a lazy subset (${seenToolCounts[0]} of ${session.tools.length})`);
});
