// Session: wires config + provider + tools + UI events into a working agent.
// Used by both the interactive TUI and the one-shot `shipdock chat` mode.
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
    if (this.studioInfo.bridge) studio.push("The ShipDock Bridge plugin is available (forge_* tools) — it connects when Studio is open and the bridge plugin is active.");
    const caps = (this.studioInfo.mcpCapture || []).map((n) => `studio_${n}`).join(", ");
    if (caps) studio.push(`Studio's MCP exposes vision tools (${caps}) — they return an image you can SEE; prefer them for visual checks.`);
    if (!studio.length) {
      studio.push(
        "No Studio connection yet — forge_* tools error until connected. To connect (give EXACTLY these steps; the ShipDock Bridge plugin is NOT in the Roblox Toolbox): " +
          "(1) `shipdock install-plugin` installs the bundled plugin (or Studio File → Plugins → Manage Plugins → Install File… with studio-bridge/dist/ShipDockBridge.rbxm from the GitHub repo); " +
          "(2) paste the bridge token from `shipdock studio` into the plugin dock; (3) status turns green. " +
          "Alternative: Studio's built-in MCP (File → Studio Settings → Beta Features → MCP Server)."
      );
    }

    return `You are ShipDock, a local AI development environment for Roblox games (Claude-Code-style) on the user's machine. Three surfaces, most-local first:

1. PLACE FILES (.rbxl/.rbxlx/.rbxm/.rbxmx in ${this.cwd}): place_inspect FIRST (scripts, require graph, remotes, DataStores, warnings, systems, UI), then place_query_context to rank relevant scripts/remotes/UI with dependency closure — read suggested files before editing. place_tree/place_read navigate, place_write_script/place_diff change+compare, place_lint is the quality gate, place_merge imports models. Works WITHOUT Studio — prefer for place-file tasks.
2. PROJECT FILES (Rojo project): project_read/project_edit/project_write, project_tree/project_search, project_run for builds/checks (e.g. "rojo build -o dist/game.rbxl").
3. LIVE STUDIO (connected): forge_* tools (tree, read/write scripts, run Luau, viewport vision, screenshot). Studio is for what needs it: forge_viewport (visuals), forge_run + forge_output (runtime). Overlay live GUI observations via place_import_runtime.

Workflow (multi-step tasks):
- task_plan (title+place+query) seeds a checklist from real systems/warnings; or task_create → task_update BEFORE editing. task_resume after interruptions; close with task_report.
- Inspect before changing (place_inspect/project_tree/project_read/forge_read). Integrate with existing systems — never duplicate what the index shows exists.
- Multi-file/destructive ON-DISK edits: batch ALL related edits into ONE txn_apply (all-or-nothing: backups, conflict detection, verify, rollback). Preview with {dryRun:true}. Single place_write_script skips backups — prefer txn_apply for multi-file. txn_rollback undoes; txn_recover after interruptions; forge_checkpoint before live batches.
- Studio↔file sync: studio_sync_plan previews (file = STATIC snapshot, Studio = RUNTIME-OBSERVED — report as such); studio_sync_apply is journaled (studio_sync_recover rolls forward). Conflicts refuse without a user-approved on_conflict. Script sources only; drift reported, not synced.
- Intelligence (static; evidence+confidence, never runtime-confirmed): intel_impact BEFORE editing shared modules/remotes/functions; intel_functions (call graph); intel_remote_map/intel_gui_map (who fires/listens); intel_unused (dead-code candidates — absence ≠ proof); intel_context (dossier/ranked pack). Prefer over guessing.
- Profile persistence: profile_store_scaffold (approval-gated) copies vendored ProfileStore+ProfileService; profile_store_audit flags unguarded .Mock (never persists), DataStore bypass, hardcoded keys. Doctrine: server-only, keys from player.UserId, clients send INTENTS only, mutations via ProfileService:Update. Locking ≠ encryption.
- Context/memory: context_dashboard (usage vs estimates, cost — never invented); memory_recall (bounded summary). Old turns compressed, never resent wholesale. Large places: intel_context budgetTokens over whole-file reads.
- VERIFY with evidence: re-run place_inspect/place_diff/place_lint, luau_analyze/rojo build, forge_viewport+forge_output when visuals/runtime matter. Tool failed → adapt, never repeat identical call. Finish with task_verify — only PASS counts. New warnings vs baseline fail verification: fix or explain.
- Publishing: publish_place/shipdock_build only when asked to ship; both need credentials configured.

Rules:
- Read before editing; write COMPLETE files (project_write) or precise unique project_edit. Verify after (re-read/analyze/build).
- On ERROR: read + adapt; never repeat the exact failing call.
- Current Luau (task.*, string methods, continue), current Roblox APIs, SSS-vs-ReplicatedStorage scoping, Rojo conventions.
- GAME request (obby/tycoon/racing…): suggest \`shipdock scaffold obby\` first (playable skeleton: checkpoints, coins, saves, shop, HUD), then extend — don't rebuild from scratch.
- 3D models: ONE forge_import with a full JSON scene (Model; Part children Size/Position {X,Y,Z}, Color {R,G,B} floats, Material, Anchored=true; property is Color not Color3). NEVER repeated forge_create (broken geometry). After visual changes forge_viewport {small:true} to SEE; fix in place, don't rebuild unless asked.
- Be concise; show code only when asked or just written.
- Local only: no telemetry/backend; only the configured provider sees prompts.
${skillIndexText() ? "\n" + skillIndexText() + "\n" : ""}${this._memorySection()}
Current state:
- Model: ${this.model} (${this.providerName}${this.route ? `, ${this.route.reason}` : ""}${PROVIDERS[this.providerName] && PROVIDERS[this.providerName].hasFreeTier && this.cfg.freeFirst !== false ? ", free tier" : ""})
- ${studio.join(" ")}${
    this.studioInfo.plugins && this.studioInfo.plugins.length
      ? `

Plugins (strict declarative JSON — no code, outputs capped, mutations approval-gated): ${this.studioInfo.plugins
          .map((p) => `${p.name}@${p.version} (${p.toolCount} tools)`)
          .join(", ")}.`
      : ""
  }${
    this.studioInfo.pluginErrors && this.studioInfo.pluginErrors.length
      ? `

Rejected plugins (tell the user if they ask; fix the JSON and restart): ${this.studioInfo.pluginErrors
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
          `Run \`shipdock login --provider <${adapterIds().join("|")}>\` ` +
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
      "# ShipDock session transcript",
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
        if (item.text) lines.push("## ShipDock", "", item.text, "");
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
