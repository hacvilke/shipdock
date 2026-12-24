// Provider layer tests: Gemini streaming (mock SSE), OpenRouter + Groq
// (OpenAI-compatible mock), and free-tier auto-routing in config.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

// isolate any config-file writes before config.js is imported (it reads
// ROFORGE_CONFIG_DIR at module load)
const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-prov-test-"));
process.env.ROFORGE_CONFIG_DIR = tmpCfg;

const { resolveConfig, effectiveProvider, modelFor, parseModelRef, PROVIDERS } = await import("../src/config.js");
const { chatStream: geminiChat } = await import("../src/providers/gemini.js");
const { chatStream: openrouterChat } = await import("../src/providers/openrouter.js");
const { chatStream: groqChat } = await import("../src/providers/groq.js");
const { startMockGemini, startMockOpenAI } = await import("./mock-server.js");

function setEnv(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === null) delete process.env[k];
    else process.env[k] = v;
  }
}
const KEY_ENVS = ["GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
function clearKeys() {
  setEnv(Object.fromEntries(KEY_ENVS.map((k) => [k, null])));
  delete process.env.ROFORGE_PROVIDER;
  delete process.env.ROFORGE_MODEL;
  delete process.env.ROFORGE_FREE_FIRST;
}

// ---------------- Gemini ----------------

test("gemini: streams text + functionCall, usage, stop reason", async () => {
  const server = await startMockGemini();
  const cfg = { geminiKey: "gk", geminiBaseUrl: `http://127.0.0.1:${server.address().port}` };
  const r1 = await geminiChat(
    cfg,
    {
      model: "gemini-2.5-flash",
      maxTokens: 1000,
      system: "you are a test",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }],
    },
    {}
  );
  assert.equal(r1.text, "Let me check.");
  assert.equal(r1.toolCalls.length, 1);
  assert.equal(r1.toolCalls[0].name, "echo");
  assert.deepEqual(r1.toolCalls[0].input, { text: "ping" });
  assert.match(r1.toolCalls[0].id, /^call_gem_/);
  assert.equal(r1.stopReason, "end_turn");
  assert.deepEqual(r1.usage, { input_tokens: 10, output_tokens: 4 });

  const req = server.lastRequest;
  assert.equal(req.headers["x-goog-api-key"], "gk");
  assert.equal(req.body.systemInstruction.parts[0].text, "you are a test");
  assert.equal(req.body.tools[0].functionDeclarations[0].name, "echo");
  assert.equal(req.body.generationConfig.maxOutputTokens, 1000);
  assert.equal(req.body.contents[0].role, "user");
  server.close();
});

test("gemini: second turn carries functionResponses, consecutive results merge", async () => {
  const server = await startMockGemini();
  const cfg = { geminiKey: "gk", geminiBaseUrl: `http://127.0.0.1:${server.address().port}` };
  const history = [
    { role: "user", text: "hi" },
    {
      role: "assistant",
      text: "calling two tools",
      calls: [
        { id: "1", name: "echo", args: {} },
        { id: "2", name: "echo", args: {} },
      ],
    },
    { role: "tool", id: "1", name: "echo", result: "a" },
    { role: "tool", id: "2", name: "echo", result: "b" },
  ];
  const r = await geminiChat(cfg, { model: "gemini-2.5-flash", messages: history }, {});
  assert.equal(r.text, "Done — the function round-trip worked.");
  assert.equal(r.toolCalls.length, 0);
  assert.equal(r.stopReason, "end_turn");

  const contents = server.lastRequest.body.contents;
  assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user"]);
  assert.equal(contents[1].parts.filter((p) => p.functionCall).length, 2);
  assert.equal(contents[2].parts.filter((p) => p.functionResponse).length, 2);
  assert.equal(contents[2].parts[0].functionResponse.name, "echo");
  assert.equal(contents[2].parts[0].functionResponse.response.result, "a");
  server.close();
});

test("gemini: tool image becomes an inlineData part in the same turn", async () => {
  const server = await startMockGemini();
  const cfg = { geminiKey: "gk", geminiBaseUrl: `http://127.0.0.1:${server.address().port}` };
  const history = [
    { role: "user", text: "screenshot" },
    { role: "assistant", text: "capturing", calls: [{ id: "1", name: "forge_viewport", args: {} }] },
    { role: "tool", id: "1", name: "forge_viewport", result: "viewport ok", image: { base64: "aGVsbG8=", mediaType: "image/png" } },
  ];
  await geminiChat(cfg, { model: "gemini-2.5-flash", messages: history }, {});
  const last = server.lastRequest.body.contents.at(-1);
  const img = last.parts.find((p) => p.inlineData);
  assert.ok(img, "inlineData part present");
  assert.equal(img.inlineData.data, "aGVsbG8=");
  assert.equal(img.inlineData.mimeType, "image/png");
  server.close();
});

test("gemini: missing key → friendly ProviderError", async () => {
  await assert.rejects(
    () => geminiChat({ geminiKey: "" }, { model: "x", messages: [] }, {}),
    /GEMINI_API_KEY/
  );
});

test("gemini: additionalProperties is stripped from tool schemas (API rejects it)", async () => {
  const server = await startMockGemini();
  const cfg = { geminiKey: "gk", geminiBaseUrl: `http://127.0.0.1:${server.address().port}` };
  const strictSchema = {
    type: "object",
    properties: {
      name: { type: "string" },
      nested: { type: "object", properties: { x: { type: "integer" } }, additionalProperties: false },
    },
    required: ["name"],
    additionalProperties: false,
  };
  await geminiChat(
    cfg,
    {
      model: "gemini-2.5-flash",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "strict", description: "strict", inputSchema: strictSchema }],
    },
    {}
  );
  const sent = server.lastRequest.body.tools[0].functionDeclarations[0].parameters;
  const flat = JSON.stringify(sent);
  assert.ok(!flat.includes("additionalProperties"), `schema still carries additionalProperties: ${flat}`);
  // ...and everything else survived the strip
  assert.equal(sent.properties.nested.properties.x.type, "integer");
  assert.deepEqual(sent.required, ["name"]);
  server.close();
});

// ---------------- OpenRouter / Groq (OpenAI-compatible) ----------------

test("openrouter: routes through its own key + base URL", async () => {
  const server = await startMockOpenAI();
  const cfg = {
    provider: "openrouter",
    openrouterKey: "or-key",
    openrouterBaseUrl: `http://127.0.0.1:${server.address().port}`,
  };
  const model = PROVIDERS.openrouter.freeModel;
  const r = await openrouterChat(cfg, { model, messages: [{ role: "user", text: "hi" }] }, {});
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, "echo");
  const req = server.lastRequest;
  assert.equal(req.headers.authorization, "Bearer or-key");
  assert.equal(req.body.model, model);
  assert.equal(req.url, "/v1/chat/completions");
  server.close();
});

test("groq: routes through its own key + base URL", async () => {
  const server = await startMockOpenAI();
  const cfg = {
    provider: "groq",
    groqKey: "groq-key",
    groqBaseUrl: `http://127.0.0.1:${server.address().port}`,
  };
  const r = await groqChat(cfg, { model: "llama-3.3-70b-versatile", messages: [{ role: "user", text: "hi" }] }, {});
  assert.equal(r.toolCalls.length, 1);
  const req = server.lastRequest;
  assert.equal(req.headers.authorization, "Bearer groq-key");
  assert.equal(req.body.model, "llama-3.3-70b-versatile");
  server.close();
});

test("groq/openai-compat: prompt_tokens/completion_tokens normalize to input/output tokens", async () => {
  const server = await startMockOpenAI();
  const cfg = { groqKey: "k", groqBaseUrl: `http://127.0.0.1:${server.address().port}` };
  const r = await groqChat(cfg, {
    model: "llama-3.3-70b-versatile",
    messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: null, calls: [{ id: "1", name: "echo", args: {} }] },
      { role: "tool", id: "1", name: "echo", result: "pong" },
    ],
  }, {});
  assert.equal(r.text, "Done!");
  assert.equal(r.usage.input_tokens, 20, "prompt_tokens mapped (usage footer must not read 0)");
  assert.equal(r.usage.output_tokens, 4, "completion_tokens mapped");
  server.close();
});

test("groq: max_tokens is sent so one response can't exceed output-TPM", async () => {
  const server = await startMockOpenAI();
  const cfg = {
    provider: "groq",
    groqKey: "groq-key",
    groqBaseUrl: `http://127.0.0.1:${server.address().port}`,
  };
  await groqChat(
    cfg,
    { model: "llama-3.3-70b-versatile", maxTokens: 8000, messages: [{ role: "user", text: "hi" }] },
    {}
  );
  assert.equal(server.lastRequest.body.max_tokens, 8000);
  server.close();
});

test("429 → friendly rate-limit error (not a raw API blob)", async () => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "45",
    });
    res.end(JSON.stringify({ error: { message: "Rate limit exceeded for tokens per minute (tpm) - limit is 9000, you used 10000" } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const cfg = {
    provider: "groq",
    groqKey: "groq-key",
    groqBaseUrl: `http://127.0.0.1:${server.address().port}`,
  };
  await assert.rejects(
    () => groqChat(cfg, { model: "llama-3.3-70b-versatile", messages: [{ role: "user", text: "hi" }] }, {}),
    (e) => {
      assert.match(e.message, /Rate limit hit \(tokens\/minute \(input \+ output combined\)\)/);
      assert.equal(e.detail.subkind, "tpm");
      assert.match(e.message, /Wait ~45s/);
      assert.match(e.message, /\/model/);
      return true;
    }
  );
  server.close();
});

// ---------------- auto-routing (config) ----------------

test("parseModelRef: first colon is the provider prefix", () => {
  assert.deepEqual(parseModelRef("gemini:gemini-2.5-flash"), { provider: "gemini", model: "gemini-2.5-flash" });
  assert.deepEqual(parseModelRef("openrouter:a/b:free"), { provider: "openrouter", model: "a/b:free" });
  assert.equal(parseModelRef("gemini-2.5-flash"), null);
  assert.equal(parseModelRef(""), null);
});

test("auto: a single gemini key → gemini + free model", () => {
  clearKeys();
  setEnv({ GEMINI_API_KEY: "g" });
  const cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "gemini");
  assert.equal(modelFor(cfg), "gemini-2.5-flash");
});

test("auto: free-tier priority gemini > groq > openrouter", () => {
  clearKeys();
  setEnv({ GROQ_API_KEY: "g", ANTHROPIC_API_KEY: "a" });
  assert.equal(effectiveProvider(resolveConfig()), "groq");
  setEnv({ GROQ_API_KEY: null, OPENROUTER_API_KEY: "o", ANTHROPIC_API_KEY: "a" });
  assert.equal(effectiveProvider(resolveConfig()), "openrouter");
  assert.equal(modelFor(resolveConfig()), PROVIDERS.openrouter.freeModel);
});

test("auto: paid-only keys still work", () => {
  clearKeys();
  setEnv({ OPENAI_API_KEY: "o" });
  let cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "openai");
  assert.equal(modelFor(cfg), "gpt-4.1");
  setEnv({ OPENAI_API_KEY: null, ANTHROPIC_API_KEY: "a" });
  cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "anthropic");
  assert.equal(modelFor(cfg), "claude-sonnet-4-5");
});

test("freeFirst=false: paid providers beat free tiers", () => {
  clearKeys();
  setEnv({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" });
  assert.equal(effectiveProvider(resolveConfig()), "gemini");
  process.env.ROFORGE_FREE_FIRST = "0";
  assert.equal(effectiveProvider(resolveConfig()), "anthropic");
});

test("explicit provider beats auto (even when other free keys exist)", () => {
  clearKeys();
  setEnv({ GEMINI_API_KEY: "g", GROQ_API_KEY: "x" });
  process.env.ROFORGE_PROVIDER = "groq";
  const cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "groq");
  assert.equal(modelFor(cfg), "llama-3.3-70b-versatile");
});

test("provider:model pin routes to that provider; falls back without a key", () => {
  clearKeys();
  setEnv({ OPENROUTER_API_KEY: "o" });
  process.env.ROFORGE_MODEL = "openrouter:deepseek/deepseek-chat-v3-0324:free";
  let cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "openrouter");
  assert.equal(modelFor(cfg), "deepseek/deepseek-chat-v3-0324:free");

  setEnv({ OPENROUTER_API_KEY: null, GEMINI_API_KEY: "g" });
  cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), "gemini");
  delete process.env.ROFORGE_MODEL;
});

test("no keys anywhere → effectiveProvider is null", () => {
  clearKeys();
  const cfg = resolveConfig();
  assert.equal(effectiveProvider(cfg), null);
  // registry sanity: every provider has a correct env name; cloud
  // providers carry a default model, explicit-only providers (local /
  // compatible) instead declare a base-URL field and NO default model
  // (their model ids are discovered, never hardcoded).
  for (const [name, meta] of Object.entries(PROVIDERS)) {
    assert.match(meta.env, /^[A-Z0-9_]+_API_KEY$/, `${name} env name`);
    if (meta.explicitOnly) {
      assert.ok(meta.baseField, `${name} declares a base URL field`);
      assert.equal(meta.defaultModel, null, `${name} has no hardcoded default model`);
    } else {
      assert.ok(meta.defaultModel, `${name} has a default model`);
    }
  }
});

// ---------------- Phase 4B: universal provider architecture ----------------

const {
  resolveRoute,
  routeCandidates,
  createRoutedProvider,
  getAdapter,
  adapterIds,
  describeProvider,
  listModelsFor,
  capabilitySummary,
} = await import("../src/providers/index.js");
const { classifyHttpError: classify, isFallbackEligible } = await import("../src/providers/errors.js");
const { ProviderError: PErr, ERROR_KINDS: KINDS } = await import("../src/providers/errors.js");

function fakeJsonFetch(payload, { status = 200, capture = null } = {}) {
  return async (url, opts = {}) => {
    if (capture) capture.push({ url, opts });
    return {
      ok: status < 400,
      status,
      headers: { get: () => null },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    };
  };
}

test("errors: HTTP statuses classify into stable kinds", () => {
  const cases = [
    [401, "auth", false],
    [403, "auth", false],
    [404, "model_unavailable", false],
    [429, "rate_limit", true],
    [400, "bad_request", false],
    [500, "server", true],
    [502, "server", true],
  ];
  for (const [status, kind, retryable] of cases) {
    const e = classify({ label: "X", providerId: "x", model: "m", status, bodyText: "detail" });
    assert.equal(e.kind, kind, `HTTP ${status}`);
    assert.equal(e.retryable, retryable, `HTTP ${status} retryable`);
    assert.equal(e.status, status);
  }
  assert.match(classify({ label: "X", providerId: "x", model: "m", status: 429, bodyText: "", retryAfterSeconds: 12 }).message, /Wait ~12s/);
});

test("errors: fallback eligibility matrix", () => {
  for (const kind of ["config", "auth", "rate_limit", "model_unavailable", "network", "timeout", "server"]) {
    assert.equal(isFallbackEligible(new PErr("x", { kind })), true, kind);
  }
  for (const kind of ["bad_request", "aborted", "unknown"]) {
    assert.equal(isFallbackEligible(new PErr("x", { kind })), false, kind);
  }
  assert.equal(isFallbackEligible(new Error("plain")), false, "non-ProviderError");
});

test("registry: every provider id has an adapter with capabilities", () => {
  for (const id of ["anthropic", "openai", "gemini", "groq", "openrouter", "local", "compatible"]) {
    const adapter = getAdapter(id);
    assert.ok(adapter, `${id} adapter exists`);
    assert.equal(typeof adapter.chatStream, "function", `${id} chatStream`);
    assert.equal(typeof adapter.listModels, "function", `${id} listModels`);
    assert.equal(adapter.CAPABILITIES.streaming, true, `${id} streaming`);
    assert.equal(adapter.CAPABILITIES.toolCalling, true, `${id} toolCalling`);
    assert.match(capabilitySummary(adapter.CAPABILITIES), /streaming/, `${id} summary`);
  }
  assert.equal(getAdapter("nope"), null);
  assert.deepEqual([...adapterIds()].sort(), ["anthropic", "compatible", "gemini", "groq", "local", "openai", "openrouter"]);
});

test("discovery: openai-compatible /v1/models parsing + auth header only with a key", async () => {
  const payload = { data: [{ id: "llama-3.3-70b-versatile" }, { id: "gemma-x" }, { nope: true }, null] };
  const captured = [];
  const models = await listModelsFor({ groqKey: "gk-secret" }, "groq", { fetchImpl: fakeJsonFetch(payload, { capture: captured }) });
  assert.deepEqual(models.map((m) => m.id), ["llama-3.3-70b-versatile", "gemma-x"]);
  // context_length is passed through when reported, absent otherwise
  const withCtx = await listModelsFor({ groqKey: "k" }, "groq", {
    fetchImpl: fakeJsonFetch({ data: [{ id: "big-ctx", context_length: 131072 }] }),
  });
  assert.equal(withCtx[0].contextLength, 131072);
  assert.equal(models[0].contextLength, undefined);
  assert.equal(captured[0].url, "https://api.groq.com/openai/v1/models");
  assert.equal(captured[0].opts.headers.Authorization, "Bearer gk-secret");

  const capturedLocal = [];
  const localModels = await listModelsFor({ localKey: "", localBaseUrl: "http://localhost:11434/v1" }, "local", {
    fetchImpl: fakeJsonFetch({ data: [{ id: "llama3.1" }] }, { capture: capturedLocal }),
  });
  assert.deepEqual(localModels.map((m) => m.id), ["llama3.1"]);
  assert.equal(capturedLocal[0].url, "http://localhost:11434/v1/v1/models");
  assert.equal(capturedLocal[0].opts.headers.Authorization, undefined, "no Authorization header when keyless");
});

test("discovery: anthropic parses display_name; missing key is a config error", async () => {
  const models = await listModelsFor({ anthropicKey: "k" }, "anthropic", {
    fetchImpl: fakeJsonFetch({ data: [{ id: "claude-x", display_name: "Claude X" }] }),
  });
  assert.deepEqual(models, [{ id: "claude-x", label: "Claude X" }]);
  await assert.rejects(() => listModelsFor({ anthropicKey: "" }, "anthropic", { fetchImpl: fakeJsonFetch({}) }), (e) => {
    assert.equal(e.kind, "config");
    assert.match(e.message, /ANTHROPIC_API_KEY/);
    return true;
  });
});

test("discovery: gemini strips models/ prefix and drops embedding-only models", async () => {
  const models = await listModelsFor({ geminiKey: "k" }, "gemini", {
    fetchImpl: fakeJsonFetch({
      models: [
        { name: "models/gemini-x", displayName: "Gemini X", supportedGenerationMethods: ["generateContent"] },
        { name: "models/embed-1", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-y" },
      ],
    }),
  });
  assert.deepEqual(models, [
    { id: "gemini-x", label: "Gemini X" },
    { id: "gemini-y", label: "gemini-y" },
  ]);
});

test("routing: explicit ref beats task model beats auto", () => {
  const cfg = { model: "groq:llama-x", geminiKey: "g", groqKey: "k", taskModels: { debug: "gemini:gemini-y" } };
  const route = resolveRoute(cfg, { taskKind: "debug" });
  assert.equal(route.providerId, "groq");
  assert.equal(route.model, "llama-x");
  assert.match(route.reason, /explicit/);

  const cfg2 = { geminiKey: "g", groqKey: "k", taskModels: { search: "groq:llama-x" } };
  const route2 = resolveRoute(cfg2, { taskKind: "search" });
  assert.equal(route2.providerId, "groq");
  assert.match(route2.reason, /task model \(search\)/);

  const cfg3 = { geminiKey: "g", anthropicKey: "a" };
  const route3 = resolveRoute(cfg3);
  assert.equal(route3.providerId, "gemini", "auto free-first still applies without overrides");
});

test("routing: bare task model applies to the effective provider", () => {
  const cfg = { geminiKey: "g", anthropicKey: "a", taskModels: { edit: "some-model" } };
  const route = resolveRoute(cfg, { taskKind: "edit" });
  assert.deepEqual({ providerId: route.providerId, model: route.model }, { providerId: "gemini", model: "some-model" });
});

test("routing: fallbacks append after the primary, de-duplicated", () => {
  const cfg = { geminiKey: "g", anthropicKey: "a", fallbacks: ["anthropic:claude-x", "gemini:gemini-2.5-flash", "anthropic:claude-x"] };
  const candidates = routeCandidates(cfg);
  assert.equal(candidates[0].providerId, "gemini");
  assert.equal(candidates.length, 2, "duplicate fallback collapsed");
  assert.deepEqual(
    { providerId: candidates[1].providerId, model: candidates[1].model },
    { providerId: "anthropic", model: "claude-x" }
  );
  assert.match(candidates[1].reason, /fallback #1/);
});

test("routing: local is explicit-only and keyless; compatible needs a base URL", () => {
  // auto never picks local even though it is keyless-configured
  assert.equal(resolveRoute({ geminiKey: "g", localBaseUrl: "http://localhost:11434/v1" }).providerId, "gemini");
  assert.equal(resolveRoute({}), null, "nothing configured (auto) -> no route");
  // explicit local + bare model
  assert.deepEqual(resolveRoute({ provider: "local", model: "llama3" }), {
    providerId: "local",
    model: "llama3",
    reason: "configured provider",
  });
  // explicit local ref
  assert.equal(resolveRoute({ model: "local:qwen2.5" }).providerId, "local");
  // compatible without base URL is not usable
  assert.equal(resolveRoute({ provider: "compatible", model: "x" }), null);
  const compat = resolveRoute({ provider: "compatible", model: "x", compatibleBaseUrl: "https://gw.example/v1" });
  assert.equal(compat.providerId, "compatible");
});

test("routing: SHIPDOCK_LOCAL_BASE_URL env is honored", () => {
  clearKeys();
  setEnv({ SHIPDOCK_LOCAL_BASE_URL: "http://localhost:1234/v1" });
  try {
    const cfg = resolveConfig();
    assert.equal(cfg.localBaseUrl, "http://localhost:1234/v1");
  } finally {
    setEnv({ SHIPDOCK_LOCAL_BASE_URL: null });
  }
});

test("fallback execution: eligible error switches route with an announcement", async () => {
  const failing = {
    async chatStream() {
      throw new PErr("gone", { kind: KINDS.MODEL_UNAVAILABLE, providerId: "gemini" });
    },
  };
  const working = {
    async chatStream(cfg, params) {
      return { text: `ok:${params.model}`, toolCalls: [], stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } };
    },
  };
  const switches = [];
  const provider = createRoutedProvider(
    { geminiKey: "g", anthropicKey: "a", fallbacks: ["anthropic:claude-x"] },
    { adapters: { gemini: failing, anthropic: working }, onSwitch: (info) => switches.push(info) }
  );
  const result = await provider.chatStream({}, { model: "ignored-primary", messages: [] }, {});
  assert.equal(result.text, "ok:claude-x", "fallback model used, caller model overridden per route");
  assert.equal(switches.length, 1);
  assert.equal(switches[0].from.providerId, "gemini");
  assert.equal(switches[0].to.providerId, "anthropic");
  assert.equal(switches[0].kind, "model_unavailable");
});

test("fallback execution: abort and bad-request never switch routes", async () => {
  let workingCalls = 0;
  const working = {
    async chatStream() {
      workingCalls++;
      return { text: "ok", toolCalls: [], usage: { input_tokens: 0, output_tokens: 0 } };
    },
  };
  for (const kind of ["aborted", "bad_request"]) {
    workingCalls = 0;
    const failing = {
      async chatStream() {
        throw new PErr("nope", { kind });
      },
    };
    const provider = createRoutedProvider(
      { geminiKey: "g", anthropicKey: "a", fallbacks: ["anthropic:claude-x"] },
      { adapters: { gemini: failing, anthropic: working } }
    );
    await assert.rejects(() => provider.chatStream({}, { messages: [] }, {}), (e) => e.kind === kind);
    assert.equal(workingCalls, 0, `${kind} must not fall back`);
  }
});

test("local: keyless chat sends no Authorization header (Mock OpenAI server)", async () => {
  const server = await startMockOpenAI();
  try {
    const cfg = { localKey: "", localBaseUrl: `http://127.0.0.1:${server.address().port}` };
    const local = getAdapter("local");
    const r = await local.chatStream(cfg, { model: "llama3.1", messages: [{ role: "user", text: "hi" }] }, {});
    assert.equal(r.toolCalls.length, 1);
    assert.equal(server.lastRequest.headers.authorization, undefined);
  } finally {
    server.close();
  }
});

test("compatible: missing base URL is a config error with guidance", async () => {
  const compatible = getAdapter("compatible");
  await assert.rejects(() => compatible.chatStream({ compatibleBaseUrl: "" }, { model: "x", messages: [] }, {}), (e) => {
    assert.equal(e.kind, "config");
    assert.match(e.message, /SHIPDOCK_COMPAT_BASE_URL/);
    return true;
  });
});

test("secrecy: describeProvider output never contains key material", () => {
  const cfg = { geminiKey: "SECRET-GEMINI-KEY", anthropicKey: "SECRET-ANTHROPIC-KEY" };
  for (const id of adapterIds()) {
    const rendered = JSON.stringify(describeProvider(cfg, id));
    assert.ok(!rendered.includes("SECRET"), `${id} describe leaks a key`);
  }
});

// ---------------- HTTP 413 (payload over per-minute token cap) ----------------

test("errors: HTTP 413 classifies as too_large, fallback-eligible, actionable message", () => {
  const e = classify({
    label: "Groq",
    providerId: "groq",
    model: "openai/gpt-oss-120b",
    status: 413,
    bodyText: "Request too large for model openai/gpt-oss-120b in organization x on tokens per minute (TPM): Limit 8000, Requested 9143",
  });
  assert.equal(e.kind, KINDS.TOO_LARGE);
  // TPM-shaped body: the same payload can succeed after the per-minute
  // bucket refills (and the session learns the parsed cap), so retryable.
  assert.equal(e.retryable, true);
  assert.equal(e.detail.subkind, "tpm");
  assert.equal(e.detail.limitTokens, 8000);
  assert.equal(e.detail.requestedTokens, 9143);
  assert.equal(isFallbackEligible(e), true);
  assert.match(e.message, /too large/);
  assert.match(e.message, /\/model gemini:/);
  assert.match(e.message, /8000/);
});
