// Phase 4 Milestone D: tool execution engine — validation, risk-gated
// approval, timeouts, transient-only read retries, safe parallelism,
// per-turn limits, and cancellation. The agent loop's conversation-level
// behaviour (decline strings, repeat guards) is covered in agent.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeToolCalls,
  validateToolArgs,
  classifyToolRisk,
  isParallelSafeTool,
  toolPolicyFor,
} from "../src/toolrun.js";

function fakeTool(name, execute, extra = {}) {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: { ...(extra.properties || {}) }, additionalProperties: false },
    execute,
    ...extra,
  };
}

const call = (name, input = {}) => ({ id: `${name}-${Math.random().toString(36).slice(2, 8)}`, name, input });

function run(calls, tools, { timeoutMs = 1000, maxCalls = 24, hooks = {} } = {}) {
  const toolsByName = new Map(tools.map((t) => [t.name, t]));
  return executeToolCalls(calls, {
    toolsByName,
    baseCtx: { cfg: {}, history: [], iter: 1 },
    policy: toolPolicyFor({ toolTimeoutMs: timeoutMs, maxToolCallsPerTurn: maxCalls }),
    ...hooks,
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- validation

test("validation: required/types/enum/unknown keys, pass-through without schema", () => {
  const tool = fakeTool("demo", async () => "ok", {
    properties: { path: { type: "string" }, count: { type: "integer" }, mode: { type: "string", enum: ["a", "b"] } },
  });
  // rebuild schema with required (fakeTool defaults additionalProperties:false)
  tool.inputSchema.required = ["path"];
  assert.equal(validateToolArgs(tool, { path: "x.lua", count: 2, mode: "a" }).ok, true);
  assert.match(validateToolArgs(tool, { count: 2 }).error, /missing required argument "path"/);
  assert.match(validateToolArgs(tool, { path: 5 }).error, /must be a string/);
  assert.match(validateToolArgs(tool, { path: "x", count: 1.5 }).error, /must be an integer/);
  assert.match(validateToolArgs(tool, { path: "x", mode: "zzz" }).error, /must be one of: a, b/);
  assert.match(validateToolArgs(tool, { path: "x", surprise: 1 }).error, /unknown argument/);
  assert.match(validateToolArgs(tool, "not-an-object").error, /must be a JSON object/);
  assert.equal(validateToolArgs({ name: "noschema" }, { anything: true }).ok, true, "no schema -> pass through");
});

test("validation failure returns an invalid result and never executes", async () => {
  let executed = 0;
  const tool = fakeTool("project_read", async () => {
    executed++;
    return "ran";
  }, { properties: { path: { type: "string" } } });
  tool.inputSchema.required = ["path"];
  const [result] = await run([call("project_read", {})], [tool]);
  assert.equal(result.status, "invalid");
  assert.match(result.resultStr, /invalid arguments for project_read: missing required argument "path"/);
  assert.equal(executed, 0);
});

// ------------------------------------------------------------------- safety

test("safety: publish-shaped tools always ask (destructive), even unflagged", async () => {
  let executed = 0;
  const seen = [];
  const tool = fakeTool("publish_place", async () => {
    executed++;
    return "published";
  }, { properties: { path: { type: "string" } } });
  const approve = async (name, args, opts) => {
    seen.push(opts);
    return false; // user declines
  };
  const [declined] = await run([call("publish_place", { path: "game.rbxl" })], [tool], { hooks: { approve } });
  assert.equal(declined.status, "declined");
  assert.equal(executed, 0);
  assert.equal(seen[0].destructive, true, "approval asked as destructive (yolo must not bypass)");

  const [ok] = await run([call("publish_place", { path: "game.rbxl" })], [tool], { hooks: { approve: async () => true } });
  assert.equal(ok.status, "ok");
  assert.equal(executed, 1);
});

test("safety: broad-target writes are destructive; normal writes are not approval-gated by D", async () => {
  const seen = [];
  const write = fakeTool("project_write", async () => "written", { properties: { path: { type: "string" } } });
  const approve = async (name, args, opts) => {
    seen.push(opts);
    return true;
  };
  const [broad] = await run([call("project_write", { path: "." })], [write], { hooks: { approve } });
  assert.equal(broad.status, "ok");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].destructive, true);

  seen.length = 0;
  const [normal] = await run([call("project_write", { path: "src/Main.lua" })], [write], { hooks: { approve } });
  assert.equal(normal.status, "ok");
  assert.equal(seen.length, 0, "ordinary write without requiresApproval does not prompt");
});

test("risk classification: publish/delete destructive, reads read, writes write", async () => {
  assert.equal(classifyToolRisk({ name: "publish_place" }, {}), "destructive");
  assert.equal(classifyToolRisk({ name: "forge_delete" }, {}), "destructive");
  assert.equal(classifyToolRisk({ name: "project_write" }, { path: "src/x.lua" }), "write");
  assert.equal(classifyToolRisk({ name: "project_write" }, { path: "." }), "destructive");
  assert.equal(classifyToolRisk({ name: "project_read" }, { path: "src/x.lua" }), "read");
  assert.equal(classifyToolRisk({ name: "intel_impact" }, {}), "read");
  assert.equal(isParallelSafeTool({ name: "intel_impact" }), true);
  assert.equal(isParallelSafeTool({ name: "project_write" }), false);
  assert.equal(isParallelSafeTool({ name: "forge_read" }), false, "bridge tools are never parallel by default");
  assert.equal(isParallelSafeTool({ name: "anything_custom", readOnly: true }), true, "explicit readOnly opt-in");
});

// ------------------------------------------------------------------ timeout

test("timeout: a hanging tool is bounded by the policy deadline", async () => {
  const tool = fakeTool("project_run", () => new Promise(() => {}), { properties: { command: { type: "string" } } });
  const started = Date.now();
  const [result] = await run([call("project_run", { command: "sleep 60" })], [tool], { timeoutMs: 100 });
  const elapsed = Date.now() - started;
  assert.equal(result.status, "timeout");
  assert.match(result.resultStr, /timed out after 100ms/);
  assert.ok(elapsed < 2000, `bounded (took ${elapsed}ms)`);
});

// -------------------------------------------------------------------- retry

test("retry: transient failure retries once for reads, never for writes", async () => {
  const transient = () => Object.assign(new Error("socket hang up"), { cause: { code: "ECONNRESET" } });

  let readAttempts = 0;
  const reader = fakeTool("intel_functions", async () => {
    readAttempts++;
    if (readAttempts === 1) throw transient();
    return "recovered";
  });
  const [readResult] = await run([call("intel_functions")], [reader]);
  assert.equal(readResult.status, "ok");
  assert.equal(readAttempts, 2);

  let writeAttempts = 0;
  const writer = fakeTool("project_write", async () => {
    writeAttempts++;
    throw transient();
  }, { properties: { path: { type: "string" } } });
  const [writeResult] = await run([call("project_write", { path: "src/x.lua" })], [writer]);
  assert.equal(writeResult.status, "error");
  assert.equal(writeAttempts, 1, "mutating tools are never auto-retried");
});

// ----------------------------------------------------------------- parallel

test("parallel: consecutive safe reads overlap, results keep call order", async () => {
  let active = 0;
  let maxActive = 0;
  const mk = (name) =>
    fakeTool(name, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(60);
      active--;
      return `done:${name}`;
    });
  const tools = [mk("intel_functions"), mk("intel_impact"), mk("intel_unused")];
  const results = await run(
    [call("intel_functions"), call("intel_impact"), call("intel_unused")],
    tools
  );
  assert.ok(maxActive >= 2, `reads overlapped (max concurrent ${maxActive})`);
  assert.deepEqual(results.map((r) => r.resultStr), ["done:intel_functions", "done:intel_impact", "done:intel_unused"]);
});

test("parallel: a write call is a barrier (no overlap across it)", async () => {
  const log = [];
  const reader = (name) =>
    fakeTool(name, async () => {
      log.push(`${name}:start`);
      await delay(40);
      log.push(`${name}:end`);
      return "read";
    });
  const writer = fakeTool("project_write", async () => {
    log.push("write:run");
    return "written";
  }, { properties: { path: { type: "string" } } });
  const tools = [reader("intel_functions"), writer, reader("intel_impact")];
  await run([call("intel_functions"), call("project_write", { path: "src/x.lua" }), call("intel_impact")], tools);
  const writeAt = log.indexOf("write:run");
  assert.ok(log.indexOf("intel_functions:end") < writeAt, "first read finished before the write");
  assert.ok(log.indexOf("intel_impact:start") > writeAt, "second read started after the write");
});

// ------------------------------------------------------------- limits/abort

test("limit: calls beyond the per-turn cap do not execute", async () => {
  let executed = 0;
  const tool = fakeTool("intel_functions", async () => {
    executed++;
    return "ok";
  });
  const results = await run([call("intel_functions"), call("intel_functions"), call("intel_functions")], [tool], { maxCalls: 2 });
  assert.equal(executed, 2);
  assert.equal(results[2].status, "limit");
  assert.match(results[2].resultStr, /execution limit reached/);
});

test("abort: remaining calls are marked aborted and not executed", async () => {
  let abortRequested = false;
  let executed = 0;
  const tool = fakeTool("project_write", async () => {
    executed++;
    abortRequested = true; // user hits Ctrl+C mid-batch
    return "written";
  }, { properties: { path: { type: "string" } } });
  const hooks = { shouldAbort: () => abortRequested };
  const results = await run(
    [call("project_write", { path: "a.lua" }), call("project_write", { path: "b.lua" }), call("project_write", { path: "c.lua" })],
    [tool],
    { hooks }
  );
  assert.equal(results[0].status, "ok");
  assert.equal(results[1].status, "aborted");
  assert.equal(results[2].status, "aborted");
  assert.equal(executed, 1);
});

test("unknown tool: exact legacy error string preserved", async () => {
  const [result] = await run([call("nope_tool")], []);
  assert.equal(result.status, "unknown");
  assert.equal(result.resultStr, "ERROR: unknown tool 'nope_tool'. Do not call it again.");
});
