// Session: wires config + provider + tools + UI events into a working agent.
// Used by both the interactive TUI and the one-shot `roforge chat` mode.
import { buildTools } from "./tools/index.js";
import { runAgent } from "./agent.js";
import { resolveRoute, createRoutedProvider, getAdapter, adapterIds } from "./providers/index.js";
import { modelFor, estimateCost, effectiveProvider, PROVIDERS } from "./config.js";
import { skillIndexText } from "./skills.js";
import { estimateHistoryTokens, buildUsageReport } from "./context.js";
import { loadMemory, recordTurnMemory, renderMemorySummary, memoryStats } from "./memory.js";

export class Session {
  constructor({ cfg, cwd, bridgeServer, luauAnalyzePath, ui, taskKind = "chat" }) {
    // Task kind selects per-task model overrides (config taskModels):
    // "search" | "edit" | "debug" | "architecture" | "chat".
    this.taskKind = taskKind;
    this.cfg = cfg;
    this.cwd = cwd;
    this.bridgeServer = bridgeServer;
    this.luauAnalyzePath = luauAnalyzePath;
    this.ui = ui; // { onText, onToolStart, onToolEnd, onInfo, onWarn, onStatus, promptApproval }
    this.history = [];
    this.tools = [];
    this.studioInfo = { mcp: false, bridge: false, mcpToolCount: 0 };
    this.aborted = false;
    this._controller = null;
    this.turns = 0;
    this.totalUsage = { input_tokens: 0, output_tokens: 0 };
    this._alwaysApprove = new Set();
    this.memory = null; // persistent project memory (loaded in init())
  }

  // The route that would serve the next request, with its reason (shown
  // to the user in the system prompt — routing is never silent).
  get route() {
    return resolveRoute(this.cfg, { taskKind: this.taskKind });
  }
  get providerName() {
    return this.route ? this.route.providerId : effectiveProvider(this.cfg) || this.cfg.provider || "auto";
  }
  get provider() {
    // No configured route → null (send() shows a friendly "no API key"
    // error instead of silently hitting some default provider). With a
    // route, returns the routed provider: primary route first, announced
    // fallback switches on fallback-eligible errors.
    if (!this.route) {
      // Explicit-but-unconfigured provider (e.g. provider=anthropic with
      // no key): hand the agent that adapter directly so its friendly
      // missing-key/config error surfaces through the normal onWarn path
      // instead of send() throwing.
      if (this.cfg.provider && this.cfg.provider !== "auto") return getAdapter(this.cfg.provider);
      return null;
    }
    return createRoutedProvider(this.cfg, {
      taskKind: this.taskKind,
      onSwitch: ({ from, to, kind }) => {
        if (this.ui && this.ui.onWarn) {
          this.ui.onWarn(`⇄ provider switched: ${from.providerId}:${from.model} → ${to.providerId}:${to.model} (${kind})`);
        }
      },
    });
  }
  get model() {
    return this.route ? this.route.model : this.cfg._activeModel || modelFor(this.cfg);
  }

  async init() {
    const info = await buildTools({
      cfg: this.cfg,
      cwd: this.cwd,
      bridgeServer: this.bridgeServer,
      luauAnalyzePath: this.luauAnalyzePath,
    });
    this.tools = info.tools;
    this.studioInfo = {
      mcp: info.mcp,
      bridge: info.bridge,
      mcpToolCount: info.mcpToolCount,
      mcpCapture: info.mcpCapture || [],
      plugins: info.plugins || [],
      pluginErrors: info.pluginErrors || [],
    };
    this.cfg._activeModel = this.model;
    try {
      this.memory = loadMemory(this.cwd);
    } catch {
      this.memory = null;
    }
    return this.studioInfo;
  }

  systemPrompt() {
    const studio = [];
    if (this.studioInfo.mcp) studio.push(`Studio's built-in MCP server is connected (${this.studioInfo.mcpToolCount} tools, prefix "studio_").`);
    if (this.studioInfo.bridge) studio.push("The RoForge Bridge plugin is available (forge_* tools) — it connects when Studio is open and the bridge plugin is active.");
    const caps = (this.studioInfo.mcpCapture || []).map((n) => `studio_${n}`).join(", ");
    if (caps) studio.push(`Studio's MCP exposes vision tools (${caps}) — they return an image you can SEE; prefer them for visual checks.`);
    if (!studio.length) {
      studio.push(
        "No Studio connection yet — forge_* tools will error until Studio is connected. " +
          "If the user asks how to connect, give EXACTLY these steps (do not invent others — the RoForge " +
          "Bridge plugin is NOT in the Roblox Toolbox): (1) run `roforge install-plugin` to install the " +
          "bundled plugin into Studio's plugins folder, or in Studio use File → Plugins → Manage Plugins → " +
          "Install File… with studio-bridge/dist/RoForgeBridge.rbxm from https://github.com/hacvilke/roforge; " +
          "(2) open the RoForge Bridge dock and paste the bridge token shown by `roforge studio` (or in this " +
          "TUI's /studio output); (3) the status turns green when connected. Alternative: enable Studio's " +
          "built-in MCP (File → Studio Settings → Beta Features → MCP Server) — no plugin needed."
      );
    }

    return `You are ShipDock (formerly RoForge — same local engine, new name), a local AI development environment for Roblox games, running on the user's machine (Claude-Code-style). You work on three surfaces, most-local first:

1. PLACE FILES (on disk): .rbxl/.rbxlx/.rbxm/.rbxmx in ${this.cwd}. Use place_inspect FIRST to understand the whole game (scripts, require graph, remotes, DataStores, warnings, game systems, UI hierarchy), then place_query_context "<words from the request>" to rank the relevant scripts/remotes/UI with their dependency closure (requires, required-by, same-remote peers) — read the suggested files before editing. place_tree / place_read to navigate, place_write_script / place_diff to change and compare, place_lint as the quality gate, place_merge to import models. This works WITHOUT Studio open — prefer it whenever the task is about a place file.
2. PROJECT FILES (on disk): the user's Rojo project. Edit .lua/.json/.md files with project_read / project_edit / project_write, discover with project_tree / project_search, and run builds/checks with project_run (e.g. "rojo build -o dist/game.rbxl").
3. LIVE STUDIO (when connected): inspect and modify the open place with forge_* tools (tree, read/write scripts, run Luau, viewport vision, screenshot). Studio is for what genuinely needs Studio: visual verification (forge_viewport), runtime checks (forge_run + forge_output), scene inspection of the live place. After gathering live GUI observations via forge_run, overlay them onto the file index with place_import_runtime so UI entries become runtime-confirmed (script/remote facts stay static until actually called live).

ShipDock workflow for multi-step tasks (e.g. "redesign inventory, add trading, fix the shop, update the UI"):
- task_plan (title + place + query) seeds a context-aware checklist from the project's real systems/warnings; or task_create (place file to baseline) → task_update to lay out the checklist BEFORE editing. After an interrupted session, task_resume tells you exactly where you left off; close with task_report.
- Inspect before changing: place_inspect / project_tree / project_read / forge_read first. Integrate with existing systems (existing remotes, DataStores, module contracts) — never create a disconnected duplicate of something the index shows already exists.
- Multi-file / destructive batches ON DISK: batch ALL related edits into ONE txn_apply (all-or-nothing — backups, conflict detection, verify, automatic rollback on any failure). Preview risky batches first with txn_apply {dryRun:true,...}. Single place_write_script calls skip backups — prefer txn_apply whenever a change touches more than one file. Committed transactions undo with txn_rollback {id}; after an interrupted session txn_list shows anything mid-apply and txn_recover restores it. In Studio, forge_checkpoint before live batches.
- Studio ↔ file SCRIPT sync (bridge tier): studio_sync_plan previews push/pull/conflicts — the file side is a STATIC disk snapshot and the Studio side is RUNTIME-OBSERVED at plan time; report them as such, never as live truth beyond the snapshot. studio_sync_apply executes journaled and recoverable (studio_sync_recover rolls an interrupted sync forward). Conflicts (both-changed, deletions, first-sync divergence) refuse unless you pass an explicit on_conflict the user approved. Script sources only — instance/property drift is reported, not synced.
- Project intelligence (static, evidence+confidence on every finding — never runtime-confirmed): intel_impact BEFORE editing shared modules/functions/remotes to see the blast radius; intel_functions for the function-level call graph; intel_remote_map / intel_gui_map for who fires/listens/references what (function-attributed); intel_unused for dead-code CANDIDATES (check caveats — absence of static evidence is not proof); intel_context for a per-script dossier or ranked query pack. Prefer these over guessing which scripts own a feature.
- Profile persistence (pinned vendored ProfileStore + ProfileService glue in templates/profilestore): profile_store_scaffold copies the template into a project (approval-gated); profile_store_audit flags unguarded .Mock (Studio-only, never persists — shipping it silently loses data), direct DataStoreService bypass, and hardcoded credentials. Doctrine: server-only modules, keys from player.UserId server-side, clients send INTENTS only (never amounts), mutations via ProfileService:Update. Session locking is NOT encryption or anti-cheat.
- Context & memory (Phase 4C): context_dashboard shows provider-reported usage vs labelled estimates, known-window utilization, and estimated cost (never invented); memory_recall shows the bounded persistent summary (objective, unresolved problems, files touched, findings, last successful operation). Earlier turns are compressed with evidence digests (errors/objectives/decisions preserved), never resent wholesale. For large places prefer intel_context with budgetTokens over reading whole files.
- Edit, then VERIFY with evidence: re-run place_inspect / place_diff / place_lint, luau_analyze / rojo build, forge_viewport + forge_output in Studio when visuals/runtime matter. If a tool call fails, adapt — never repeat the identical call unchanged; the harness will flag repeats. Finish with task_verify — do not claim done because code was generated; only task_verify PASS counts. New warnings vs the task baseline fail verification on purpose: fix them or explain them.
- Publishing: publish_place (Open Cloud) or shipdock_build (ShipDock Cloud platform) only when the user asks to ship/deploy; both need their credentials configured.

Rules:
- Prefer inspecting before changing: project_tree / project_read / forge_read first.
- When editing code, read the current content, then write the COMPLETE new file (project_write) or use project_edit for precise, unique replacements.
- After project_write / project_edit, verify: re-read the file or run the analyzer (luau_analyze) / build (project_run) when that makes sense.
- If a tool returns ERROR, read the message and adapt. Never repeat the exact same failing call.
- Roblox specifics: current Luau (task.*, string methods, continue), current Roblox APIs, ServerScriptService vs ReplicatedStorage scoping, Rojo conventions.
- If the user wants a GAME (obby, tycoon, racing, etc.), first suggest the working skeleton: roforge scaffold obby (it pushes a playable obby (checkpoints, coins, DataStore saves, gamepass shop, HUD) into the place — then extend that with tools. Don't build game systems from scratch when a scaffold exists.
- 3D models: call forge_import ONCE with a full JSON scene (a Model whose Part children carry Size {X,Y,Z}, Position {X,Y,Z}, Color {R,G,B} (0-1 floats), Material, Anchored=true). The part color property is named Color — there is no Color3 property on parts. NEVER build a model with repeated forge_create calls — that produces broken, floating geometry. If you must use forge_create, pass Size and Position in properties in the same call.
- After building or changing anything visual, call forge_viewport with {small: true} to SEE the result, then fix what looks wrong. Do not delete or rebuild what you made unless the user asks — if a part looks wrong, move or resize it.
- Be concise. Show code only when the user asks or right after you wrote it.
- You are local: no telemetry, no backend. Only the model provider sees your prompts.
${skillIndexText() ? "\n" + skillIndexText() + "\n" : ""}${this._memorySection()}
Current state:
- Model: ${this.model} (${this.providerName}${this.route ? `, ${this.route.reason}` : ""}${PROVIDERS[this.providerName] && PROVIDERS[this.providerName].hasFreeTier && this.cfg.freeFirst !== false ? ", free tier" : ""})
- ${studio.join(" ")}
- Tools: ${this.tools.map((t) => t.name).join(", ")}${
    this.studioInfo.plugins && this.studioInfo.plugins.length
      ? `\n\nPlugins (strict declarative JSON — no code, outputs capped, mutations approval-gated): ${this.studioInfo.plugins
          .map((p) => `${p.name}@${p.version} (${p.toolCount} tools)`)
          .join(", ")}.`
      : ""
  }${
    this.studioInfo.pluginErrors && this.studioInfo.pluginErrors.length
      ? `\n\nRejected plugins (tell the user if they ask; fix the JSON and restart): ${this.studioInfo.pluginErrors
          .map((e) => `${e.file}: ${e.error}`)
          .join("; ")}.`
      : ""
  }`;
  }

  // Known context window for this session's model: explicit config wins,
  // then a provider-reported window cached from model discovery.
  get contextWindowTokens() {
    if (this.cfg.contextWindowTokens > 0) return this.cfg.contextWindowTokens;
    const byModel = this.cfg.modelContextLengths || {};
    return byModel[this.model] || 0;
  }

  // Token dashboard data: provider-reported actuals vs labelled estimates.
  usageReport() {
    const est = estimateCost(this.cfg, this.totalUsage);
    return buildUsageReport({
      providerId: this.providerName,
      model: this.model,
      routeReason: this.route ? this.route.reason : null,
      actualUsage: this.totalUsage,
      estimatedHistoryTokens: estimateHistoryTokens(this.history),
      contextWindowTokens: this.contextWindowTokens || null,
      estimatedCostUsd: est && est.cost != null ? est.cost : null,
      memory: memoryStats(this.memory),
    });
  }

  // Bounded resume section for a fresh session: objectives, problems,
  // files, findings — never the whole earlier conversation.
  _memorySection() {
    if (!this.memory || this.history.length > 0) return "";
    const summary = renderMemorySummary(this.memory);
    return summary ? `\nPersistent memory from earlier work in this project (bounded summary; earlier conversations are not resent):\n${summary}\n` : "";
  }

  // Persist this turn's objective + tool activity to project memory.
  // Best-effort: memory failures must never break the chat loop.
  _recordMemory(userText, historyBefore, out) {
    try {
      const fresh = this.history.slice(historyBefore);
      const pending = new Map();
      const calls = [];
      let assistantText = "";
      for (const item of fresh) {
        if (item.role === "assistant") {
          if (item.text) assistantText = item.text;
          for (const call of item.calls || []) pending.set(call.id, { name: call.name, args: call.args || call.input || {} });
        } else if (item.role === "tool") {
          const base = pending.get(item.id) || { name: item.name, args: {} };
          const result = String(item.result ?? "");
          calls.push({ name: base.name, args: base.args, result, ok: !result.startsWith("ERROR") });
        }
      }
      this.memory = recordTurnMemory(this.cwd, {
        objective: userText,
        assistantText: out && out.ok ? assistantText : "",
        calls,
      });
    } catch {
      /* memory is best-effort */
    }
  }

  async send(userText) {
    if (!this.provider) {
      const prov = this.cfg.provider && this.cfg.provider !== "auto" ? this.cfg.provider : "auto";
      throw new Error(
        `No API key found for ${prov === "auto" ? "any provider" : prov}. ` +
          `Run \`roforge login --provider <${adapterIds().join("|")}>\` ` +
          "(free keys: aistudio.google.com, console.groq.com, openrouter.ai) or set the " +
          "matching *_API_KEY env var / key in your config."
      );
    }
    this.turns++;
    this.aborted = false;
    this._controller = new AbortController();
    const historyBefore = this.history.length;
    // Capture the system prompt BEFORE pushing the user message: the
    // persistent-memory section only injects on a fresh history
    // (F-01 — evaluating systemPrompt() after the push made memory
    // injection dead code in the normal send path).
    const system = this.systemPrompt();
    this.history.push({ role: "user", text: userText });

    const usageBefore = { ...this.totalUsage };
    const out = await runAgent(
      this.cfg,
      this.provider,
      this.history,
      system,
      this.tools,
      {
        onText: (d) => this.ui.onText && this.ui.onText(d),
        onAssistantDone: (text) => this.ui.onAssistantDone && this.ui.onAssistantDone(text),
        onToolStart: (tool, args) => this.ui.onToolStart && this.ui.onToolStart(tool, args),
        onToolEnd: (tool, args, result) => this.ui.onToolEnd && this.ui.onToolEnd(tool, args, result),
        onIter: (n, total) => this.ui.onStatus && this.ui.onStatus(`thinking… (step ${n}/${total})`),
        onUsage: (u) => {
          this.totalUsage = u;
          this.cfg._usageTotals = u; // shared with context_dashboard tool
        },
        onNotice: (msg) => this.ui.onWarn && this.ui.onWarn(msg),
        onDone: () => this.ui.onStatus && this.ui.onStatus("done"),
        onAborted: () => this.ui.onInfo && this.ui.onInfo("aborted"),
        onError: (msg) => this.ui.onWarn && this.ui.onWarn(msg),
        shouldAbort: () => this.aborted,
        abortSignal: this._controller.signal,
        approve: (name, args, opts = {}) => {
          // Destructive calls (publish/delete-shaped/broad targets, see
          // toolrun.classifyToolRisk) ALWAYS prompt — yolo and remembered
          // "always" approvals never silently cover them.
          if (!opts.destructive && (this.cfg.approve === "yolo" || this._alwaysApprove.has(name))) return Promise.resolve(true);
          if (this.ui.promptApproval) {
            return this.ui.promptApproval(name, args, opts).then((ok) => {
              if (ok === "always") this.alwaysApprove(name);
              return ok === true || ok === "always";
            });
          }
          // Non-interactive fallback: ordinary tools keep the historical
          // auto-approve, but destructive calls FAIL CLOSED — a headless
          // run must never silently publish/delete just because there was
          // nobody to ask. (Interactive sessions always prompt above.)
          return Promise.resolve(!opts.destructive);
        },
      }
    );

    this._recordMemory(userText, historyBefore, out);

    if (out.ok) {
      const est = estimateCost(this.cfg, this.totalUsage);
      if (this.ui.onStatus) {
        const delta = `↑${(this.totalUsage.input_tokens - usageBefore.input_tokens).toLocaleString()} ↓${(this.totalUsage.output_tokens - usageBefore.output_tokens).toLocaleString()} tok`;
        const cachedNow = Math.max(0, (this.totalUsage.cached_tokens || 0) - (usageBefore.cached_tokens || 0));
        const windowNow = this.contextWindowTokens;
        const historyEstimateNow = estimateHistoryTokens(this.history);
        this.ui.onStatus(
          `${delta}${cachedNow ? ` (cached ${cachedNow.toLocaleString()})` : ""}${est && est.cost != null ? `  ≈ $${est.cost.toFixed(4)}` : ""}${
            windowNow ? `  · ctx ~${historyEstimateNow.toLocaleString()}/${windowNow.toLocaleString()} (est.)` : ""
          }`
        );
      }
    }
    this._controller = null;
    return out;
  }

  abort() {
    this.aborted = true;
    if (this._controller) this._controller.abort();
  }

  clear() {
    this.history = [];
  }

  // Render the conversation as a Markdown transcript (for /save).
  transcript() {
    const lines = [
      "# RoForge session transcript",
      "",
      `- Model: ${this.model} (${this.providerName})`,
      `- Project: ${this.cwd}`,
      `- Date: ${new Date().toISOString()}`,
      `- Turns: ${this.turns}`,
      `- Tokens: ↑${this.totalUsage.input_tokens} ↓${this.totalUsage.output_tokens}`,
      "",
      "---",
      "",
    ];
    for (const item of this.history) {
      if (item.role === "user") {
        lines.push("## You", "", item.text, "");
      } else if (item.role === "assistant") {
        if (item.text) lines.push("## RoForge", "", item.text, "");
        if (item.calls && item.calls.length) {
          lines.push("### Tool calls");
          for (const c of item.calls) {
            let args = "{}";
            try {
              args = JSON.stringify(c.args || c.input || {});
            } catch {
              /* keep "{}" */
            }
            lines.push(`- ${c.name} \`${args}\``);
          }
          lines.push("");
        }
      } else if (item.role === "tool") {
        let result = String(item.result ?? "");
        if (result.length > 4000) {
          result = result.slice(0, 4000) + `\n… [truncated ${result.length - 4000} chars]`;
        }
        lines.push(`### Tool result — ${item.name}`);
        if (item.image) {
          lines.push(`[image: ${item.image.mediaType || "image/png"}, ${item.image.base64.length} base64 chars — not inlined]`);
        }
        lines.push("```", result, "```", "");
      }
    }
    return lines.join("\n");
  }

  alwaysApprove(name) {
    this._alwaysApprove.add(name);
  }
}
