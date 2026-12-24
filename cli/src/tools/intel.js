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
        "Per-script function inventory (static): named functions with resolved call edges (same-script high confidence; require() cross-module medium/low) + dead-local candidates. Optional script scopes it. Dynamic dispatch is invisible to a lexical scan.",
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
        "Blast-radius (static): what depends on/calls/fires-listens to/contains the target(s)? Targets: script paths, script#fn, remote paths/names, GUI paths. By depth, with evidence + weakest-link confidence. Use BEFORE editing shared code. No link ≠ proof of isolation.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          targets: { type: "array", items: { type: "string" }, description: "Targets: script paths, script#fn, remote paths/names, GUI paths" },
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
        "Per-remote flow map: who fires/invokes and who listens (function+line attributed where resolvable); unresolved names (used, no instance) listed separately. Optional remote scopes it.",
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
        "Per-GUI-element map: statically-referencing scripts (literal paths, function+line) + contained scripts. No static reference = low confidence (dynamic lookups may wire them). Optional gui scopes it.",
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
        "Dead-code candidates: unrequired ModuleScripts, unreferenced local functions, unreferenced GUI elements — with confidence + caveats (dynamic requires, name mentions, string dispatch). Absence of evidence is NOT proof: verify before deleting.",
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
        "Context dossier (static): by script — functions, requires/required-by, remote ops, GUI refs, call edges, services/DataStores; by query — ranked hits with compact dossiers. Prefer before editing shared code; read suggested scripts first.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Place file, relative to the project root" },
          script: { type: "string", description: "Dotted script path for a single-script dossier" },
          query: { type: "string", description: "Feature/request words (alternative to script)" },
          limit: { type: "integer", description: "Query mode: max script dossiers (default 5)" },
          budgetTokens: { type: "integer", description: "Token budget (query mode; top hit always kept); reports kept/omitted." },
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
