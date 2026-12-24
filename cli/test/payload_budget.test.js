// Payload-budget guardrails (0.28.2): the fixed first-turn overhead —
// system prompt + tool definitions — must fit low-limit free tiers
// (Groq free: 8,000 tokens/minute). A first `hi` once requested 9,143
// tokens (HTTP 413) because the prompt/tools alone exceeded the cap.
// These ceilings fail loudly if the payload regrows past the budget;
// chars/4 approximates provider tokenization well for this payload
// shape (the 9,143 incident measured 9,171 by chars/4).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

const { buildTools } = await import("../src/tools/index.js");
const { Session } = await import("../src/session.js");

function toolPayloadChars(tools) {
  return tools.reduce(
    (a, t) => a + JSON.stringify({ name: t.name, description: t.description || "", parameters: t.inputSchema || {} }).length,
    0
  );
}

const fakeBridge = { submit: async () => ({ ok: true, result: "x" }) };
const fakeCfg = { provider: "groq", model: "openai/gpt-oss-120b" };

test("payload budget: no-bridge tools fit the free-tier first-turn budget", async () => {
  const { tools } = await buildTools({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: undefined });
  const chars = toolPayloadChars(tools);
  assert.ok(chars <= 24000, `no-bridge tool payload ${chars} chars (~${Math.round(chars / 4)} tok) exceeds 24,000-char budget`);
});

test("payload budget: with-bridge tools stay within ceiling", async () => {
  const { tools } = await buildTools({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: fakeBridge });
  const chars = toolPayloadChars(tools);
  assert.ok(chars <= 33500, `with-bridge tool payload ${chars} chars (~${Math.round(chars / 4)} tok) exceeds 33,500-char ceiling`);
});

test("payload budget: system prompt fits and carries no redundant tool list", () => {
  const s = new Session({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: null, luauAnalyzePath: null, ui: {} });
  const prompt = s.systemPrompt();
  assert.ok(prompt.length <= 7200, `system prompt ${prompt.length} chars exceeds 7,200-char budget`);
  assert.ok(!prompt.includes("\n- Tools:"), "system prompt must not duplicate the tool-name list (tools payload already carries it)");
});

test("payload budget: first-turn overhead (system + no-bridge tools) stays under the 8,000 TPM free cap", async () => {
  const { tools } = await buildTools({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: undefined });
  const s = new Session({ cfg: fakeCfg, cwd: os.tmpdir(), bridgeServer: null, luauAnalyzePath: null, ui: {} });
  const totalChars = toolPayloadChars(tools) + s.systemPrompt().length;
  assert.ok(totalChars <= 31000, `first-turn overhead ${totalChars} chars (~${Math.round(totalChars / 4)} tok) exceeds 31,000-char budget`);
});
