// The agent loop: chat ↔ model provider ↔ tools, until a final answer.
// Runs locally — streaming, with an iteration safety cap.
import { ProviderError, redactSecrets, secretsFromConfig } from "./providers/errors.js";
import { executeToolCalls, toolPolicyFor } from "./toolrun.js";
import { compressHistory, truncateToolResult, estimateTokens, estimateHistoryTokens } from "./context.js";

// Keep prompts economical: every agent iteration resends conversation history.
// Tool output and old turns therefore multiply input-token usage.
const MAX_TOOL_RESULT_CHARS = 10000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_CHARS = 48000;

function truncate(s, n = MAX_TOOL_RESULT_CHARS) {
  // Error-aware (context.js): preserves ERROR lines from the omitted tail.
  return truncateToolResult(s, n);
}

// Known context window for compaction: explicit config wins, then a
// provider-reported window cached from model discovery. 0 = unknown
// (legacy turn/char-based compaction applies — see context.compressHistory).
function contextWindowFor(cfg) {
  if (!cfg) return 0;
  const known = [];
  if (cfg.contextWindowTokens > 0) known.push(cfg.contextWindowTokens);
  const byModel = cfg.modelContextLengths || {};
  const discovered = cfg._activeModel && byModel[cfg._activeModel];
  if (discovered > 0) known.push(discovered);
  // Session-learned budget (explicit tokenBudget, a TPM cap learned from a
  // 413, or 85% of the window) binds compaction tighter than the raw window.
  if (cfg._sessionBudgetTokens > 0) known.push(cfg._sessionBudgetTokens);
  return known.length ? Math.min(...known) : 0;
}

function compactHistory(history, cfg) {
  // Drops whole old turns (never splits tool-call/result pairs, never
  // touches the active turn) and leaves an evidence digest behind.
  return compressHistory(history, { windowTokens: contextWindowFor(cfg) });
}

// Outbound output-token allowance for one request. Some providers count
// input tokens + max_completion_tokens against the per-minute token cap
// (Groq's TPM 413 names max_completion_tokens), so a blind
// maxTokens=8000 413s on an 8K-TPM route before generating a single
// token. Cap the allowance to the known budget headroom — the session
// budget (incl. any learned TPM cap) or the context window, whichever
// contextWindowFor already resolved — minus the estimated input
// (system + history + tool definitions). No known basis → unchanged.
function effectiveMaxTokens(cfg, system, messages, toolsList) {
  const want = Number(cfg.maxTokens) || 0;
  const basis = contextWindowFor(cfg);
  if (!(basis > 0)) return want;
  const cap = want > 0 ? want : 8000; // mirror the config default when unset
  const f = cfg._tokenCalibration > 0 ? cfg._tokenCalibration : 1;
  let toolsJson = "";
  try { toolsJson = JSON.stringify(toolsList || []); } catch { toolsJson = ""; }
  const est =
    Math.round(estimateTokens(system || "") * f) +
    Math.round(estimateHistoryTokens(messages || []) * f) +
    Math.round(estimateTokens(toolsJson) * f);
  const headroom = basis - est;
  if (headroom >= cap) return want;
  return Math.max(256, Math.min(cap, headroom));
}

// Provider usage objects name cached tokens differently per adapter
// (Anthropic cache_read_input_tokens, OpenAI prompt_tokens_details, ...).
function cachedTokensFromUsage(usage) {
  if (!usage) return 0;
  return (
    usage.cached_tokens ||
    usage.cache_read_input_tokens ||
    usage.prompt_tokens_details?.cached_tokens ||
    usage.cachedTokens ||
    0
  );
}

/**
 * run(cfg, provider, history, system, tools, io)
 * provider: { chatStream(cfg, {model, system, messages, tools, signal}, events) -> {text, toolCalls, usage} }
 * io: {
 *   onText(delta), onAssistantDone(text), onToolStart(tool, args), onToolEnd(tool, args, result),
 *   onIter(n, total), onUsage(usage), onDone(), onAborted(), onError(err),
 *   shouldAbort() -> bool,        // user pressed Ctrl+C
 *   approve(name, args) -> bool,  // approval gate (session supplies)
 * }
 * returns { ok, text, usage: {input_tokens, output_tokens}, iterations }
 */
export async function runAgent(cfg, provider, history, system, tools, io) {
  // `tools` may be a static array or a () => array resolver, re-evaluated
  // every iteration (deferred/lazy tool loading: the session grows the
  // advertised set as the model discovers tools). Execution always uses
  // the full registry — io.allTools when supplied (lazy mode), else the
  // static array / a one-time snapshot of the resolver.
  const registry = io.allTools || (Array.isArray(tools) ? tools : tools());
  const toolByName = new Map(registry.map((t) => [t.name, t]));
  const maxIterations = cfg.maxIterations || 12;
  let totalUsage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0 };
  let finalText = "";
  const sentImages = new WeakSet();
  // Verification-driven iteration guard: remember exact calls that errored
  // so a repeat gets an explicit "adapt, don't repeat" note in its result.
  const failedCalls = new Map();

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (io.shouldAbort && io.shouldAbort()) {
      io.onAborted && io.onAborted();
      return { ok: false, aborted: true, text: finalText, usage: totalUsage, iterations: iter - 1 };
    }
    io.onIter && io.onIter(iter, maxIterations);
    const compaction = compactHistory(history, cfg);
    if (compaction.droppedTurns > 0 && io.onNotice) {
      io.onNotice(`context compacted: preserved a digest of ${compaction.droppedTurns} earlier turn(s) to fit the context budget`);
    }

    // Preserve images in session history/transcripts, but only include each
    // image in one provider request so multi-step tool loops do not rebill it.
    const requestMessages = history.map((item) => {
      if (item.role === "tool" && item.image && sentImages.has(item.image)) {
        const { image, ...withoutImage } = item;
        return withoutImage;
      }
      return item;
    });

    let result;
    const iterTools = typeof tools === "function" ? tools() : tools;
    try {
      result = await provider.chatStream(
        cfg,
        {
          model: cfg._activeModel,
          maxTokens: effectiveMaxTokens(cfg, system, requestMessages, iterTools),
          system,
          messages: requestMessages,
          tools: iterTools,
          signal: io.abortSignal,
        },
        { onText: io.onText }
      );
    } catch (e) {
      if (io.shouldAbort && io.shouldAbort()) {
        io.onAborted && io.onAborted();
        return { ok: false, aborted: true, text: finalText, usage: totalUsage, iterations: iter - 1 };
      }
      // B-11: provider errors can echo the caller's key — scrub before display.
      io.onError && io.onError(redactSecrets(e instanceof ProviderError ? e.message : String(e.message || e), secretsFromConfig(cfg)));
      return { ok: false, error: true, errorKind: e instanceof ProviderError ? e.kind : null, errorDetail: e instanceof ProviderError ? e.detail || null : null, text: finalText, usage: totalUsage, iterations: iter - 1 };
    }

    for (const item of requestMessages) {
      if (item.role === "tool" && item.image) sentImages.add(item.image);
    }

    // B-07: shape-validate the provider result. Adapters contractually
    // return {text, toolCalls, usage}, but a custom/compatible endpoint
    // (or an adapter bug) returning null / strings / junk entries used
    // to crash the loop with uncaught TypeErrors. Degrade to a clean
    // error result the session layer already handles.
    if (!result || typeof result !== "object") {
      io.onError && io.onError("malformed provider result: expected an object with text/toolCalls/usage");
      return { ok: false, error: true, text: finalText, usage: totalUsage, iterations: iter - 1 };
    }
    const usage = result.usage && typeof result.usage === "object" ? result.usage : null;
    if (usage) {
      totalUsage.input_tokens += usage.input_tokens || 0;
      totalUsage.output_tokens += usage.output_tokens || 0;
      totalUsage.cached_tokens += cachedTokensFromUsage(usage);
      io.onUsage && io.onUsage(totalUsage);
    }

    const text = typeof result.text === "string" ? result.text : result.text == null ? "" : String(result.text);
    const calls = Array.isArray(result.toolCalls)
      ? result.toolCalls.filter((c) => c && typeof c === "object" && typeof c.name === "string")
      : [];

    if (text) {
      finalText = text;
    }
    if (!calls.length) {
      history.push({ role: "assistant", text: text || "(no output)" });
      compactHistory(history, cfg);
      io.onAssistantDone && io.onAssistantDone(text);
      io.onDone && io.onDone();
      return { ok: true, text: finalText, usage: totalUsage, iterations: iter };
    }

    // record assistant turn with tool calls, then execute each
    history.push({
      role: "assistant",
      text: text || null,
      calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.input })),
    });

    // Execute this turn's calls under the tool-run policy (validation,
    // risk/approval, timeouts, limits, safe parallelism — see toolrun.js).
    // Conversation-shaped post-processing (repeat guard, truncation,
    // history) stays here exactly as before.
    const toolResults = await executeToolCalls(calls, {
      toolsByName: toolByName,
      baseCtx: { cfg, history, iter },
      signal: io.abortSignal,
      shouldAbort: io.shouldAbort,
      approve: io.approve,
      onToolStart: io.onToolStart,
      policy: toolPolicyFor(cfg),
    });

    for (const r of toolResults) {
      const { call, tool } = r;
      if (r.status === "aborted") {
        io.onAborted && io.onAborted();
        return { ok: false, aborted: true, text: finalText, usage: totalUsage, iterations: iter };
      }
      let resultStr = r.resultStr;
      const image = r.image; // {base64, mediaType} — set when a tool returns an image
      if (r.status === "declined") {
        io.onToolEnd && io.onToolEnd(tool, call.input || {}, resultStr);
        history.push({ role: "tool", id: call.id, name: call.name, result: resultStr });
        continue;
      }
      const callKey = `${call.name}\n${JSON.stringify(call.input || {})}`;
      const priorFailures = failedCalls.get(callKey) || 0;
      if (resultStr.startsWith("ERROR")) {
        failedCalls.set(callKey, priorFailures + 1);
        if (priorFailures >= 1) {
          resultStr +=
            `\n[ShipDock: this EXACT call has now failed ${priorFailures + 1} times in this session. ` +
            `Do not repeat it unchanged — change your approach (inspect the current state first, fix the cause, or try a different tool/arguments), then verify.]`;
        }
      } else if (priorFailures > 0) {
        resultStr += "\n[ShipDock: this exact call failed before but succeeded now — note what changed.]";
        failedCalls.delete(callKey);
      }
      resultStr = truncate(resultStr);
      io.onToolEnd && io.onToolEnd(tool, call.input || {}, resultStr);
      history.push({ role: "tool", id: call.id, name: call.name, result: resultStr, ...(image ? { image } : {}) });
      compactHistory(history, cfg);
    }
  }

  const msg = `Stopped after ${maxIterations} iterations (safety limit). Say "continue" to pick up where I left off.`;
  io.onError && io.onError(msg);
  return { ok: false, limit: true, text: finalText, usage: totalUsage, iterations: maxIterations };
}
