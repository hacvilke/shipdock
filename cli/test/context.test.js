// Phase 4 Milestone C: intelligent context & token management.
// Estimation honesty, evidence-preserving compression, error-aware
// truncation, intel-pack budgeting, persistent memory, usage reporting.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  estimateTokens,
  estimateHistoryTokens,
  truncateToolResult,
  compressHistory,
  summarizeDroppedTurns,
  budgetDossiers,
  buildUsageReport,
  renderUsageReport,
} from "../src/context.js";
import { loadMemory, recordTurnMemory, renderMemorySummary, memoryStats, memoryFilePath } from "../src/memory.js";

test("estimation: chars/4 heuristic, labelled by construction", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("a".repeat(400)), 100);
  const history = [
    { role: "user", text: "x".repeat(40) },
    { role: "assistant", text: "y".repeat(80), calls: [{ id: "1", name: "t", args: {} }] },
    { role: "tool", id: "1", name: "t", result: "z".repeat(40) },
    { role: "tool", id: "1", name: "t", result: "", image: { base64: "AAAA", mediaType: "image/png" } },
  ];
  const total = estimateHistoryTokens(history);
  assert.ok(total >= 10 + 20 + 10 + 1024, `image placeholder counted, got ${total}`);
});

test("truncate: short text unchanged; long text keeps head and preserves ERROR lines", () => {
  assert.equal(truncateToolResult("short", 100), "short");
  const tail = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") + "\nERROR: the real failure detail\nmore lines after";
  const out = truncateToolResult("head\n" + tail, 200);
  assert.match(out, /\[truncated \d+ chars\]/);
  assert.match(out, /ERROR: the real failure detail/, "error beyond the head survives truncation");
  assert.match(out, /preserved errors/);
});

test("compression (legacy path): keeps last 6 turns, digest preserves objectives/errors/tools", () => {
  const history = [];
  for (let i = 0; i < 8; i++) {
    history.push({ role: "user", text: `objective-${i}` });
    history.push({ role: "assistant", text: `reply-${i}`, calls: [{ id: `c${i}`, name: "project_read", args: { path: "a.lua" } }] });
    history.push({ role: "tool", id: `c${i}`, name: "project_read", result: i === 1 ? "ERROR: file not found" : "ok" });
  }
  const info = compressHistory(history, {});
  assert.ok(info.droppedTurns >= 2, `dropped turns reported (${info.droppedTurns})`);
  assert.ok(history.some((m) => m.text === "objective-2"), "turn-2 kept (legacy contract)");
  assert.ok(!history.some((m) => m.text === "objective-1"), "turn-1 dropped as item");
  const digest = history.find((m) => typeof m.text === "string" && m.text.includes("compressed to fit"));
  assert.ok(digest, "digest inserted");
  assert.match(digest.text, /ERROR: file not found/, "unresolved error preserved in digest");
  assert.match(digest.text, /objective-0/, "earliest objective preserved in digest");
  assert.match(digest.text, /project_read/, "tool usage preserved in digest");
  assert.equal(history[history.length - 1].role, "tool", "active turn intact at the tail");
});

test("compression (window path): fits estimated budget, active turn intact", () => {
  const fat = "x".repeat(4000);
  const history = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: "user", text: `ask-${i} ${fat}` });
    history.push({ role: "assistant", text: `answer-${i} ${fat}` });
  }
  // window 2000 tokens, budget 60% = 1200 estimated tokens
  const info = compressHistory(history, { windowTokens: 2000 });
  const estimated = estimateHistoryTokens(history);
  assert.ok(info.droppedTurns > 0);
  assert.ok(estimated <= 1200 + 1300, `history compressed near budget (est ${estimated}; digest+last turn allowance)`);
  assert.ok(history.some((m) => typeof m.text === "string" && m.text.startsWith("ask-5")), "most recent turn kept");
  assert.ok(!history.some((m) => typeof m.text === "string" && m.text.startsWith("ask-0 ") && m.text.length > 100), "oldest fat turn dropped");
});

test("summarizeDroppedTurns: empty evidence -> empty digest", () => {
  assert.equal(summarizeDroppedTurns([]), "");
  assert.equal(summarizeDroppedTurns([{ role: "user", text: "" }]), "");
});

test("budgetDossiers: keeps highest-ranked within budget, always at least one", () => {
  const mk = (name, size) => ({ score: 1, dossier: { path: name, blob: "x".repeat(size) } });
  const dossiers = [mk("a.lua", 400), mk("b.lua", 4000), mk("c.lua", 400)];
  const tight = budgetDossiers(dossiers, { maxEstimatedTokens: 10 });
  assert.equal(tight.keptCount, 1, "top hit kept even when it alone exceeds the budget");
  assert.equal(tight.omittedCount, 2);
  const roomy = budgetDossiers(dossiers, { maxEstimatedTokens: 100000 });
  assert.equal(roomy.keptCount, 3);
  const none = budgetDossiers(dossiers, { maxEstimatedTokens: 0 });
  assert.equal(none.keptCount, 3, "no budget configured -> no trimming");
});

test("usage report: actuals vs estimates labelled, unknown stays unknown", () => {
  const report = buildUsageReport({
    providerId: "gemini",
    model: "gemini-2.5-flash",
    routeReason: "auto (free tiers first)",
    actualUsage: { input_tokens: 1000, output_tokens: 250, cached_tokens: 400 },
    estimatedHistoryTokens: 500,
    contextWindowTokens: 1000000,
    estimatedCostUsd: null,
    memory: { objective: "fix shop", changedFiles: 3, problems: 1 },
  });
  assert.equal(report.actual.source, "provider-reported");
  assert.equal(report.actual.cachedTokens, 400);
  assert.equal(report.context.utilizationPct, 0.1);
  assert.equal(report.cost.estimatedUsd, null, "no pricing data -> null, never invented");
  const rendered = renderUsageReport(report);
  assert.match(rendered, /provider-reported/);
  assert.match(rendered, /estimate/);
  assert.match(rendered, /cached 400/);
  assert.match(rendered, /unavailable/);

  const unknown = buildUsageReport({ providerId: "local", model: "llama3", actualUsage: { input_tokens: 5, output_tokens: 5 } });
  assert.equal(unknown.context.windowTokens, null);
  assert.equal(unknown.context.utilizationPct, null);
  assert.equal(unknown.actual.cachedTokens, null, "absent cached reporting stays null, not 0-invented");
});

test("memory: record -> persist -> load round-trip with classification", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sd-mem-"));
  const memory = recordTurnMemory(root, {
    objective: "Fix the shop purchase flow",
    assistantText: "Found the handler in ShopServer.",
    calls: [
      { name: "project_read", args: { path: "src/ShopServer.lua" }, result: "source...", ok: true },
      { name: "project_edit", args: { path: "src/ShopServer.lua" }, result: "edited", ok: true },
      { name: "place_lint", args: { path: "game.rbxl" }, result: "ERROR: validation failed at ShopServer", ok: false },
    ],
  });
  assert.equal(memory.objective, "Fix the shop purchase flow");
  assert.deepEqual(memory.changedFiles, ["src/ShopServer.lua"]);
  // place_lint is a read-class tool: its target counts as inspected.
  assert.deepEqual(memory.inspectedFiles, ["src/ShopServer.lua", "game.rbxl"]);
  assert.equal(memory.problems.length, 1);
  assert.match(memory.problems[0], /validation failed/);
  assert.ok(memory.lastSuccessfulOperation.startsWith("project_edit"), "last success is the edit (lint failed after)");

  const loaded = loadMemory(root);
  assert.deepEqual(loaded.changedFiles, memory.changedFiles);
  assert.ok(fs.existsSync(memoryFilePath(root)));
  const stats = memoryStats(loaded);
  assert.equal(stats.changedFiles, 1);
  assert.equal(stats.problems, 1);
});

test("memory: summary is bounded and leads with objective + problems", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sd-mem-"));
  const calls = [];
  for (let i = 0; i < 30; i++) {
    calls.push({ name: "project_read", args: { path: `src/File${i}.lua` }, result: "ok", ok: true });
  }
  calls.push({ name: "project_edit", args: { path: "src/Broken.lua" }, result: `ERROR: ${"detail ".repeat(60)}`, ok: false });
  recordTurnMemory(root, { objective: "Big refactor", assistantText: "note ".repeat(50), calls });
  const summary = renderMemorySummary(loadMemory(root), { maxEstimatedTokens: 200 });
  assert.ok(estimateTokens(summary) <= 260, `summary bounded (est ${estimateTokens(summary)})`);
  assert.match(summary, /^Objective: Big refactor/);
  assert.match(summary, /Unresolved problems:/);
  assert.match(summary, /ERROR:/);
});

test("memory: corrupt file loads as null (never throws)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sd-mem-"));
  fs.mkdirSync(path.join(root, ".shipdock", "memory"), { recursive: true });
  fs.writeFileSync(memoryFilePath(root), "{not json");
  assert.equal(loadMemory(root), null);
  assert.equal(loadMemory(path.join(root, "does-not-exist")), null);
});

test("tools: context_dashboard + memory_recall execute with a fake agent ctx", async () => {
  const { contextTools } = await import("../src/tools/context.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sd-ctx-tools-"));
  recordTurnMemory(root, { objective: "Ship the obby", calls: [{ name: "project_write", args: { path: "src/Main.lua" }, result: "ok", ok: true }] });
  const tools = contextTools({ cwd: root });
  const dashboard = tools.find((t) => t.name === "context_dashboard");
  const recall = tools.find((t) => t.name === "memory_recall");
  assert.ok(dashboard && recall);

  const out = await dashboard.execute({}, {
    cfg: { provider: "auto", geminiKey: "k", _activeModel: "gemini-2.5-flash", _usageTotals: { input_tokens: 120, output_tokens: 30, cached_tokens: 0 } },
    history: [{ role: "user", text: "hello ".repeat(20) }],
  });
  assert.match(out, /provider-reported/);
  assert.match(out, /gemini/);
  assert.match(out, /persistent memory:/);
  const recalled = await recall.execute({}, {});
  assert.match(recalled, /Ship the obby/);
  assert.match(recalled, /src\/Main\.lua/);
});

test("session: usageReport is null-safe with an empty cfg", async () => {
  const { Session } = await import("../src/session.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sd-ctx-session-"));
  const session = new Session({ cfg: {}, cwd: root, bridgeServer: null, luauAnalyzePath: null, ui: {} });
  const report = session.usageReport();
  assert.equal(report.providerId, "auto");
  assert.equal(report.context.windowTokens, null);
  assert.equal(report.actual.inputTokens, 0);
});
