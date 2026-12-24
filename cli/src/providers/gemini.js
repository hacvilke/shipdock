// Google Gemini (Generative Language API) — streaming (SSE) with function
// calling and inline images. The API key goes directly to Google
// (generativelanguage.googleapis.com, or cfg.geminiBaseUrl for mocks).
//
// Free tier: gemini-2.5-flash & Flash-Lite at ~1,500 req/day, no card needed.
import { createSSE } from "../util.js";
import { ProviderError, ERROR_KINDS, classifyHttpError, missingKeyError, noteRateHints } from "./errors.js";

export const CAPABILITIES = {
  streaming: true,
  toolCalling: true,
  modelDiscovery: true,
  usageReporting: "provider",
  visionInput: true,
};

let callCounter = 0;

/**
 * cfg: resolved config
 * params: { model, maxTokens, system, messages (internal history), tools, signal }
 * events: { onText(delta), onToolStart(name, id) }
 * returns: { text, toolCalls: [{id, name, input}], stopReason, usage }
 */
export async function chatStream(cfg, params, events = {}) {
  const key = cfg.geminiKey;
  if (!key) {
    throw missingKeyError({ label: "Gemini", providerId: "gemini", model: params.model, envVar: "GEMINI_API_KEY", loginProvider: "gemini" });
  }
  if (!params.model) {
    throw new ProviderError(
      "No model configured for Gemini. Set one with /model gemini:<model-id> (discover live ids: shipdock providers --models gemini).",
      { kind: ERROR_KINDS.CONFIG, retryable: false, providerId: "gemini", model: params.model }
    );
  }
  const base = (cfg.geminiBaseUrl || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
  const body = {
    contents: renderHistory(params.messages),
    generationConfig: { maxOutputTokens: params.maxTokens || cfg.maxTokens || 8000 },
  };
  if (params.system) body.systemInstruction = { parts: [{ text: params.system }] };
  if (params.tools && params.tools.length) body.tools = [{ functionDeclarations: renderTools(params.tools) }];

  let res;
  try {
    res = await (params.fetchImpl || cfg.fetchImpl || fetch)(`${base}/v1beta/models/${params.model}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "x-goog-api-key": key,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });
  } catch (e) {
    if (params.signal?.aborted) {
      throw new ProviderError("aborted", { kind: ERROR_KINDS.ABORTED, providerId: 'gemini', model: params.model });
    }
    throw new ProviderError(`network error calling Gemini: ${"${e.cause?.code || e.message}"}`, {
      kind: ERROR_KINDS.NETWORK,
      retryable: true,
      providerId: 'gemini',
      model: params.model,
    });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError({
      label: "Gemini",
      providerId: "gemini",
      model: params.model,
      secrets: [key],
      status: res.status,
      bodyText: text,
      retryAfterSeconds: res.headers && typeof res.headers.get === "function" ? Number(res.headers.get("retry-after")) || 0 : 0,
      headers: res.headers,
    });
  }
  noteRateHints("gemini", res.headers);

  let text = "";
  let stopReason = null;
  let usage = { input_tokens: 0, output_tokens: 0 };
  const toolCalls = [];
  const seenTools = new Set();

  const sse = createSSE((ev) => {
    const d = ev.data;
    if (typeof d !== "object" || !d) return;
    if (d.usageMetadata) {
      usage.input_tokens = d.usageMetadata.promptTokenCount || usage.input_tokens;
      usage.output_tokens = d.usageMetadata.candidatesTokenCount || usage.output_tokens;
    }
    const candidate = (d.candidates || [])[0];
    if (!candidate) return;
    if (candidate.finishReason) {
      stopReason =
        candidate.finishReason === "STOP" ? "end_turn" : candidate.finishReason === "MAX_TOKENS" ? "max_tokens" : candidate.finishReason.toLowerCase();
    }
    const parts = (candidate.content && candidate.content.parts) || [];
    for (const part of parts) {
      if (typeof part.text === "string" && part.text) {
        text += part.text;
        events.onText && events.onText(part.text);
      } else if (part.functionCall && part.functionCall.name) {
        const id = `call_gem_${++callCounter}_${toolCalls.length}`;
        const rec = { id, name: part.functionCall.name, input: part.functionCall.args || {} };
        if (!seenTools.has(id)) {
          seenTools.add(id);
          toolCalls.push(rec);
          events.onToolStart && events.onToolStart(rec.name, rec.id);
        }
      }
    }
  });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sse.push(decoder.decode(value, { stream: true }));
  }
  sse.end();

  return { text, toolCalls, stopReason, usage };
}

// POST /v1beta/models/{model}:countTokens — the provider's exact
// input-token count for the same payload (system instruction + tools
// included), used by the session for one-time estimate calibration.
// Returns null when unavailable; callers keep their (labelled) estimate.
export async function countTokens(cfg, { model, system, messages, tools, signal, fetchImpl } = {}) {
  const key = cfg.geminiKey;
  if (!key || !model) return null;
  const base = (cfg.geminiBaseUrl || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
  const body = { contents: renderHistory(messages || []) };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools && tools.length) body.tools = [{ functionDeclarations: renderTools(tools) }];
  try {
    const res = await (fetchImpl || cfg.fetchImpl || fetch)(`${base}/v1beta/models/${model}:countTokens`, {
      method: "POST",
      headers: {
        "x-goog-api-key": key,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const n = data ? Number(data.totalTokens) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// GET /v1beta/models → [{ id, label }] for models that can generate
// content (embedding-only models are filtered out). Ids drop the
// "models/" prefix the API returns.
export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  const key = cfg.geminiKey || "";
  if (!key) {
    throw missingKeyError({ label: "Gemini", providerId: "gemini", model: null, envVar: "GEMINI_API_KEY", loginProvider: "gemini" });
  }
  const base = String(cfg.geminiBaseUrl || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const doFetch = fetchImpl || cfg.fetchImpl || fetch;
  let res;
  try {
    res = await doFetch(`${base}/v1beta/models`, {
      headers: { "x-goog-api-key": key, accept: "application/json" },
    });
  } catch (e) {
    throw new ProviderError(`network error listing Gemini models: ${e.cause?.code || e.message}`, {
      kind: ERROR_KINDS.NETWORK,
      retryable: true,
      providerId: "gemini",
    });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError({ label: "Gemini", providerId: "gemini", model: null, status: res.status, bodyText: text, secrets: [key], headers: res.headers });
  }
  const data = await res.json().catch(() => null);
  const entries = data && Array.isArray(data.models) ? data.models : [];
  return entries
    .filter((entry) => entry && typeof entry.name === "string" && entry.name)
    .filter((entry) => !Array.isArray(entry.supportedGenerationMethods) || entry.supportedGenerationMethods.includes("generateContent"))
    .map((entry) => {
      const id = entry.name.replace(/^models\//, "");
      const model = { id, label: entry.displayName || id };
      if (typeof entry.inputTokenLimit === "number" && entry.inputTokenLimit > 0) model.contextLength = entry.inputTokenLimit;
      return model;
    });
}

// Internal history → Gemini `contents` (role "user"/"model", parts arrays).
// Consecutive same-role turns are merged (Gemini requires alternation; our
// history has one assistant turn followed by N tool results).
export function renderHistory(history) {
  const contents = [];
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };
  for (const item of history) {
    if (item.role === "user") {
      push("user", [{ text: item.text }]);
    } else if (item.role === "assistant") {
      const parts = [];
      if (item.text) parts.push({ text: item.text });
      if (item.calls) {
        for (const c of item.calls) {
          parts.push({ functionCall: { name: c.name, args: c.args || c.input || {} } });
        }
      }
      push("model", parts);
    } else if (item.role === "tool") {
      const parts = [
        { functionResponse: { name: item.name, response: { result: item.result } } },
      ];
      if (item.image && item.image.base64) {
        parts.push({ inlineData: { mimeType: item.image.mediaType || "image/png", data: item.image.base64 } });
      }
      push("user", parts);
    }
  }
  return contents;
}

// Gemini's functionDeclarations accept an OpenAPI 3.0 subset that does NOT
// support `additionalProperties` — sending it makes the API reject the whole
// request ("... additionalProperties ..."). Strip it (recursively) so our
// strict JSON schemas pass through unchanged in every other way.
function stripUnsupported(schema) {
  if (Array.isArray(schema)) return schema.map(stripUnsupported);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties") continue;
    out[k] = stripUnsupported(v);
  }
  return out;
}

export function renderTools(tools) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: stripUnsupported(t.inputSchema || t.input_schema),
  }));
}
