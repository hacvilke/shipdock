// Place tools — work on Roblox place/model FILES (.rbxl/.rbxlx/.rbxm/.rbxmx)
// locally, without Studio open. cwd-scoped like the project tools.
//   place_inspect  index: scripts, requires, remotes, warnings
//   place_tree     instance hierarchy of a place file
//   place_read     script source / property dump by dotted path
//   place_write_script  replace one script's Source (approval-gated, saves back)
//   place_diff     compare two place files by script hash + instance counts
//   publish_place  upload a built .rbxl/.rbxlx via Roblox Open Cloud (approval)
import fs from "node:fs";
import path from "node:path";
import { safeJoin } from "../paths.js";
import { parsePlaceFile, buildPlaceFile, ZstdUnsupportedError, partialBinaryInfo, lintPlaceFile } from "../place/build.js";
import { buildPlaceIndex, diffIndexes, renderDiffText, queryContext, renderContextText, mergeRuntimeEvidence } from "../place/index.js";
import { buildInspectionReport, buildPartialReport, renderInspectionText } from "../place/report.js";
import { walkAll, walk, findByPath, scriptSource, isScript, setProp, propValue } from "../place/model.js";
import { publishPlaceFile, hasPublishConfig } from "../place/publish.js";
import { mergeModelIntoPlace } from "../place/merge.js";
import { renderTaskReport, resumeTask, renderResume, planTask } from "../tasks.js";
import { truncate } from "../util.js";


function loadPlace(root, file) {
  const abs = safeJoin(root, file);
  if (!fs.existsSync(abs)) throw new Error(`no such file: ${file}`);
  try {
    return { abs, model: parsePlaceFile(abs) };
  } catch (e) {
    if (e instanceof ZstdUnsupportedError || e.code === "ZSTD_UNSUPPORTED") {
      const inv = e.inventory || partialBinaryInfo(abs);
      const kinds = inv ? inv.chunks.map((c) => c.name).join(",") : "?";
      throw new Error(
        `cannot decode this binary place yet: ${e.message} Chunk inventory: ${kinds}. ` +
          `ShipDock can still convert it indirectly: rebuild from the Rojo project (LZ4) or re-save as .rbxlx in Studio.`
      );
    }
    throw e;
  }
}

function treeText(roots, maxDepth) {
  const lines = [];
  const visit = (node, depth, prefix) => {
    if (depth > maxDepth || lines.length > 400) return;
    lines.push(`${"  ".repeat(depth)}${node.name || "?"} [${node.className}]`);
    void prefix;
    for (const c of node.children) visit(c, depth + 1);
  };
  for (const r of roots) visit(r, 0);
  if (lines.length > 400) lines.push("… (truncated at 400 lines — use place_inspect or a deeper root via place_read)");
  return lines.join("\n");
}

// Session-scoped runtime-evidence overlay (keyed by place path arg).
const runtimeIndexStore = new Map();

// Last built inspection reports per absolute file path (mtime/size-checked),
// so place_inspect {section} can expand one section's full detail without
// re-indexing. "summary" = default caps, "full" = uncapped section detail.
const reportStore = new Map();

export function placeTools({ cwd }) {
  const root = path.resolve(cwd);
  const tools = [
    {
      name: "place_inspect",
      description:
        "Index a place/model FILE (.rbxl/.rbxlx/.rbxm/.rbxmx) without Studio and return the standard 12-section evidence report: source/format, scale, verified structure, scripts, systems, remotes, UI, services/DataStores, feature evidence matrix (Verified/Inferred/Potential/Unknown — a feature is never reported missing from name absence), warnings, unknowns/limits, suggested next reads. An undecodable binary (ZSTD) returns a partial header-level report instead of failing. ALWAYS run before editing a place file.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root (e.g. game.rbxlx)" },
          runtime: { type: "boolean", description: "Show runtime-confirmed UI overlay from place_import_runtime, if any" },
          section: { type: "string", description: "Optional: return only one report section with full detail — id (source, scale, structure, scripts, systems, remotes, ui, services, features, warnings, unknowns, next) or number 1-12" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const abs = safeJoin(root, args.path);
        if (!fs.existsSync(abs)) throw new Error(`no such file: ${args.path}`);
        const st = fs.statSync(abs);
        const overlay = Boolean(args.runtime && runtimeIndexStore.has(args.path));
        let entry = reportStore.get(abs);
        if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size || entry.overlay !== overlay) {
          entry = { mtimeMs: st.mtimeMs, size: st.size, overlay, summary: null, full: null };
          if (reportStore.size > 20) reportStore.clear();
          reportStore.set(abs, entry);
        }
        const slot = args.section ? "full" : "summary";
        if (!entry[slot]) {
          try {
            const model = parsePlaceFile(abs);
            const index = buildPlaceIndex(model, { sourceLabel: args.path });
            const view = overlay ? runtimeIndexStore.get(args.path) : index;
            const limits = args.section ? { scriptLimit: 1000, remoteLimit: 1000, warningLimit: 1000, uiLimit: 1000 } : {};
            entry[slot] = buildInspectionReport(view, { sourceLabel: args.path, format: model.format, ...limits });
          } catch (e) {
            if (e instanceof ZstdUnsupportedError || e.code === "ZSTD_UNSUPPORTED") {
              entry[slot] = buildPartialReport(partialBinaryInfo(abs), {
                sourceLabel: args.path,
                decodeNote: e.message ? `Decoder reported: ${e.message}` : undefined,
              });
            } else throw e;
          }
        }
        return truncate(renderInspectionText(entry[slot], { section: args.section }), 24000);
      },
    },
    {
      name: "place_tree",
      description: "Indented instance hierarchy of a place file (like forge_tree, but from disk — no Studio needed).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          max_depth: { type: "integer", description: "1-10, default 4" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { model } = loadPlace(root, args.path);
        const depth = Math.min(Math.max(1, Number(args.max_depth) || 4), 10);
        return treeText(model.roots, depth);
      },
    },
    {
      name: "place_query_context",
      description:
        "Rank scripts/remotes/UI by relevance to a request, with dependency closure (requires, required-by, same-remote peers) + suggested first reads. Run before non-trivial edits instead of guessing which scripts own a feature.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          query: { type: "string", description: "Feature/request words, e.g. 'shop buy flow' or 'inventory refresh'" },
          limit: { type: "integer", description: "Max results (default 8)" },
        },
        required: ["path", "query"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { abs, model } = loadPlace(root, args.path);
        const index = buildPlaceIndex(model, { sourceLabel: abs });
        const ctx = queryContext(model, index, String(args.query), { limit: args.limit ? Number(args.limit) : 8 });
        return truncate(renderContextText(ctx, index), 24000);
      },
    },
    {
      name: "place_lint",
      description:
        "Local quality gate for a place file: structural validation + intelligence warnings + luau-analyze diagnostics when installed. States what remains unverified (runtime, visuals).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file" },
          luau_analyze_bin: { type: "string", description: "Optional path to luau-analyze binary" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { abs } = loadPlace(root, args.path);
        const r = lintPlaceFile(abs, { luauAnalyzeBin: args.luau_analyze_bin || null });
        const lines = [
          `Lint ${args.path} (${r.format}): ${r.ok ? "PASS" : "FAIL"} — ${r.instances} instances, ${r.scripts} scripts`,
          `luau-analyze: ${r.luau.available ? `ran (${r.luau.files} files, ${r.luau.diagnostics.length} diagnostic(s))` : "not found (skipped)"}`,
        ];
        for (const e of r.errors) lines.push(`  [error] ${e}`);
        for (const w of r.warnings) lines.push(`  [${w.level}] ${w.path}: ${w.message}`);
        lines.push("", "Remains unverified:");
        for (const u of r.unverified) lines.push(`  - ${u}`);
        return lines.join("\n");
      },
    },
    {
      name: "place_merge",
      description:
        "Merge a model file (.rbxmx/.rbxm or place subtree) into a target place under a container path (default: DataModel root). Clash: error (refuse) | suffix (_2…) | replace (reported). Missing containers created as Folders. Approval-gated.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target place file to merge INTO" },
          model: { type: "string", description: "Incoming model/place file" },
          into_path: { type: "string", description: "Container path, e.g. 'ServerStorage.Models' (default: DataModel root)" },
          on_clash: { type: "string", enum: ["error", "suffix", "replace"], description: "Default error" },
          output_file: { type: "string", description: "Where to write the merged place (default: overwrite path)" },
        },
        required: ["path", "model"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const base = loadPlace(root, args.path);
        const incoming = loadPlace(root, args.model);
        const report = mergeModelIntoPlace(base.model, incoming.model, { intoPath: args.into_path || "", onClash: args.on_clash || "error" });
        const outAbs = args.output_file ? safeJoin(root, args.output_file) : base.abs;
        const built = await buildPlaceFile(base.model, outAbs);
        if (!built.ok) {
          throw new Error(`merge built nothing — build failed: ${built.report.errors.join("; ")} (the merge itself had ${report.merged.length} root(s) ready; fix the target file's validation errors first)`);
        }
        const lines = [
          `Merged ${args.model} into ${args.path} under "${report.intoPath}" → wrote ${args.output_file || args.path} (verified ${built.report.instances} instances via ${built.report.via})`,
        ];
        for (const cp of report.createdParents) lines.push(`  created container ${cp} (Folder)`);
        for (const m of report.merged) lines.push(`  + ${m}`);
        for (const r of report.replaced) lines.push(`  replaced ${r}`);
        for (const m of report.renamed) lines.push(`  renamed ${m.from} → ${m.to}`);
        return lines.join("\n");
      },
    },
    {
      name: "place_import_runtime",
      description:
        "Overlay live Studio GUI observations onto the static index for this session: [{path,className,name,visible,text?}] from forge_run/forge_viewport. Only UI entries gain runtime evidence; static facts unchanged. View via place_inspect runtime:true.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file the observations belong to" },
          observations: { type: "array", items: { type: "object" }, description: "GUI observations from Studio" },
        },
        required: ["path", "observations"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { abs, model } = loadPlace(root, args.path);
        const index = buildPlaceIndex(model, { sourceLabel: abs });
        const obs = Array.isArray(args.observations) ? args.observations : [];
        const rep = mergeRuntimeEvidence(index, { guiRoots: obs });
        runtimeIndexStore.set(args.path, index);
        return `Merged ${obs.length} runtime observation(s) for ${args.path}: ${rep.matched} matched existing UI entries, ${rep.added} added as runtime-only. Matched UI entries are now runtime-confirmed; scripts/remotes stay static-only (live calls would be needed to confirm them). Use place_inspect with runtime:true to view.`;
      },
    },
    {
      name: "physics_audit",
      description:
        "Disk-side physics census: BasePart counts by class + Anchored/CanCollide distribution from stored properties. (Live version: forge_physics_audit.)",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "Place file" } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { model } = loadPlace(root, args.path);
        const parts = [];
        walkAll(model.roots, (node) => {
          if (node.className && node.className.endsWith("Part")) parts.push(node);
        });
        const byClass = {};
        let anchored = 0, unanchored = 0, collide = 0, noCollide = 0;
        for (const node of parts) {
          byClass[node.className] = (byClass[node.className] || 0) + 1;
          const av = propValue(node, "Anchored");
          const cv = propValue(node, "CanCollide");
          if (av === true) anchored++; else if (av === false) unanchored++;
          if (cv === true) collide++; else if (cv === false) noCollide++;
        }
        const lines = [
          `Physics audit (file-side) — ${args.path}`,
          `BaseParts: ${parts.length} (${Object.entries(byClass).map(([k, v]) => `${k}×${v}`).join(", ") || "none"})`,
          `Anchored: ${anchored} true · ${unanchored} false · ${parts.length - anchored - unanchored} inherit/default`,
          `CanCollide: ${collide} true · ${noCollide} false · ${parts.length - collide - noCollide} inherit/default`,
        ];
        if (!parts.length) lines.push("No BasePart instances in this file — nothing to audit file-side (live forge_physics_audit covers the open Studio place).");
        return lines.join("\n");
      },
    },
    {
      name: "place_read",
      description:
        "Read one instance from a place file by dotted path (e.g. ServerScriptService.Game.Main): full source for scripts, or a property dump otherwise.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file" },
          instance: { type: "string", description: "Dotted instance path" },
        },
        required: ["path", "instance"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { model } = loadPlace(root, args.path);
        const node = findByPath(model.roots, args.instance);
        if (!node) throw new Error(`no instance at ${args.instance} (run place_tree / place_inspect to see paths)`);
        if (isScript(node)) return truncate(scriptSource(node), 24000);
        const lines = [`${args.instance} [${node.className}]`];
        for (const [k, rec] of node.properties) {
          const v = rec.value && typeof rec.value === "object" ? JSON.stringify(rec.value) : String(rec.value);
          lines.push(`  ${k} (${rec.tag}) = ${truncate(v, 300)}`);
        }
        lines.push(`  children: ${node.children.map((c) => c.name).join(", ") || "(none)"}`);
        return lines.join("\n");
      },
    },
    {
      name: "place_write_script",
      description:
        "Replace ONE script's complete Source by dotted path and save (XML lossless; binary .rbxl via string-prop surgery). Approval-gated. Read first (place_read), send COMPLETE source. Multi-file: use txn_apply.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file (.rbxlx/.rbxl/.rbxmx/.rbxm)" },
          instance: { type: "string", description: "Dotted path of the script" },
          source: { type: "string", description: "Complete new Luau source" },
        },
        required: ["path", "instance", "source"],
        additionalProperties: false,
      },
      requiresApproval: true,
      execute: async (args) => {
        const { abs, model } = loadPlace(root, args.path);
        const node = findByPath(model.roots, args.instance);
        if (!node) throw new Error(`no instance at ${args.instance}`);
        if (!isScript(node)) throw new Error(`${args.instance} is a ${node.className}, not a script — place_write_script only edits Script/LocalScript/ModuleScript`);
        const before = buildPlaceIndex(model).scripts.find((s) => s.path === args.instance);
        if (model.format === "binary") {
          if (node.referent === null || node.referent === undefined) throw new Error("binary instance has no referent — cannot locate its Source chunk");
          model._stringEdits = model._stringEdits || new Map();
          if (!model._stringEdits.has(node.referent)) model._stringEdits.set(node.referent, new Map());
          model._stringEdits.get(node.referent).set("Source", String(args.source));
        }
        setProp(node, "Source", {
          name: "Source",
          tag: model.format === "xml" ? "ProtectedString" : "String",
          value: String(args.source),
          raw: undefined,
          dirty: true,
        });
        const built = await buildPlaceFile(model, abs);
        if (!built.ok) throw new Error(`save failed: ${built.report.errors.join("; ")}`);
        const after = buildPlaceIndex(parsePlaceFile(abs)).scripts.find((s) => s.path === args.instance);
        return `Wrote ${args.instance} in ${args.path} (via ${built.report.via}).\nbefore: ${before ? `${before.lines} lines #${before.hash}` : "?"}\nafter:  ${after ? `${after.lines} lines #${after.hash}` : "?"}\nVerify with place_inspect / place_read, and task_verify before marking work done.`;
      },
    },
    {
      name: "place_diff",
      description: "Diff two place files: added/removed/changed scripts (by source hash), instance counts, warning counts.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          against: { type: "string", description: "Other place file to compare against" },
        },
        required: ["path", "against"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const a = buildPlaceIndex(loadPlace(root, args.against).model, { sourceLabel: args.against });
        const b = buildPlaceIndex(loadPlace(root, args.path).model, { sourceLabel: args.path });
        return renderDiffText(diffIndexes(a, b));
      },
    },
    {
      name: "publish_place",
      description:
        "Publish a built place via Open Cloud (Published=live, Saved=staged). Needs ROBLOX_OPEN_CLOUD_API_KEY/UNIVERSE_ID/PLACE_ID. Approval-gated — replaces the live game. >10 MiB refused locally.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Built place file" },
          universeId: { type: "string" },
          placeId: { type: "string" },
          versionType: { type: "string", description: "Published (live) or Saved (staged). Default: Published" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      requiresApproval: true,
      execute: async (args, ctx) => {
        const cfg = (ctx && ctx.cfg) || {};
        if (!hasPublishConfig(cfg) && !(args.universeId && args.placeId)) {
          return "ERROR: Open Cloud publishing is not configured. Set ROBLOX_OPEN_CLOUD_API_KEY (or `shipdock credentials set roblox openCloudApiKey`), ROBLOX_UNIVERSE_ID and ROBLOX_PLACE_ID (config, vault, or env), or pass universeId/placeId with the key configured.";
        }
        const abs = safeJoin(root, args.path);
        if (!fs.existsSync(abs)) throw new Error(`no such file: ${args.path}`);
        try {
          const r = await publishPlaceFile(abs, {
            cfg,
            universeId: args.universeId,
            placeId: args.placeId,
            versionType: args.versionType || "Published",
            signal: ctx && ctx.signal,
          });
          const headline =
            r.versionType === "Published"
              ? `Published LIVE ${args.path} → universe ${r.universeId} place ${r.placeId}: version ${r.versionNumber} (Roblox-confirmed), ${r.bytes} bytes uploaded.`
              : `Saved staged version ${r.versionNumber} of ${args.path} → universe ${r.universeId} place ${r.placeId} (${r.bytes} bytes; NOT live — Saved only, Roblox-confirmed).`;
          return [headline, ...(r.warnings || []).map((w) => `Warning: ${w}`)].join("\n");
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
      },
    },
  ];
  return tools;
}

// Task tools — plan/verify discipline. Separate factory so the registry can
// add them without the place tools' path plumbing.
export function taskTools({ cwd }) {
  const root = path.resolve(cwd);
  return [
    {
      name: "task_create",
      description:
        "Start a structured task: title, optional place baseline (script hashes snapshotted), checklist. Use for multi-step changes BEFORE editing.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          place: { type: "string", description: "Place file to baseline for later verification (optional)" },
        },
        required: ["title"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { createTask, renderTask } = await import("../tasks.js");
        const task = createTask(root, { title: args.title, placePath: args.place || null });
        return `Created ${task.id}.\n${renderTask(task)}\nAdd steps with task_update (text, no itemIndex), then task_verify when done.`;
      },
    },
    {
      name: "task_update",
      description: "Add (no itemIndex) or update a checklist item: status pending|doing|done|failed + optional note. Reopening reopens the task.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          itemIndex: { type: "integer", description: "Existing item to update (omit to add a new item)" },
          text: { type: "string" },
          status: { type: "string", description: "pending | doing | done | failed" },
          note: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { updateTaskItem, renderTask } = await import("../tasks.js");
        const task = updateTaskItem(root, args.id, {
          itemIndex: args.itemIndex ?? null,
          text: args.text ?? null,
          status: args.status ?? null,
          note: args.note ?? null,
        });
        return renderTask(task);
      },
    },
    {
      name: "task_verify",
      description:
        "Verify a task mechanically: all items done, place re-validates, scripts diffed vs baseline (removed scripts fail). Only PASS marks done — generated code alone never counts.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          place: { type: "string", description: "Place file to verify (defaults to the task's baseline place)" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { verifyTask, renderTask } = await import("../tasks.js");
        const { task, ok, problems, diff } = verifyTask(root, args.id, { placePath: args.place || null });
        const lines = [renderTask(task), "", ok ? "VERDICT: PASS — task complete." : "VERDICT: FAIL — fix these before calling it done:"];
        for (const p of problems) lines.push(`  - ${p}`);
        if (diff) {
          lines.push("", `diff vs baseline: instances ${diff.instancesBaseline} → ${diff.instancesNow}; +${diff.addedScripts.length} script(s), ~${diff.changedScripts.length} changed, −${diff.removedScripts.length} removed`);
        }
        return lines.join("\n");
      },
    },
    {
      name: "task_report",
      description:
        "Final task report: re-verifies, lists changed/added/removed scripts vs baseline + new warnings, unresolved items, unverified-by-design areas.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      execute: async (args) => renderTaskReport(root, args.id),
    },
    {
      name: "task_resume",
      description:
        "Recover an interrupted task: status, changes on disk since baseline, pending items, and the concrete next step.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      execute: async (args) => renderResume(resumeTask(root, args.id)),
    },
    {
      name: "task_plan",
      description:
        "Create a context-planned task: baseline place, rank relevance for the request, seed checklist (inspect reads, check matched systems, address in-scope warnings). Refine via task_update.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          place: { type: "string", description: "Place file to baseline (relative to project root, optional)" },
          query: { type: "string", description: "Feature/request words, e.g. 'shop buy flow'" },
        },
        required: ["title"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const t = planTask(root, { title: args.title, placePath: args.place || null, query: args.query || "" });
        const { renderTask } = await import("../tasks.js");
        return renderTask(t);
      },
    },
    {
      name: "task_list",
      description: "List ShipDock tasks for this project (.shipdock/tasks.json).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const { loadTasks, renderTask } = await import("../tasks.js");
        const tasks = loadTasks(root);
        return tasks.length ? tasks.map(renderTask).join("\n\n") : "No tasks yet. Create one with task_create for multi-step work.";
      },
    },
  ];
}

export { propValue };
