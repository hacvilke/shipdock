// Advanced tool execution engine (Phase 4, Milestone D).
//
// Policy layer between the agent loop and the Phase 1–3 tools. The agent
// owns conversation state (history, repeat guards, truncation, notices);
// this module owns EXECUTION policy for one model turn's tool calls:
//
//   - Argument validation against each tool's declared JSON schema
//     (shallow: required fields, primitive types, enums, unknown keys
//     when additionalProperties is false). Failures return as tool
//     ERROR results the model can correct — never crashes.
//   - Risk classification: read / write / destructive. Destructive
//     (publish, delete-shaped tools, whole-project targets) ALWAYS goes
//     through approval — even under approve=yolo — so the model can
//     never silently publish, delete broadly, or replace infrastructure.
//   - Timeouts: every call races its own deadline (default 120s,
//     cfg.toolTimeoutMs). Tools receive an AbortSignal; signal-ignoring
//     tools are still bounded by the race (their late result is dropped).
//   - Retries: exactly one retry, read-class tools only, transient
//     failures only (network-ish thrown errors). Mutating tools are
//     never auto-retried (double-apply risk).
//   - Controlled parallelism: consecutive parallel-safe READ calls run
//     concurrently (results keep call order); anything else is a barrier
//     and runs sequentially in order. Parallel-safety is an explicit
//     allowlist (below) plus a tool's own `readOnly: true` declaration —
//     bridge `forge_*` tools are never parallel by default because some
//     (forge_run, forge_write) mutate live Studio state.
//   - Limits: cfg.maxToolCallsPerTurn caps executions per turn; excess
//     calls return an ERROR result instead of running.
//   - Cancellation: the caller's AbortSignal is checked before every
//     call and forwarded into tool ctx; unexecuted remainders report
//     status "aborted" and the agent stops the turn.
//
// Result contract (aligned with the input calls, order preserved):
//   { call, tool|null, status, resultStr, image? }
//   status: "ok" | "error" | "invalid" | "declined" | "unknown" |
//           "timeout" | "limit" | "aborted"

export const DEFAULT_TOOL_TIMEOUT_MS = 120000;
export const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 24;
const TRANSIENT_RETRY_DELAY_MS = 250;

const DECLINE_MESSAGE =
  "ERROR: user declined to run this tool. Choose a different approach or ask the user what they want.";

// Resolve execution policy from config (with documented defaults).
export function toolPolicyFor(cfg = {}) {
  return {
    timeoutMs: cfg.toolTimeoutMs > 0 ? cfg.toolTimeoutMs : DEFAULT_TOOL_TIMEOUT_MS,
    maxCallsPerTurn: cfg.maxToolCallsPerTurn > 0 ? cfg.maxToolCallsPerTurn : DEFAULT_MAX_TOOL_CALLS_PER_TURN,
    maxTransientRetries: 1,
  };
}

// ---------------------------------------------------------------- validation

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateValue(key, value, subschema) {
  if (!subschema || typeof subschema !== "object") return null;
  if (Array.isArray(subschema.enum) && !subschema.enum.includes(value)) {
    const allowed = subschema.enum.slice(0, 8).join(", ");
    return `argument "${key}" must be one of: ${allowed}`;
  }
  switch (subschema.type) {
    case "string":
      return typeof value === "string" ? null : `argument "${key}" must be a string`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `argument "${key}" must be a number`;
    case "integer":
      return Number.isInteger(value) ? null : `argument "${key}" must be an integer`;
    case "boolean":
      return typeof value === "boolean" ? null : `argument "${key}" must be a boolean`;
    case "array":
      return Array.isArray(value) ? null : `argument "${key}" must be an array`;
    case "object":
      return isPlainObject(value) ? null : `argument "${key}" must be an object`;
    default:
      return null; // untyped/unknown schema shapes pass through
  }
}

/**
 * Shallow-validate args against a tool's declared schema.
 * Returns { ok: true } or { ok: false, error } with a model-correctable
 * message. Tools without a usable object schema pass through untouched
 * (their own runtime checks still apply).
 */
export function validateToolArgs(tool, args) {
  const schema = tool ? tool.inputSchema || tool.input_schema : null;
  if (!schema || typeof schema !== "object") return { ok: true };
  if (!isPlainObject(args)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : null;
  const hasObjectShape = schema.type === "object" || properties || Array.isArray(schema.required);
  if (!hasObjectShape) return { ok: true };

  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (args[key] === undefined) {
        return { ok: false, error: `missing required argument "${key}"` };
      }
    }
  }
  if (properties) {
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined) continue;
      const problem = validateValue(key, value, properties[key]);
      if (problem) return { ok: false, error: problem };
    }
    if (schema.additionalProperties === false) {
      const unknown = Object.keys(args).filter((key) => !(key in properties));
      if (unknown.length) {
        return { ok: false, error: `unknown argument(s): ${unknown.slice(0, 6).join(", ")} (allowed: ${Object.keys(properties).slice(0, 10).join(", ")})` };
      }
    }
  }
  return { ok: true };
}

// ------------------------------------------------------------- risk & safety

const DESTRUCTIVE_NAME_PATTERN = /publish|delete|remove|destroy/i;
const WRITE_NAME_PATTERN = /write|edit|create|apply|merge|sync|run|import|scaffold|update/i;
const BROAD_TARGETS = new Set([".", "*", "~", "/", "/*"]);

// Tools whose execution is read-only by construction (see module header).
// Name-based allowlist, deliberately conservative: anything not listed
// runs sequentially. A tool may also self-declare `readOnly: true`.
const PARALLEL_SAFE_NAMES = new Set([
  "place_inspect",
  "place_read",
  "place_tree",
  "place_diff",
  "place_lint",
  "place_query_context",
  "project_read",
  "project_tree",
  "project_search",
  "studio_sync_plan",
  "studio_sync_status",
  "txn_list",
  "txn_show",
  "task_list",
  "task_resume",
  "task_report",
  "profile_store_audit",
  "context_dashboard",
  "memory_recall",
  "web_search",
  "url_fetch",
  "luau_analyze",
  "physics_audit",
  "roblox_game_by_place",
  "roblox_game_lookup",
  "roblox_user_lookup",
  "shipdock_status",
  "shipdock_games",
]);
const PARALLEL_SAFE_PREFIXES = ["intel_"];

export function isParallelSafeTool(tool) {
  if (!tool || tool.requiresApproval) return false;
  if (tool.readOnly === true) return true;
  return PARALLEL_SAFE_NAMES.has(tool.name) || PARALLEL_SAFE_PREFIXES.some((prefix) => tool.name.startsWith(prefix));
}

function targetOf(args) {
  if (!args || typeof args !== "object") return null;
  const raw = args.path || args.file || args.target || null;
  return typeof raw === "string" && raw ? raw : null;
}

/**
 * Classify a call: "destructive" (always confirm, even under yolo),
 * "write" (normal tool approval rules), or "read".
 */
export function classifyToolRisk(tool, args) {
  if (!tool) return "write";
  if (DESTRUCTIVE_NAME_PATTERN.test(tool.name)) return "destructive";
  // A-07: tools that declared "always confirm" (plugin command / mutating
  // http tools) are destructive-class regardless of name: yolo and
  // remembered approvals must never silently cover them.
  if (tool.alwaysConfirm === true) return "destructive";
  const target = targetOf(args);
  if (target && BROAD_TARGETS.has(target.trim()) && WRITE_NAME_PATTERN.test(tool.name)) {
    return "destructive";
  }
  if (tool.readOnly === true || isParallelSafeTool(tool)) return "read";
  return "write";
}

// ---------------------------------------------------------------- execution

function isTransientError(error) {
  const sig = `${error?.cause?.code || ""} ${error?.name || ""} ${error?.message || ""}`;
  return /UND_ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENOTFOUND|socket|429|rate.?limit/i.test(sig);
}

class ToolTimeoutError extends Error {}
class ToolAbortedError extends Error {}

// Execute one tool call under the timeout race. Resolves with the tool's
// raw return value; throws ToolTimeoutError / ToolAbortedError / the
// tool's own error.
async function executeOnce(tool, args, ctx, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let rejectOnAbort;
  const abortPromise = new Promise((_, reject) => {
    rejectOnAbort = reject;
  });
  abortPromise.catch(() => {}); // race loser must not surface as unhandled

  const onExternalAbort = () => controller.abort(ctx.signal ? ctx.signal.reason : new Error("aborted"));
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
    else ctx.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("tool timeout"));
  }, timeoutMs);
  controller.signal.addEventListener(
    "abort",
    () => rejectOnAbort(timedOut ? new ToolTimeoutError("timeout") : new ToolAbortedError("aborted")),
    { once: true }
  );

  const execution = Promise.resolve().then(() => tool.execute(args, { ...ctx, signal: controller.signal }));
  execution.catch(() => {}); // if the race times out, the late result/error is discarded quietly

  try {
    return await Promise.race([execution, abortPromise]);
  } finally {
    clearTimeout(timer);
    if (ctx.signal) ctx.signal.removeEventListener("abort", onExternalAbort);
  }
}

function rawToResult(raw) {
  if (raw && typeof raw === "object") {
    const result = { resultStr: String(raw.text ?? "") };
    if (raw.image && typeof raw.image.base64 === "string") result.image = raw.image;
    return result;
  }
  return { resultStr: String(raw ?? "") };
}

// Run a single validated, approved call (with no retry for mutating tools).
async function runValidatedCall(call, tool, args, ctx, policy) {
  const risk = classifyToolRisk(tool, args);
  const maxAttempts = risk === "read" ? 1 + policy.maxTransientRetries : 1;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const raw = await executeOnce(tool, args, ctx, policy.timeoutMs);
      return { call, tool, status: "ok", ...rawToResult(raw) };
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        return {
          call,
          tool,
          status: "timeout",
          resultStr:
            `ERROR: tool ${tool.name} timed out after ${policy.timeoutMs}ms and was cancelled. ` +
            `If it does legitimate long work, raise toolTimeoutMs in config; otherwise split the work into smaller steps.`,
        };
      }
      if (error instanceof ToolAbortedError) {
        return { call, tool, status: "aborted", resultStr: "ERROR: aborted by user." };
      }
      lastError = error;
      if (attempt < maxAttempts && isTransientError(error)) {
        await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
        continue;
      }
      return { call, tool, status: "error", resultStr: `ERROR: ${error?.message || error}` };
    }
  }
  return { call, tool, status: "error", resultStr: `ERROR: ${lastError?.message || lastError}` };
}

// Prepare one call: validate -> classify -> approve (if needed).
// Returns a result object when the call must NOT execute, else null.
async function preflightCall(call, tool, hooks) {
  const args = call.input || {};
  if (hooks.onToolStart) hooks.onToolStart(tool, args);

  const validation = validateToolArgs(tool, args);
  if (!validation.ok) {
    return {
      call,
      tool,
      status: "invalid",
      resultStr: `ERROR: invalid arguments for ${tool.name}: ${validation.error}. Fix the arguments and call again.`,
    };
  }

  const risk = classifyToolRisk(tool, args);
  const needsApproval = Boolean(tool.requiresApproval) || risk === "destructive";
  if (needsApproval) {
    const approved = hooks.approve ? await hooks.approve(tool.name, args, { destructive: risk === "destructive" }) : false;
    if (!approved) {
      return { call, tool, status: "declined", resultStr: DECLINE_MESSAGE };
    }
  }
  return null;
}

function isAbortedNow(hooks) {
  return Boolean((hooks.shouldAbort && hooks.shouldAbort()) || (hooks.signal && hooks.signal.aborted));
}

/**
 * Execute one turn's tool calls under policy. See module header for the
 * contract. `toolsByName` is a Map; `baseCtx` is the agent's tool ctx
 * ({cfg, history, iter}); hooks: { signal, shouldAbort, approve, onToolStart }.
 */
export async function executeToolCalls(calls, { toolsByName, baseCtx, signal, shouldAbort, approve, onToolStart, policy }) {
  const hooks = { signal, shouldAbort, approve, onToolStart };
  const ctx = { ...baseCtx, signal };
  const results = new Array(calls.length);
  let executedCount = 0;
  let index = 0;

  while (index < calls.length) {
    const call = calls[index];

    if (isAbortedNow(hooks)) {
      for (let rest = index; rest < calls.length; rest++) {
        results[rest] = { call: calls[rest], tool: toolsByName.get(calls[rest].name) || null, status: "aborted", resultStr: "ERROR: aborted by user." };
      }
      break;
    }

    if (executedCount >= policy.maxCallsPerTurn) {
      results[index] = {
        call,
        tool: toolsByName.get(call.name) || null,
        status: "limit",
        resultStr: `ERROR: tool execution limit reached for this turn (${policy.maxCallsPerTurn} calls). Split the work into smaller steps and continue in the next turn.`,
      };
      index++;
      continue;
    }

    const tool = toolsByName.get(call.name);
    if (!tool) {
      results[index] = { call, tool: null, status: "unknown", resultStr: `ERROR: unknown tool '${call.name}'. Do not call it again.` };
      index++;
      continue;
    }

    // Parallel batch: consecutive parallel-safe reads with no approval need.
    if (isParallelSafeTool(tool) && classifyToolRisk(tool, call.input || {}) === "read") {
      const batch = [];
      while (index + batch.length < calls.length) {
        const batchCall = calls[index + batch.length];
        const batchTool = toolsByName.get(batchCall.name);
        if (!batchTool || !isParallelSafeTool(batchTool)) break;
        if (classifyToolRisk(batchTool, batchCall.input || {}) !== "read") break;
        if (executedCount + batch.length >= policy.maxCallsPerTurn) break;
        batch.push({ call: batchCall, tool: batchTool, offset: index + batch.length });
      }
      if (batch.length > 1) {
        const batchResults = await Promise.all(
          batch.map(async ({ call: batchCall, tool: batchTool }) => {
            const blocked = await preflightCall(batchCall, batchTool, hooks);
            if (blocked) return blocked;
            return runValidatedCall(batchCall, batchTool, batchCall.input || {}, ctx, policy);
          })
        );
        batch.forEach(({ offset }, i) => {
          results[offset] = batchResults[i];
        });
        executedCount += batch.length;
        index += batch.length;
        continue;
      }
      // batch of 1 falls through to the sequential path below
    }

    const blocked = await preflightCall(call, tool, hooks);
    if (blocked) {
      results[index] = blocked;
    } else {
      results[index] = await runValidatedCall(call, tool, call.input || {}, ctx, policy);
      executedCount++;
    }
    index++;
  }

  return results;
}

