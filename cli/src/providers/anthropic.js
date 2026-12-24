// Anthropic Messages API — streaming (SSE) with tool use.
// The API key goes directly to api.anthropic.com (or cfg.anthropicBaseUrl).
import { createSSE } from "../util.js";
import { ProviderError, ERROR_KINDS, classifyHttpError, missingKeyError, noteRateHints } from "./errors.js";

// Re-exported for compatibility: earlier modules imported ProviderError
// from here. New code should import it from ./errors.js.
export { ProviderError };

export const CAPABILITIES = {
  streaming: true,
  toolCalling: true,
  modelDiscovery: true,
  usageReporting: "provider",
  visionInput: true,
};

/**
 * cfg: resolved config
 * params: { system, messages (internal history), tools, signal }
 * events: { onText(delta), onToolStart(name, id) }
 * returns: { text, toolCalls: [{id, name, input}], stopReason, usage }
 */
export async function chatStream(cfg, params, events = {}) {
  const key = cfg.anthropicKey;
  if (!key) {
    throw missingKeyError({ label: "Anthropic", providerId: "anthropic", model: params.model, envVar: "ANTHROPIC_API_KEY", loginProvider: "anthropic" });
  }
  if (!params.model) {
    throw new ProviderError(
      "No model configured for Anthropic. Set one with /model anthropic:<model-id> (discover live ids: shipdock providers --models anthropic).",
      { kind: ERROR_KINDS.CONFIG, retryable: false, providerId: "anthropic", model: params.model }
    );
  }
  const body = {
    model: params.model,
    max_tokens: params.maxTokens || cfg.maxTokens || 8000,
    stream: true,
    messages: renderHistory(params.messages),
  };
  // Ephemeral cache breakpoint on the static system prefix: it is sent
    // word-for-word on every request, so prompt caching bills it at the
    // cached-input rate after the first call instead of full price.
    if (params.system) body.system = [{ type: "text", text: params.system, cache_control: { type: "ephemeral" } }];
  if (params.tools && params.tools.length) body.tools = renderTools(params.tools);

  let res;
  try {
    res = await (params.fetchImpl || cfg.fetchImpl || fetch)(`${cfg.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });
  } catch (e) {
    if (params.signal?.aborted) {
      throw new ProviderError("aborted", { kind: ERROR_KINDS.ABORTED, providerId: 'anthropic', model: params.model });
    }
    throw new ProviderError(`network error calling Anthropic: ${"${e.cause?.code || e.message}"}`, {
      kind: ERROR_KINDS.NETWORK,
      retryable: true,
      providerId: 'anthropic',
      model: params.model,
    });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError({
      label: "Anthropic",
      providerId: "anthropic",
      model: params.model,
      status: res.status,
      bodyText: text,
      secrets: [key],
      retryAfterSeconds: res.headers && typeof res.headers.get === "function" ? Number(res.headers.get("retry-after")) || 0 : 0,
      headers: res.headers,
    });
  }
  noteRateHints("anthropic", res.headers);

  let text = "";
  let stopReason = null;
  let usage = { input_tokens: 0, output_tokens: 0 };
  const toolCalls = [];
  let currentTool = null;

  const sse = createSSE((ev) => {
    const d = ev.data;
    if (typeof d !== "object" || !d) return;
    switch (ev.event) {
      case "message_start":
        if (d.message && d.message.usage) usage = { ...usage, ...d.message.usage };
        break;
      case "content_block_start":
        if (d.content_block && d.content_block.type === "tool_use") {
          currentTool = { id: d.content_block.id, name: d.content_block.name, input: {}, _json: "" };
          toolCalls.push(currentTool);
          events.onToolStart && events.onToolStart(currentTool.name, currentTool.id);
        }
        break;
      case "content_block_delta": {
        const delta = d.delta;
        if (!delta) break;
        if (delta.type === "text_delta") {
          text += delta.text || "";
          events.onText && events.onText(delta.text || "");
        } else if (delta.type === "input_json_delta" && currentTool) {
          currentTool._json += delta.partial_json || "";
        }
        break;
      }
      case "content_block_stop":
        if (currentTool) {
          try {
            currentTool.input = currentTool._json ? JSON.parse(currentTool._json) : {};
          } catch {
            currentTool.input = {};
          }
          delete currentTool._json;
          currentTool = null;
        }
        break;
      case "message_delta":
        if (d.delta && d.delta.stop_reason) stopReason = d.delta.stop_reason;
        if (d.usage) usage = { ...usage, ...d.usage };
        break;
      default:
        break;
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

// POST /v1/messages/count_tokens — the provider's exact input-token
// count for the same payload (system/tools included), used by the
// session for one-time estimate calibration. Returns null when the
// count is unavailable; callers keep their (labelled) estimate.
export async function countTokens(cfg, { model, system, messages, tools, signal, fetchImpl } = {}) {
  const key = cfg.anthropicKey;
  if (!key || !model) return null;
  const base = String(cfg.anthropicBaseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const body = { model, messages: renderHistory(messages || []) };
  if (system) body.system = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
  if (tools && tools.length) body.tools = renderTools(tools);
  try {
    const res = await (fetchImpl || cfg.fetchImpl || fetch)(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const n = data ? Number(data.input_tokens) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// GET /v1/models → [{ id, label }]. String ids only; display_name when present.
export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  const key = cfg.anthropicKey || "";
  if (!key) {
    throw missingKeyError({ label: "Anthropic", providerId: "anthropic", model: null, envVar: "ANTHROPIC_API_KEY", loginProvider: "anthropic" });
  }
  const base = String(cfg.anthropicBaseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const doFetch = fetchImpl || cfg.fetchImpl || fetch;
  let res;
  try {
    res = await doFetch(`${base}/v1/models`, {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", accept: "application/json" },
    });
  } catch (e) {
    throw new ProviderError(`network error listing Anthropic models: ${e.cause?.code || e.message}`, {
      kind: ERROR_KINDS.NETWORK,
      retryable: true,
      providerId: "anthropic",
    });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError({ label: "Anthropic", providerId: "anthropic", model: null, status: res.status, bodyText: text, secrets: [key], headers: res.headers });
  }
  const data = await res.json().catch(() => null);
  const entries = data && Array.isArray(data.data) ? data.data : [];
  return entries
    .filter((entry) => entry && typeof entry.id === "string" && entry.id)
    .map((entry) => {
      const model = { id: entry.id, label: entry.display_name || entry.id };
      const contextLength = entry.max_input_tokens ?? entry.context_length ?? null;
      if (typeof contextLength === "number" && contextLength > 0) model.contextLength = contextLength;
      return model;
    });
}

// Internal history → Anthropic messages.
// items: {role:"user",text} | {role:"assistant",text?,calls?} | {role:"tool",id,name,result}
export function renderHistory(history) {
  const msgs = [];
  for (const item of history) {
    if (item.role === "user") {
      msgs.push({ role: "user", content: item.text });
    } else if (item.role === "assistant") {
      const blocks = [];
      if (item.text) blocks.push({ type: "text", text: item.text });
      if (item.calls) {
        for (const c of item.calls) {
          blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.args || c.input || {} });
        }
      }
      if (blocks.length) msgs.push({ role: "assistant", content: blocks });
    } else if (item.role === "tool") {
      // content: string, or [image block, text block] when the tool returned
      // a vision capture (e.g. forge_viewport).
      let content = item.result;
      if (item.image && item.image.base64) {
        content = [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: item.image.mediaType || "image/png",
              data: item.image.base64,
            },
          },
          { type: "text", text: item.result },
        ];
      }
      const block = { type: "tool_result", tool_use_id: item.id, content };
      const last = msgs[msgs.length - 1];
      if (last && last.role === "user" && Array.isArray(last.content)) {
        last.content.push(block);
      } else {
        msgs.push({ role: "user", content: [block] });
      }
    }
  }
  return msgs;
}

export function renderTools(tools) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema || t.input_schema,
  }));
}
