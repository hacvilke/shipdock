// Intelligent context management (Phase 4, Milestone C).
//
// Pure helpers shared by the agent loop, the session layer, and tools:
// token ESTIMATION (always labelled as an estimate — never presented as
// provider-reported usage), history compression that preserves evidence
// (objectives, unresolved errors, decisions) instead of deleting blindly,
// error-aware tool-result truncation, intel-pack budgeting, and the
// usage report behind the token dashboard.
//
// Honesty rules enforced here:
//   - estimates use a rough chars/4 heuristic and say so;
//   - context windows are used only when KNOWN (user config or provider-
//     reported discovery) — unknown stays unknown, never guessed;
//   - compression keeps the active (most recent) turn fully intact and
//     summarises dropped turns into a bounded digest rather than losing
//     errors/decisions silently.

const IMAGE_ESTIMATE_TOKENS = 1024; // rough placeholder inside an already-estimated figure
const DIGEST_MAX_CHARS = 1200;

// Rough token estimate: ~4 characters per token for English/code. This is
// a heuristic for budgeting, NOT a provider count.
export function estimateTokens(text) {
  const length = String(text ?? "").length;
  return length === 0 ? 0 : Math.ceil(length / 4);
}

// Estimated size of one internal history item.
export function estimateItemTokens(item) {
  if (!item) return 0;
  if (item.role === "assistant") {
    let tokens = estimateTokens(item.text || "");
    if (item.calls && item.calls.length) tokens += estimateTokens(JSON.stringify(item.calls));
    return tokens;
  }
  if (item.role === "tool") {
    return estimateTokens(item.result || "") + (item.image ? IMAGE_ESTIMATE_TOKENS : 0);
  }
  return estimateTokens(item.text || "");
}

// Estimated size of the whole conversation history.
export function estimateHistoryTokens(history) {
  return (history || []).reduce((sum, item) => sum + estimateItemTokens(item), 0);
}

// Indices where user turns start (a turn = user item + following items).
function turnStartIndices(history) {
  const starts = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i].role === "user") starts.push(i);
  }
  return starts;
}

function firstLine(text, maxChars) {
  const line = String(text ?? "").split("\n")[0].trim();
  return line.length > maxChars ? line.slice(0, maxChars) + "…" : line;
}

/**
 * Build a bounded digest of dropped conversation turns. Preserves, in
 * priority order: unresolved tool errors, user objectives, tools used,
 * and the most recent assistant notes (decisions). Returns "" when there
 * is nothing worth preserving.
 */
export function summarizeDroppedTurns(droppedItems) {
  const objectives = [];
  const problems = [];
  const decisions = [];
  const toolCounts = new Map();

  for (const item of droppedItems) {
    if (item.role === "user" && item.text) {
      const objective = firstLine(item.text, 160);
      if (objective && !objectives.includes(objective)) objectives.push(objective);
    } else if (item.role === "assistant") {
      if (item.text) {
        const note = firstLine(item.text, 160);
        if (note) decisions.push(note);
      }
      for (const call of item.calls || []) {
        toolCounts.set(call.name, (toolCounts.get(call.name) || 0) + 1);
      }
    } else if (item.role === "tool") {
      toolCounts.set(item.name, (toolCounts.get(item.name) || 0) + 1);
      const result = String(item.result || "");
      if (result.startsWith("ERROR")) {
        const problem = firstLine(result, 200);
        if (problem && !problems.includes(problem)) problems.push(problem);
      }
    }
  }

  const sections = [];
  if (problems.length) sections.push(`unresolved errors: ${problems.slice(0, 4).join(" | ")}`);
  if (objectives.length) sections.push(`objectives: ${objectives.slice(0, 4).join(" | ")}`);
  if (toolCounts.size) {
    const top = [...toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    sections.push(`tools used: ${top.map(([name, count]) => `${name}×${count}`).join(", ")}`);
  }
  if (decisions.length) sections.push(`last assistant notes: ${decisions.slice(-2).join(" | ")}`);
  if (!sections.length) return "";

  const digest = `(Earlier conversation was compressed to fit the context budget. Preserved from the dropped turns — ${sections.join("; ")}.)`;
  return digest.length > DIGEST_MAX_CHARS ? digest.slice(0, DIGEST_MAX_CHARS) + "…)" : digest;
}

function historyTextChars(history) {
  // Serialized text size, excluding images (base64 size is not a useful
  // proxy for their token cost) — matches the legacy agent compaction.
  return history.reduce((sum, item) => {
    const { image, ...textItem } = item;
    return sum + JSON.stringify(textItem).length;
  }, 0);
}

/**
 * Compress `history` in place (agent-loop contract). Two regimes:
 *   - windowTokens > 0 (known context window): drop oldest complete turns
 *     until the ESTIMATED size fits budgetFraction of the window.
 *   - windowTokens = 0 (unknown window): legacy behaviour — at most
 *     maxTurns user turns and maxChars serialized chars.
 * The most recent turn is always kept intact. Dropped material is
 * replaced by a bounded evidence digest (summarizeDroppedTurns) rather
 * than vanishing. Returns { droppedTurns, droppedItems, digestInserted }.
 */
export function compressHistory(history, { maxTurns = 6, maxChars = 48000, windowTokens = 0, budgetFraction = 0.6 } = {}) {
  const droppedItems = [];

  if (windowTokens > 0) {
    const budgetTokens = Math.floor(windowTokens * budgetFraction);
    let starts = turnStartIndices(history);
    while (starts.length > 1 && estimateHistoryTokens(history) > budgetTokens) {
      const end = starts[1];
      droppedItems.push(...history.splice(0, end));
      starts = turnStartIndices(history);
    }
  } else {
    let starts = turnStartIndices(history);
    if (starts.length > maxTurns) {
      const cut = starts[starts.length - maxTurns];
      droppedItems.push(...history.splice(0, cut));
    }
    while (history.length > 1 && historyTextChars(history) > maxChars) {
      const nextUser = history.findIndex((item, i) => i > 0 && item.role === "user");
      if (nextUser < 0) break; // keep the active turn intact
      droppedItems.push(...history.splice(0, nextUser));
    }
  }

  let digestInserted = false;
  if (droppedItems.length) {
    const digest = summarizeDroppedTurns(droppedItems);
    if (digest) {
      history.unshift({ role: "user", text: digest });
      digestInserted = true;
    }
  }
  if (history.length && history[0].role !== "user") {
    history.unshift({ role: "user", text: "(Earlier conversation was trimmed to reduce prompt size.)" });
    digestInserted = true;
  }

  return { droppedTurns: droppedItems.length ? turnStartIndices(droppedItems).length : 0, droppedItems: droppedItems.length, digestInserted };
}

/**
 * Truncate a tool result for the model without losing its errors: keep
 * the head, note the omission size, and preserve up to 5 ERROR lines from
 * the omitted tail (errors are exactly what the model needs to adapt).
 */
export function truncateToolResult(text, maxChars = 10000) {
  const value = String(text ?? "");
  if (value.length <= maxChars) return value;

  const headChars = Math.floor(maxChars * 0.6);
  const head = value.slice(0, headChars);
  const omittedCount = value.length - headChars;
  const preservedErrors = [];
  for (const line of value.slice(headChars).split("\n")) {
    if (line.startsWith("ERROR") || line.includes("ERROR:")) {
      preservedErrors.push(firstLine(line, 200));
      if (preservedErrors.length >= 5) break;
    }
  }

  let result = head + `\n... [truncated ${omittedCount} chars]`;
  if (preservedErrors.length) {
    result += `\n[preserved errors from the truncated output]\n${preservedErrors.join("\n")}`;
  }
  return result;
}

/**
 * Trim ranked intel dossiers to an estimated-token budget, keeping the
 * highest-ranked first. Always keeps at least one dossier when any exist
 * (an over-budget top hit beats an empty pack). Estimates are JSON-size
 * based and labelled as estimates by callers.
 */
export function budgetDossiers(dossiers, { maxEstimatedTokens = 0 } = {}) {
  const list = Array.isArray(dossiers) ? dossiers : [];
  if (!(maxEstimatedTokens > 0) || !list.length) {
    return { dossiers: list, keptCount: list.length, omittedCount: 0, estimatedTokens: list.reduce((s, d) => s + estimateTokens(JSON.stringify(d)), 0) };
  }
  const kept = [];
  let estimatedTokens = 0;
  for (const dossier of list) {
    const cost = estimateTokens(JSON.stringify(dossier));
    if (kept.length && estimatedTokens + cost > maxEstimatedTokens) break;
    kept.push(dossier);
    estimatedTokens += cost;
  }
  return { dossiers: kept, keptCount: kept.length, omittedCount: list.length - kept.length, estimatedTokens };
}

/**
 * Assemble the token-dashboard report. Inputs separate provider-REPORTED
 * usage (actuals, summed by the agent/session from adapter responses)
 * from ESTIMATES (history size heuristic). Cost is null unless a pricing
 * entry exists — pricing is never invented. The window is null unless
 * known (user config or provider-reported discovery).
 */
export function buildUsageReport({
  providerId = null,
  model = null,
  routeReason = null,
  actualUsage = null,
  estimatedHistoryTokens = 0,
  contextWindowTokens = null,
  estimatedCostUsd = null,
  memory = null,
} = {}) {
  const windowTokens = typeof contextWindowTokens === "number" && contextWindowTokens > 0 ? contextWindowTokens : null;
  return {
    providerId,
    model,
    routeReason,
    actual: {
      inputTokens: actualUsage?.input_tokens || 0,
      outputTokens: actualUsage?.output_tokens || 0,
      cachedTokens: typeof actualUsage?.cached_tokens === "number" ? actualUsage.cached_tokens : null,
      source: "provider-reported",
    },
    estimated: {
      historyTokens: estimatedHistoryTokens || 0,
      basis: "chars/4 estimate — not provider-reported",
    },
    context: {
      windowTokens,
      utilizationPct: windowTokens ? Math.round((estimatedHistoryTokens / windowTokens) * 1000) / 10 : null,
    },
    cost: {
      estimatedUsd: typeof estimatedCostUsd === "number" ? estimatedCostUsd : null,
      source: typeof estimatedCostUsd === "number" ? "config pricing table (estimate)" : "unknown — no pricing data for this model",
    },
    memory: memory || null,
  };
}

// Human-readable dashboard rendering (tool output / status surfaces).
export function renderUsageReport(report) {
  const lines = [];
  lines.push(
    `route: ${report.providerId || "none"}${report.model ? `:${report.model}` : ""}${report.routeReason ? ` (${report.routeReason})` : ""}`
  );
  const cached = report.actual.cachedTokens != null && report.actual.cachedTokens > 0 ? ` · cached ${report.actual.cachedTokens.toLocaleString()}` : "";
  lines.push(
    `usage (provider-reported): ↑${report.actual.inputTokens.toLocaleString()} input · ↓${report.actual.outputTokens.toLocaleString()} output tokens${cached}`
  );
  lines.push(`history size: ~${report.estimated.historyTokens.toLocaleString()} tokens (estimate: ${report.estimated.basis})`);
  if (report.context.windowTokens) {
    lines.push(`context window: ${report.context.windowTokens.toLocaleString()} tokens · utilization ~${report.context.utilizationPct}% (estimate-based)`);
  } else {
    lines.push("context window: unknown (set contextWindowTokens, or run `shipdock providers --models <provider>` where the provider reports it)");
  }
  lines.push(
    report.cost.estimatedUsd != null
      ? `estimated cost: $${report.cost.estimatedUsd.toFixed(4)} (${report.cost.source})`
      : `estimated cost: unavailable (${report.cost.source})`
  );
  if (report.memory) {
    lines.push(
      `persistent memory: objective "${String(report.memory.objective || "").slice(0, 80)}" · ${report.memory.changedFiles ?? 0} changed file(s) · ${report.memory.problems ?? 0} recorded problem(s)`
    );
  }
  return lines.join("\n");
}
