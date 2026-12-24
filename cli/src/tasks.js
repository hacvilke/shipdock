// ShipDock tasks — structured multi-step work your AI can plan, execute,
// and *verify* before claiming done. Persisted per-project in
// .shipdock/tasks.json so a task survives TUI restarts.
//
// Verification is mechanical, not vibes: `verifyTask` compares the current
// place index against the baseline captured at creation (script hashes,
// instance counts, validation errors). A task whose verification fails
// cannot be marked complete through the tools.
import fs from "node:fs";
import path from "node:path";
import { buildPlaceIndex, diffIndexes, queryContext } from "./place/index.js";
import { parsePlaceFile, validateModel } from "./place/build.js";
import { writeFileAtomicSync, quarantineCorruptFile } from "./atomic.js";

export function tasksFile(cwd) {
  return path.join(path.resolve(cwd), ".shipdock", "tasks.json");
}

export function loadTasks(cwd) {
  const file = tasksFile(cwd);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return []; // missing/unreadable: no tasks yet (unchanged)
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // Corrupt store: quarantine the bytes for manual recovery instead of
    // silently discarding history on the next save (A-03).
    quarantineCorruptFile(file);
    return [];
  }
  const list = Array.isArray(data?.tasks) ? data.tasks : [];
  return list.filter((t) => t && typeof t === "object" && !Array.isArray(t)).map(sanitizeTask);
}

// Junk hand-edited entries (missing fields, wrong types) used to crash
// consumers with TypeErrors (B-08). Coerce to the safe shape instead;
// unknown fields are preserved.
function sanitizeTask(t) {
  const items = Array.isArray(t.items)
    ? t.items
        .filter((i) => i && typeof i === "object" && !Array.isArray(i))
        .map((i) => ({ ...i, text: String(i.text ?? ""), done: Boolean(i.done) }))
    : [];
  return {
    ...t,
    id: String(t.id ?? ""),
    title: String(t.title ?? ""),
    status: typeof t.status === "string" && t.status ? t.status : "open",
    items,
  };
}

export function saveTasks(cwd, tasks) {
  writeFileAtomicSync(tasksFile(cwd), JSON.stringify({ tasks }, null, 2) + "\n");
}

function newId(tasks) {
  const n = tasks.reduce((m, t) => Math.max(m, Number(String(t.id).slice(1)) || 0), 0) + 1;
  return `t${n}`;
}

export function createTask(cwd, { title, placePath = null }) {
  const tasks = loadTasks(cwd);
  const task = {
    id: newId(tasks),
    title: String(title || "Untitled task"),
    status: "open", // open | verifying | done | failed
    items: [], // {text, status: pending|doing|done|failed, note}
    createdAt: new Date().toISOString(),
    placePath: placePath ? String(placePath) : null,
    baseline: null, // {instances, scripts:{path:hash}, validationErrors}
    verification: null, // last verifyTask result
  };
  if (task.placePath) {
    const abs = path.resolve(cwd, task.placePath);
    if (fs.existsSync(abs)) {
      const model = parsePlaceFile(abs);
      const index = buildPlaceIndex(model);
      task.baseline = {
        instances: index.counts.instances,
        scripts: Object.fromEntries(index.scripts.map((s) => [s.path, s.hash])),
        validationErrors: validateModel(model).errors,
        warnings: index.warnings.map((w) => `${w.level} ${w.path}: ${w.message}`),
      };
    }
  }
  tasks.push(task);
  saveTasks(cwd, tasks);
  return task;
}

export function getTask(cwd, id) {
  return loadTasks(cwd).find((t) => t.id === id) || null;
}

export function updateTaskItem(cwd, id, { itemIndex = null, text = null, status = null, note = null } = {}) {
  const tasks = loadTasks(cwd);
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new Error(`no such task: ${id}`);
  if (text !== null && itemIndex === null) {
    task.items.push({ text: String(text), status: status || "pending", note: note || "" });
  } else {
    const idx = Number(itemIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= task.items.length) {
      throw new Error(`task ${id} has no item #${itemIndex} (items: ${task.items.length})`);
    }
    if (text !== null) task.items[idx].text = String(text);
    if (status !== null) task.items[idx].status = String(status);
    if (note !== null) task.items[idx].note = String(note);
  }
  if (task.status === "done") task.status = "open"; // reopening an item reopens the task
  saveTasks(cwd, tasks);
  return task;
}

// Mechanical verification: re-index the place, diff against baseline,
// validate the model. Returns {ok, problems[], diff} and records it on the
// task. A failed verification moves the task to "failed" (fixable), never
// silently to done.
export function verifyTask(cwd, id, { placePath = null } = {}) {
  const tasks = loadTasks(cwd);
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new Error(`no such task: ${id}`);
  const target = placePath || task.placePath;
  const problems = [];

  const pending = task.items.filter((i) => i.status !== "done");
  if (pending.length && pending.some((i) => i.status !== "failed")) {
    problems.push(`${pending.length} item(s) are not done (${pending.map((i) => i.text).join("; ")})`);
  }

  let diff = null;
  if (target) {
    const abs = path.resolve(cwd, target);
    if (!fs.existsSync(abs)) {
      problems.push(`place file not found: ${target}`);
    } else {
      try {
        const model = parsePlaceFile(abs);
        const { errors } = validateModel(model);
        for (const e of errors) problems.push(`validation: ${e}`);
        if (task.baseline) {
          const index = buildPlaceIndex(model);
          const now = Object.fromEntries(index.scripts.map((s) => [s.path, s.hash]));
          const added = Object.keys(now).filter((p) => !(p in task.baseline.scripts));
          const removed = Object.keys(task.baseline.scripts).filter((p) => !(p in now));
          const changed = Object.keys(now).filter((p) => p in task.baseline.scripts && now[p] !== task.baseline.scripts[p]);
          diff = { instancesBaseline: task.baseline.instances, instancesNow: index.counts.instances, addedScripts: added, removedScripts: removed, changedScripts: changed };
          for (const p of removed) problems.push(`script removed since baseline: ${p} (restore it or update the task)`);
          if (Array.isArray(task.baseline.warnings)) {
            const baseSet = new Set(task.baseline.warnings);
            const fresh = index.warnings.map((w) => `${w.level} ${w.path}: ${w.message}`).filter((m) => !baseSet.has(m));
            for (const m of fresh) problems.push(`new warning since baseline: ${m}`);
            diff.newWarnings = fresh;
          }
          if (index.counts.instances === 0) problems.push("place parses to zero instances");
        }
      } catch (e) {
        problems.push(`place failed to parse: ${e.message}`);
      }
    }
  }

  task.verification = { at: new Date().toISOString(), ok: problems.length === 0, problems, diff: diff || undefined };
  task.status = problems.length ? "failed" : "done";
  saveTasks(cwd, tasks);
  return { task, ok: problems.length === 0, problems, diff };
}

export function renderTask(task) {
  const lines = [`${task.id} [${task.status}] ${task.title}`];
  if (task.placePath) lines.push(`  place: ${task.placePath}`);
  for (let i = 0; i < task.items.length; i++) {
    const it = task.items[i];
    const mark = it.status === "done" ? "x" : it.status === "failed" ? "!" : it.status === "doing" ? ">" : " ";
    lines.push(`  [${mark}] ${i}. ${it.text}${it.note ? ` — ${it.note}` : ""}`);
  }
  if (task.verification) {
    lines.push(`  verification (${task.verification.at}): ${task.verification.ok ? "PASS" : "FAIL"}`);
    for (const p of task.verification.problems || []) lines.push(`    - ${p}`);
  }
  return lines.join("\n");
}

// Final report for a task: what changed (vs baseline), what verification
// says, and — explicitly — what remains unresolved/unverified. Runs a
// fresh verification first so the report never quotes a stale PASS.
export function renderTaskReport(cwd, id, { placePath = null } = {}) {
  const { task, ok, problems, diff } = verifyTask(cwd, id, { placePath });
  const lines = [
    `ShipDock task report — ${task.id}: ${task.title}`,
    `Status: ${task.status} (verification ${task.verification.at}: ${ok ? "PASS" : "FAIL"})`,
  ];
  if (task.placePath || placePath) lines.push(`Place: ${placePath || task.placePath}`);
  lines.push("", "Checklist:");
  if (!task.items.length) lines.push("  (no items)");
  for (let i = 0; i < task.items.length; i++) {
    const it = task.items[i];
    lines.push(`  ${i}. [${it.status}] ${it.text}${it.note ? ` — ${it.note}` : ""}`);
  }
  lines.push("", "Changes vs baseline:");
  if (diff) {
    lines.push(`  instances: ${diff.instancesBaseline} → ${diff.instancesNow}`);
    for (const p of diff.addedScripts) lines.push(`  + script ${p}`);
    for (const p of diff.changedScripts) lines.push(`  ~ script ${p} changed`);
    for (const p of diff.removedScripts) lines.push(`  − script ${p} removed`);
    if (!diff.addedScripts.length && !diff.changedScripts.length && !diff.removedScripts.length) lines.push("  (no script changes)");
    if (diff.newWarnings) lines.push(`  new warnings: ${diff.newWarnings.length}`);
  } else {
    lines.push("  (no baseline — task was created without a place file)");
  }
  lines.push("", "Unresolved:");
  const unresolved = [
    ...task.items.filter((i) => i.status !== "done").map((i) => `item not done: ${i.text}`),
    ...problems,
  ];
  if (unresolved.length) for (const u of unresolved) lines.push(`  - ${u}`);
  else lines.push("  none — all items done, verification passed");
  lines.push(
    "",
    "Remains unverified by design:",
    "  - runtime behavior (needs Studio Play / forge_run + forge_output)",
    "  - visual/UI appearance (needs Studio forge_viewport)",
    "  - publishing (tasks never publish; use publish_place / shipdock_build explicitly)"
  );
  return lines.join("\n");
}

// Recovery view after an interrupted session: where the task stands, what
// changed on disk since the baseline, and the concrete next step.
export function resumeTask(cwd, id) {
  const task = getTask(cwd, id);
  if (!task) throw new Error(`no such task: ${id}`);
  const pending = task.items.map((it, i) => ({ ...it, index: i })).filter((i) => i.status !== "done");
  let diffNow = null;
  let hint;
  if (task.status === "failed" && task.verification) {
    hint = `Last verification FAILED (${(task.verification.problems || []).join("; ") || "see problems"}). Fix those, then run task_verify again.`;
  } else if (pending.length) {
    hint = `Continue with item ${pending[0].index}: "${pending[0].text}" (mark it doing with task_update when you start).`;
  } else if (task.items.length) {
    hint = "All items are done — run task_verify to close the task.";
  } else {
    hint = "No items yet — add steps with task_update, or re-run place_inspect/queryContext to plan from the current project state.";
  }
  if (task.placePath && task.baseline) {
    const abs = path.resolve(cwd, task.placePath);
    if (fs.existsSync(abs)) {
      try {
        const index = buildPlaceIndex(parsePlaceFile(abs));
        const now = Object.fromEntries(index.scripts.map((s) => [s.path, s.hash]));
        diffNow = {
          added: Object.keys(now).filter((p) => !(p in task.baseline.scripts)),
          removed: Object.keys(task.baseline.scripts).filter((p) => !(p in now)),
          changed: Object.keys(now).filter((p) => p in task.baseline.scripts && now[p] !== task.baseline.scripts[p]),
        };
      } catch {
        diffNow = null;
      }
    }
  }
  return { task, pending, diffNow, hint };
}

export function renderResume(r) {
  const lines = [`Resume ${r.task.id}: ${r.task.title} [${r.task.status}]`];
  if (r.diffNow) {
    lines.push(`Changes on disk since baseline: +${r.diffNow.added.length} script(s), ~${r.diffNow.changed.length} changed, −${r.diffNow.removed.length} removed`);
    for (const p of r.diffNow.changed) lines.push(`  ~ ${p}`);
    for (const p of r.diffNow.added) lines.push(`  + ${p}`);
    for (const p of r.diffNow.removed) lines.push(`  − ${p}`);
  }
  lines.push(`Next step: ${r.hint}`);
  if (r.pending.length) {
    lines.push("Pending items:");
    for (const it of r.pending) lines.push(`  ${it.index}. [${it.status}] ${it.text}`);
  }
  return lines.join("\n");
}

// Plan a task from project context: baseline the place, rank relevance for
// the request, and seed checklist items from the findings (suggested first
// reads, matched systems, dangling remotes/conflicts in scope). Items are
// starting points the agent then refines as it reads the code.
export function planTask(cwd, { title, placePath = null, query = "" } = {}) {
  const task = createTask(cwd, { title, placePath });
  if (!placePath || !query) return task;
  const abs = path.resolve(cwd, placePath);
  if (!fs.existsSync(abs)) return task;
  const model = parsePlaceFile(abs);
  const index = buildPlaceIndex(model);
  const ctx = queryContext(model, index, query);
  const items = [];
  for (const p of ctx.suggestedReads) items.push(`Inspect ${p} and its dependency closure`);
  const systems = (index.systems || []).filter((sys) => ctx.words.includes(sys.name));
  for (const sys of systems) items.push(`Check system "${sys.name}" end-to-end (scripts, remotes, UI, DataStore)`);
  const scoped = new Set(ctx.suggestedReads);
  for (const w of index.warnings) {
    if (scoped.has(w.path) || ctx.results.some((r) => r.path === w.path) || ctx.results.some((r) => r.path && w.message.includes(r.path.split(".").pop()))) {
      items.push(`Address warning at ${w.path}: ${w.message}`);
      if (items.length > 14) break;
    }
  }
  items.push("Implement changes, build, and verify with task_verify (Studio viewport/output checks if visuals or runtime are involved)");
  if (!items.length) return task;
  const tasks = loadTasks(cwd);
  const stored = tasks.find((t) => t.id === task.id);
  stored.items = items.map((text) => ({ text, status: "pending", note: "suggested by context — refine after reading" }));
  saveTasks(cwd, tasks);
  return stored;
}

