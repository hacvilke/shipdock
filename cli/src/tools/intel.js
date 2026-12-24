// Advanced project-intelligence tools (Phase 3, Milestone E) — function-
// level dependency graph, impact analysis, remote flow, GUI↔script linkage,
// dead-code candidates, and enriched context dossiers over a place FILE.
// All read-only; all findings are STATIC lexical evidence with confidence
// (see cli/src/intel.js). Nothing here is runtime-confirmed.
import fs from "node:fs";
import path from "node:path";
import { safeJoin } from "../paths.js";
import { parsePlaceFile, ZstdUnsupportedError, partialBinaryInfo } from "../place/build.js";
import {
  buildIntelGraph,
  analyzeImpact,
  buildIntelContext,
  renderFunctionInventory,
  renderImpact,
  renderRemoteMap,
  renderGuiMap,
  renderUnused,
  renderIntelContext,
} from "../intel.js";
import { truncate } from "../util.js";
import { budgetDossiers } from "../context.js";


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

export function intelTools({ cwd }) {
  const root = path.resolve(cwd);
  const graphFor = (file) => {
    const { abs, model } = loadPlace(root, file);
    return buildIntelGraph(model, { sourceLabel: abs });
  };
  return [
    {
      name: "intel_functions",
      description:
        "Function-level inventory for a place file (static lexical scan): every named function per script with its resolved call edges (same-script calls high confidence, cross-module calls via require() medium/low), plus dead-local candidates. Pass script to scope to one script. Evidence lines included; dynamic dispatch is not visible to a lexical scan — see caveats.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          script: { type: "string", description: "Optional dotted script path to scope the inventory" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => truncate(renderFunctionInventory(graphFor(String(args.path)), args.script ? String(args.script) : null), 24000),
    },
    {
      name: "intel_impact",
      description:
        "Impact analysis (static): what depends on / calls / fires×listens-counterparties / contains the target(s)? Targets are script paths, script#function, remote paths or unique remote names, or GUI paths. Results grouped by depth with per-edge evidence and weakest-link confidence. Use BEFORE editing shared modules, remotes, or functions to know the blast radius. Absence of a link is not proof of isolation (dynamic requires/names).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          targets: { type: "array", items: { type: "string" }, description: "One or more targets, e.g. [\"ReplicatedStorage.MathExt\", \"ReplicatedStorage.MathExt#Double\", \"BuyEvent\"]" },
          depth: { type: "integer", description: "Traversal depth 1-4 (default 2)" },
        },
        required: ["path", "targets"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const targets = Array.isArray(args.targets) ? args.targets.map(String) : [String(args.target || "")];
        if (!targets.length || targets.some((t) => !t)) return "ERROR: intel_impact needs at least one non-empty target";
        const res = analyzeImpact(graphFor(String(args.path)), targets, { depth: args.depth ? Number(args.depth) : 2 });
        return truncate(renderImpact(res), 24000);
      },
    },
    {
      name: "intel_remote_map",
      description:
        "Remote flow map for a place file: per RemoteEvent/RemoteFunction/Bindable, who fires/invokes and who listens — attributed to the enclosing function and line where statically resolvable, cross-checked against index buckets, with unresolved names (used in code, no instance in file) listed separately. Pass remote (path or name) to scope.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          remote: { type: "string", description: "Optional remote path or unique name" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => truncate(renderRemoteMap(graphFor(String(args.path)), args.remote ? String(args.remote) : null), 24000),
    },
    {
      name: "intel_gui_map",
      description:
        "GUI↔script map: per ScreenGui/SurfaceGui/BillboardGui root, each element's statically-referencing scripts (literal WaitForChild/literal paths, with function+line attribution) and scripts contained inside the GUI. Elements with no static reference are flagged low-confidence (dynamic lookups may still wire them). Pass gui (root path) to scope.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          gui: { type: "string", description: "Optional GUI root path" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => truncate(renderGuiMap(graphFor(String(args.path)), args.gui ? String(args.gui) : null), 24000),
    },
    {
      name: "intel_unused",
      description:
        "Dead-code candidates (static): ModuleScripts no script statically requires, local functions never referenced again in their own script, and GUI elements with no static script reference — each with confidence and explicit caveats (dynamic/asset requires, name mentions, string dispatch). Absence of static evidence is NOT proof: verify before deleting.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => truncate(renderUnused(graphFor(String(args.path))), 24000),
    },
    {
      name: "intel_context",
      description:
        "Enriched context dossier (static): by script — its functions, requires/required-by, function-attributed remote ops, GUI refs, call edges, services/DataStores; by query — place_query_context ranking with a compact dossier per hit script. Prefer this + intel_impact before editing shared code; read the suggested scripts before changing anything.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          script: { type: "string", description: "Dotted script path for a single-script dossier" },
          query: { type: "string", description: "Feature/request words (alternative to script)" },
          limit: { type: "integer", description: "Query mode: max script dossiers (default 5)" },
          budgetTokens: { type: "integer", description: "Optional estimated-token budget for query-mode dossiers: keeps highest-ranked dossiers that fit (top hit always kept), reports kept/omitted counts. Estimate is chars/4 based." },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        if (!args.script && !args.query) return "ERROR: intel_context needs either script (dossier) or query (ranked dossiers)";
        const { abs, model } = loadPlace(root, String(args.path));
        const graph = buildIntelGraph(model, { sourceLabel: abs });
        const ctx = buildIntelContext(model, graph, {
          script: args.script ? String(args.script) : null,
          query: args.query ? String(args.query) : null,
          limit: args.limit ? Number(args.limit) : 5,
        });
        let budgetNote = "";
        if (args.budgetTokens && ctx.mode === "query" && Array.isArray(ctx.dossiers)) {
          const budgeted = budgetDossiers(ctx.dossiers, { maxEstimatedTokens: Number(args.budgetTokens) });
          ctx.dossiers = budgeted.dossiers;
          budgetNote =
            `\n(context budget: kept ${budgeted.keptCount} of ${budgeted.keptCount + budgeted.omittedCount} dossiers, ` +
            `~${budgeted.estimatedTokens} estimated tokens; highest-ranked kept first)`;
        }
        return truncate(renderIntelContext(ctx), 24000) + budgetNote;
      },
    },
  ];
}
