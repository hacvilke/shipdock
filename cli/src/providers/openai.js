// OpenAI-compatible Chat Completions core — streaming (SSE) with function
// calling and model discovery. OpenAI, Groq, OpenRouter, local servers
// (Ollama/LM Studio expose the same shape), and arbitrary user-configured
// compatible endpoints all speak this wire format, so ONE implementation
// serves them; each provider module binds its own key/base-URL fields via
// createCompatibleChatStream below.
//
// Internal contract (shared by every ShipDock provider adapter):
//   chatStream(cfg, params, events) -> { text, toolCalls, stopReason, usage }
//   params: { model, maxTokens?, system?, messages, tools?, signal?, fetchImpl? }
//   events: { onText(delta)?, onToolStart(name, id)? }
//   messages (internal history): {role:"user",text}
//     | {role:"assistant",text?,calls?:[{id,name,args|input}]}
//     | {role:"tool",id,name,result,image?:{base64,mediaType}}
//   usage: { input_tokens, output_tokens } (provider-reported, 0 if absent)
import { createSSE } from "../util.js";
import { ProviderError, ERROR_KINDS, classifyHttpError, missingKeyError, noteRateHints, shouldRetryFromHeaders, isBillingLikeBody, tpmLimitFromHeaders } from "./errors.js";

export { ProviderError } from "./errors.js";

// What this adapter family can do. Model-level support (e.g. vision) still
// depends on the chosen model; this describes the adapter path itself.
export const CAPABILITIES = {
  streaming: true,
  toolCalling: true,
  modelDiscovery: true,
  usageReporting: "provider",
  visionInput: true,
};

// fetch with a per-attempt timeout and ONE automatic retry on network-level
// failures (UND_ERR_CONNECT_TIMEOUT etc.) — user-initiated aborts are never
// retried. `fetchImpl` is injectable for tests.
export async function fetchWithRetry(url, opts, { timeoutMs = 60000, retries = 1, fetchImpl = fetch } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw lastErr || new ProviderError("aborted", { kind: ERROR_KINDS.ABORTED });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const onAbort = () => controller.abort(opts.signal.reason);
    if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await fetchImpl(url, { ...opts, signal: controller.signal });
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) break; // user Ctrl+C — don't retry
      const sig = `${e.cause?.code || ""} ${e.name} ${e.message}`;
      const isNetwork = /UND_ERR|ECONN|ETIMEDOUT|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENOTFOUND|timeout|aborted/i.test(sig);
      if (!isNetwork || attempt === retries) break;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    }
  }
  throw lastErr;
}

function trimTrailingSlash(url) {
  return String(url || "").replace(/\/+$/, "");
}

// Build a chatStream function for one OpenAI-compatible provider.
//   label:        human name for messages ("Groq", "Local", ...)
//   providerId:   registry id ("groq", "local", ...) — used in /model hints
//   keyOf/baseOf: pull this provider's credentials out of the resolved cfg
//   keyOptional:  local/custom servers may need no key at all
//   baseRequired: custom endpoints must be configured explicitly
export function createCompatibleChatStream({ label, providerId, keyOf, baseOf, keyOptional = false, baseRequired = false, envVar = null }) {
  return async function chatStream(cfg, params, events = {}) {
    const apiKey = keyOf(cfg) || "";
    const baseUrl = trimTrailingSlash(baseOf(cfg));

    if (baseRequired && !baseUrl) {
      throw new ProviderError(
        `No base URL configured for ${label}. Set SHIPDOCK_COMPAT_BASE_URL (e.g. https://my-gateway.example/v1) ` +
          `or compatibleBaseUrl in your config, then pin a model with /model ${providerId}:<model-id>.`,
        { kind: ERROR_KINDS.CONFIG, retryable: false, providerId, model: params.model }
      );
    }
    if (!apiKey && !keyOptional) {
      throw missingKeyError({ label, providerId, model: params.model, envVar: envVar || `${providerId.toUpperCase()}_API_KEY`, loginProvider: providerId });
    }
    if (!params.model) {
      throw new ProviderError(
        `No model configured for ${label}. Set one with /model ${providerId}:<model-id> ` +
          `(discover live ids: shipdock providers --models ${providerId}).`,
        { kind: ERROR_KINDS.CONFIG, retryable: false, providerId, model: params.model }
      );
    }

    const fetchImpl = params.fetchImpl || cfg.fetchImpl || fetch;
    const messages = renderHistory(params.messages);
    if (params.system) messages.unshift({ role: "system", content: params.system });
    const body = {
      model: params.model,
      stream: true,
      messages,
    };
    // Cap output tokens when the caller provides a budget (Groq's per-minute
    // OUTPUT token limit is per-request-able: an uncapped response on a 9k
    // tokens/min tier 429s itself into the next minute).
    if (params.maxTokens) body.max_tokens = params.maxTokens;
    if (params.tools && params.tools.length) body.tools = renderTools(params.tools);

    let res;
    try {
      res = await fetchWithRetry(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: params.signal,
      }, { fetchImpl });
    } catch (e) {
      if (params.signal?.aborted) {
        throw new ProviderError("aborted", { kind: ERROR_KINDS.ABORTED, providerId, model: params.model });
      }
      throw new ProviderError(
        `network error calling ${label}: ${e.cause?.code || e.message} (retried once — if it persists, check your connection)`,
        { kind: ERROR_KINDS.NETWORK, retryable: true, providerId, model: params.model }
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // OpenRouter retires free slugs; the 404 body names the paid replacement
      if (res.status === 404 && /unavailable for free/i.test(text)) {
        const m = text.match(/use this slug instead:\s*([^\s",}]+)/);
        throw new ProviderError(
          `${params.model} was retired from the free tier. Paid slug: ${m ? m[1] : "(see error)"} — ` +
            "or pick a live free model: https://openrouter.ai/models?max_price=0 (then /model openrouter:<slug>)",
          { kind: ERROR_KINDS.MODEL_UNAVAILABLE, retryable: false, status: res.status, providerId, model: params.model }
        );
      }
      // Rate limits (Groq's are per-minute, tokens AND requests): say what
      // happened and what to do, instead of a raw API blob.
      if (res.status === 429) {
        noteRateHints(providerId, res.headers);
        // Billing/spend-quota 429s must not be waited on (see errors.js);
        // classify them exactly like the shared classifier does.
        if (isBillingLikeBody(text)) {
          throw new ProviderError(
            `${label} reports a billing/spend limit (HTTP 429): this account/key is out of quota or credits. ` +
              "Waiting or retrying the same route will not clear it — check credits/spend limits for this key, " +
              "or pick another route: /model <provider:model>.",
            { kind: ERROR_KINDS.BILLING, retryable: false, status: res.status, providerId, model: params.model, detail: { subkind: "billing" } }
          );
        }
        const waitHeader = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
        const wait = Number(waitHeader) || 0;
        const which = /tokens per minute|tpm/i.test(text)
          ? "tokens/minute (input + output combined)"
          : /requests per minute|rpm/i.test(text)
          ? "requests/minute"
          : /tokens per day|tpd/i.test(text)
          ? "tokens/day"
          : /requests per day|requests\/day/i.test(text)
          ? "requests/day"
          : "rate limit";
        throw new ProviderError(
          `Rate limit hit (${which}).${wait ? ` Wait ~${wait}s` : " Wait ~30s"} and send the message again` +
            (which.startsWith("tokens/minute") ? " — request sizes are fitted to this cap automatically; if it persists, the bucket refills within ~1 minute" : "") +
            ". To switch: /model <provider:slug> (e.g. /model gemini:gemini-2.5-flash).",
          { kind: ERROR_KINDS.RATE_LIMIT, retryable: shouldRetryFromHeaders(res.headers) !== false, status: res.status, providerId, model: params.model,
            detail: { subkind: which.startsWith("tokens/minute") ? "tpm" : which === "requests/minute" ? "rpm" : which === "tokens/day" ? "tpd" : which === "requests/day" ? "rpd" : "rate_limit", retryAfterSeconds: wait || 0, ...(shouldRetryFromHeaders(res.headers) === false ? { shouldRetry: false } : {}), ...(tpmLimitFromHeaders(res.headers) > 0 ? { limitTokens: tpmLimitFromHeaders(res.headers) } : {}) } }
        );
      }
      throw classifyHttpError({
        label,
        providerId,
        model: params.model,
        status: res.status,
        bodyText: text,
        secrets: [apiKey],
        retryAfterSeconds: res.headers && typeof res.headers.get === "function" ? Number(res.headers.get("retry-after")) || 0 : 0,
        headers: res.headers,
      });
    }
    noteRateHints(providerId, res.headers);

    let text = "";
    let stopReason = null;
    let usage = { input_tokens: 0, output_tokens: 0 };
    const toolCalls = [];

    const sse = createSSE((ev) => {
      const d = ev.data;
      if (d === "[DONE]") return;
      if (typeof d !== "object" || !d) return;
      if (d.usage) {
        usage = { ...usage, ...d.usage };
        // OpenAI-compat names (prompt_tokens/completion_tokens on Groq,
        // OpenRouter, OpenAI) -> canonical input/output tokens, otherwise
        // the session usage footer reads 0 despite real usage.
        if (!usage.input_tokens && usage.prompt_tokens != null) usage.input_tokens = usage.prompt_tokens;
        if (!usage.output_tokens && usage.completion_tokens != null) usage.output_tokens = usage.completion_tokens;
      }
      const choice = (d.choices || [])[0];
      if (!choice) return;
      const delta = choice.delta || {};
      if (choice.finish_reason) stopReason = choice.finish_reason;
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        events.onText && events.onText(delta.content);
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolCalls[idx]) toolCalls[idx] = { id: "", name: "", input: {}, _json: "" };
          const rec = toolCalls[idx];
          if (tc.id) {
            if (!rec.id) events.onToolStart && events.onToolStart(tc.function?.name || "tool", tc.id);
            rec.id = tc.id;
          }
          if (tc.function && tc.function.name) rec.name = tc.function.name;
          if (tc.function && tc.function.arguments) rec._json += tc.function.arguments;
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

    const finalCalls = toolCalls
      .filter(Boolean)
      .map((rec) => {
        try {
          rec.input = rec._json ? JSON.parse(rec._json) : {};
        } catch {
          rec.input = {};
        }
        delete rec._json;
        return { id: rec.id, name: rec.name, input: rec.input };
      });

    const normReason = stopReason === "tool_calls" ? "tool_use" : stopReason === "stop" ? "end_turn" : stopReason;
    return { text, toolCalls: finalCalls, stopReason: normReason, usage };
  };
}

// OpenAI binding (kept as the default export surface for existing imports).
export const chatStream = createCompatibleChatStream({
  label: "OpenAI",
  providerId: "openai",
  keyOf: (cfg) => cfg.openaiKey,
  baseOf: (cfg) => cfg.openaiBaseUrl,
  envVar: "OPENAI_API_KEY",
});

/**
 * GET {base}/v1/models → [{ id, label }]. Shared by every compatible
 * provider. Sends Authorization only when a key is configured (local
 * servers typically need none).
 */
export async function listModelsForCompat({ label, providerId, apiKey, baseUrl, fetchImpl = fetch }) {
  const base = trimTrailingSlash(baseUrl);
  let res;
  try {
    res = await fetchImpl(`${base}/v1/models`, {
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        accept: "application/json",
      },
    });
  } catch (e) {
    throw new ProviderError(`network error listing ${label} models: ${e.cause?.code || e.message}`, {
      kind: ERROR_KINDS.NETWORK,
      retryable: true,
      providerId,
    });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError({ label, providerId, model: null, status: res.status, bodyText: text, secrets: [apiKey], headers: res.headers });
  }
  const data = await res.json().catch(() => null);
  const entries = data && Array.isArray(data.data) ? data.data : [];
  return entries
    .filter((entry) => entry && typeof entry.id === "string" && entry.id)
    .map((entry) => {
      const model = { id: entry.id, label: entry.id };
      // Some compatible endpoints report a context window (e.g.
      // OpenRouter's context_length). Surface it when present; never guess.
      const contextLength = entry.context_length ?? entry.max_model_len ?? null;
      if (typeof contextLength === "number" && contextLength > 0) model.contextLength = contextLength;
      return model;
    });
}

// OpenAI model discovery (adapter contract: listModels(cfg, opts)).
export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  return listModelsForCompat({
    label: "OpenAI",
    providerId: "openai",
    apiKey: cfg.openaiKey || "",
    baseUrl: cfg.openaiBaseUrl,
    fetchImpl: fetchImpl || cfg.fetchImpl || fetch,
  });
}

export function renderHistory(history) {
  const msgs = [];
  for (const item of history) {
    if (item.role === "user") {
      msgs.push({ role: "user", content: item.text });
    } else if (item.role === "assistant") {
      const msg = { role: "assistant", content: item.text || "" };
      if (item.calls && item.calls.length) {
        msg.tool_calls = item.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args || c.input || {}) },
        }));
      }
      msgs.push(msg);
    } else if (item.role === "tool") {
      msgs.push({ role: "tool", tool_call_id: item.id, content: item.result });
      // OpenAI has no image in tool messages — attach a follow-up user
      // message with an image_url data URI when the tool returned an image.
      if (item.image && item.image.base64) {
        const uri = `data:${item.image.mediaType || "image/png"};base64,${item.image.base64}`;
        msgs.push({
          role: "user",
          content: [
            { type: "text", text: `Image captured by tool ${item.name} (rendered from the Studio viewport):` },
            { type: "image_url", image_url: { url: uri } },
          ],
        });
      }
    }
  }
  return msgs;
}

export function renderTools(tools) {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema || t.input_schema,
    },
  }));
}
