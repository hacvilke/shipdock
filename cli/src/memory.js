// Persistent development memory (Phase 4, Milestone C).
//
// One bounded journal per project at .shipdock/memory/session.json,
// recording what an interrupted session was doing so the next session can
// resume from a compact summary instead of resending the whole
// conversation. Stored: objective, files inspected/changed, findings,
// unresolved problems, last successful operation, and per-tool activity
// (with a short head of each tool's last result).
//
// Design rules:
//   - bounded lists everywhere (recency wins) — memory stays small;
//   - writes are atomic (tmp + rename) and best-effort: memory failures
//     must never break the chat loop;
//   - corrupt/missing files load as null, never throw;
//   - renderMemorySummary is token-bounded for prompt injection.
import fs from "node:fs";
import path from "node:path";
import { estimateTokens } from "./context.js";

const MEMORY_DIR_PARTS = [".shipdock", "memory"];
const MEMORY_FILE = "session.json";
const MAX_INSPECTED = 40;
const MAX_CHANGED = 40;
const MAX_FINDINGS = 20;
const MAX_PROBLEMS = 20;

const WRITE_TOOL_PATTERN = /write|edit|create|delete|apply|merge|publish|scaffold/i;
const READ_TOOL_PATTERN = /read|inspect|search|tree|context|dossier|impact|functions|list|show|diff|lint|analyze|query|recall|dashboard|note/i;

export function memoryFilePath(root) {
  return path.join(root, ...MEMORY_DIR_PARTS, MEMORY_FILE);
}

export function loadMemory(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(memoryFilePath(root), "utf8"));
    if (!parsed || parsed.version !== 1 || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function emptyMemory() {
  return {
    version: 1,
    objective: "",
    plan: [],
    inspectedFiles: [],
    changedFiles: [],
    findings: [],
    problems: [],
    lastSuccessfulOperation: null,
    toolActivity: {},
    updatedAt: null,
  };
}

function pushBounded(list, value, max) {
  if (!value) return;
  const existing = list.indexOf(value);
  if (existing >= 0) list.splice(existing, 1);
  list.push(value);
  while (list.length > max) list.shift();
}

function targetOf(args) {
  if (!args || typeof args !== "object") return null;
  const raw = args.path || args.file || args.place || args.script || null;
  return typeof raw === "string" && raw ? raw : null;
}

/**
 * Record one completed turn. `calls`: [{ name, args, result, ok }] in
 * execution order. Returns the updated memory object (also persisted,
 * atomically). Throws only on genuine IO failure — callers wrap it.
 */
export function recordTurnMemory(root, { objective = "", assistantText = "", calls = [], now = new Date() } = {}) {
  const memory = loadMemory(root) || emptyMemory();

  if (objective) memory.objective = String(objective).slice(0, 300);
  if (assistantText) {
    const finding = String(assistantText).split("\n")[0].trim().slice(0, 200);
    if (finding) pushBounded(memory.findings, finding, MAX_FINDINGS);
  }

  for (const call of calls) {
    const target = targetOf(call.args);
    if (target && WRITE_TOOL_PATTERN.test(call.name)) {
      pushBounded(memory.changedFiles, target, MAX_CHANGED);
    } else if (target && READ_TOOL_PATTERN.test(call.name)) {
      pushBounded(memory.inspectedFiles, target, MAX_INSPECTED);
    }

    const activity = memory.toolActivity[call.name] || { count: 0, lastOk: null, lastResultHead: "" };
    activity.count += 1;
    activity.lastOk = Boolean(call.ok);
    activity.lastResultHead = String(call.result || "").split("\n")[0].slice(0, 120);
    memory.toolActivity[call.name] = activity;

    if (call.ok) {
      memory.lastSuccessfulOperation = `${call.name}${target ? ` (${target})` : ""} @ ${now.toISOString()}`;
    } else {
      const problem = String(call.result || "").split("\n")[0].trim().slice(0, 200);
      if (problem) pushBounded(memory.problems, problem, MAX_PROBLEMS);
    }
  }

  memory.updatedAt = now.toISOString();
  memory.plan = Array.isArray(memory.plan) ? memory.plan.slice(-20) : [];

  const dir = path.join(root, ...MEMORY_DIR_PARTS);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `${MEMORY_FILE}.tmp-${process.pid}`);
  fs.writeFileSync(tmpPath, JSON.stringify(memory, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, memoryFilePath(root));
  return memory;
}

/**
 * Bounded, prompt-safe resume summary. Problems and the objective lead
 * (they decide what "resume" must not lose); file lists are recency-
 * trimmed to the token cap. Returns "" for empty memory.
 */
export function renderMemorySummary(memory, { maxEstimatedTokens = 900 } = {}) {
  if (!memory) return "";
  const lines = [];
  if (memory.objective) lines.push(`Objective: ${memory.objective}`);
  if (memory.problems && memory.problems.length) {
    lines.push("Unresolved problems:");
    for (const problem of memory.problems.slice(-6)) lines.push(`  - ${problem}`);
  }
  if (memory.lastSuccessfulOperation) lines.push(`Last successful operation: ${memory.lastSuccessfulOperation}`);
  if (memory.changedFiles && memory.changedFiles.length) {
    lines.push(`Changed files (${memory.changedFiles.length}): ${memory.changedFiles.slice(-12).join(", ")}`);
  }
  if (memory.inspectedFiles && memory.inspectedFiles.length) {
    lines.push(`Inspected files (${memory.inspectedFiles.length}): ${memory.inspectedFiles.slice(-12).join(", ")}`);
  }
  if (memory.findings && memory.findings.length) {
    lines.push("Recent findings:");
    for (const finding of memory.findings.slice(-4)) lines.push(`  - ${finding}`);
  }
  const activity = Object.entries(memory.toolActivity || {})
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8)
    .map(([name, info]) => `${name}×${info.count}`)
    .join(", ");
  if (activity) lines.push(`Tool activity: ${activity}`);

  let text = lines.join("\n");
  const maxChars = Math.max(200, maxEstimatedTokens * 4);
  if (text.length > maxChars) text = text.slice(0, maxChars) + "\n… (memory summary truncated to fit the context budget)";
  return text;
}

export function memoryStats(memory) {
  if (!memory) return null;
  return {
    objective: memory.objective || "",
    changedFiles: (memory.changedFiles || []).length,
    inspectedFiles: (memory.inspectedFiles || []).length,
    problems: (memory.problems || []).length,
    findings: (memory.findings || []).length,
    updatedAt: memory.updatedAt || null,
    estimatedTokens: estimateTokens(renderMemorySummary(memory)),
  };
}
