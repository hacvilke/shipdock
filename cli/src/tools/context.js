// Context & memory tools (Phase 4, Milestone C) — read-only views over
// the token dashboard and the persistent project memory. Both tools are
// honest about provenance: provider-reported usage is labelled actual,
// everything heuristic is labelled an estimate, and an unknown context
// window is shown as unknown (never guessed).
import { resolveRoute } from "../providers/index.js";
import { estimateCost } from "../config.js";
import { buildUsageReport, renderUsageReport, estimateHistoryTokens } from "../context.js";
import { loadMemory, renderMemorySummary, memoryStats } from "../memory.js";

// Known context window for the dashboard: explicit config wins, then a
// provider-reported window cached from model discovery.
function knownContextWindow(cfg, model) {
  if (cfg.contextWindowTokens > 0) return cfg.contextWindowTokens;
  const byModel = cfg.modelContextLengths || {};
  return (model && byModel[model]) || null;
}

export function contextTools({ cwd }) {
  return [
    {
      name: "context_dashboard",
      description:
        "Token/context dashboard for this session: active provider+model+route reason, provider-reported input/output/cached tokens, estimated current history size (labelled estimate), context-window utilization when the window is known, estimated cost from the config pricing table (null when unknown — never invented), and persistent-memory stats. Call when the user asks about usage, cost, or context limits.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_args, ctx) => {
        const cfg = (ctx && ctx.cfg) || {};
        const history = (ctx && ctx.history) || [];
        const route = resolveRoute(cfg);
        const actualUsage = cfg._usageTotals || null;
        const costEstimate = actualUsage ? estimateCost(cfg, actualUsage) : null;
        const report = buildUsageReport({
          providerId: route ? route.providerId : cfg.provider || "auto",
          model: route ? route.model : cfg._activeModel || null,
          routeReason: route ? route.reason : null,
          actualUsage,
          estimatedHistoryTokens: estimateHistoryTokens(history),
          contextWindowTokens: knownContextWindow(cfg, route ? route.model : cfg._activeModel),
          estimatedCostUsd: costEstimate && costEstimate.cost != null ? costEstimate.cost : null,
          memory: memoryStats(loadMemory(cwd)),
        });
        return renderUsageReport(report);
      },
    },
    {
      name: "memory_recall",
      description:
        "Show the bounded persistent-memory summary for this project (objective, unresolved problems, changed/inspected files, findings, last successful operation) recorded from earlier sessions. This is the resume view — earlier conversations are deliberately NOT resent. Read-only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const memory = loadMemory(cwd);
        if (!memory) {
          return "No persistent memory recorded yet for this project. It is written automatically after each completed turn (objective, files touched, problems, last successful operation) to .shipdock/memory/session.json.";
        }
        return renderMemorySummary(memory) || "Persistent memory exists but is empty.";
      },
    },
  ];
}
