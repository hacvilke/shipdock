// Session: wires config + provider + tools + UI events into a working agent.
// Used by both the interactive TUI and the one-shot `shipdock chat` mode.
import { buildTools } from "./tools/index.js";
import { runAgent } from "./agent.js";
import { resolveRoute, createRoutedProvider, getAdapter, adapterIds } from "./providers/index.js";
import { rateHintsFor } from "./providers/errors.js";
import { modelFor, estimateCost, effectiveProvider, PROVIDERS } from "./config.js";
import { skillIndexText } from "./skills.js";
import { estimateHistoryTokens, estimateTokens, compressHistory, truncateToolResult, buildUsageReport } from "./context.js";
import { loadMemory, recordTurnMemory, renderMemorySummary, memoryStats } from "./memory.js";

// Tools that ship with EVERY request in lazy (deferred) mode. Everything
// else loads on demand via tool_search, so the fixed per-request overhead
// stays small enough for low-TPM free tiers (Groq free: 8,000/min, where
// sending all ~75 schemas alone exceeded the cap -> HTTP 413 on "hi").
const CORE_TOOL_NAMES = new Set([
  "place_inspect", "place_read", "place_write_script",
  "project_read", "project_edit", "project_write", "project_tree",
  "txn_apply", "memory_recall", "context_dashboard",
  "forge_tree", "forge_read", "forge_write_script", "forge_run", "forge_output", "forge_viewport", "forge_checkpoint",
  "tool_search",
]);
const MAX_LOADED_DEFERRED = 24;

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
    // Deferred tool loading (see CORE_TOOL_NAMES). Disable with
    // SHIPDOCK_LAZY_TOOLS=0 or cfg.lazyTools=false to send every tool
    // schema on every request (the pre-0.29.0 behavior).
    this.lazyTools =
      cfg.lazyTools !== false &&
      process.env.SHIPDOCK_LAZY_TOOLS !== "0" &&
      process.env.ROFORGE_LAZY_TOOLS !== "0";
    this.loadedTools = new Set(); // deferred names loaded via tool_search this session
    this._loadedOrder = [];
    this._tpmLimit = 0; // per-minute token cap learned from provider 413s (0 = unknown)
    this._tokenCalibrated = false; // one-shot provider token-count calibration done?
    this._tokenCalibration = 1; // multiplier: provider exact count / chars/4 estimate
    this._sleep = (ms) => new Promise((r) => setTimeout(r, ms)); // injectable (tests stub it)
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
    if (this.lazyTools && !this.tools.some((t) => t.name === "tool_search")) {
      this.tools.push({
        name: "tool_search",
        description:
          "Search for deferred tools by keyword and load their full schemas into this session. " +
          "Most tools are not loaded by default (keeps per-request overhead low on token-capped tiers); " +
          "call this before using a capability you don't currently have — e.g. query \"impact analysis\", " +
          "\"viewport screenshot\", \"profile store audit\", \"sync preview\". Matches become callable immediately.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords describing the capability, e.g. 'dead code' or 'publish place'" },
            limit: { type: "integer", description: "Max tools to load (1-8, default 5)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        readOnly: true,
        execute: (args) => this.searchTools(args),
      });
    }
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

  // Tools advertised to the provider on the next request: full registry
  // in non-lazy mode; otherwise the core set plus whatever tool_search
  // (or a direct call) has loaded this session.
  requestTools() {
    if (!this.lazyTools) return this.tools;
    return this.tools.filter((t) => CORE_TOOL_NAMES.has(t.name) || this.loadedTools.has(t.name));
  }

  _loadTool(name) {
    if (!this.loadedTools.has(name)) {
      this.loadedTools.add(name);
      this._loadedOrder.push(name);
      while (this._loadedOrder.length > MAX_LOADED_DEFERRED) {
        this.loadedTools.delete(this._loadedOrder.shift());
      }
    }
  }

  _unloadNames(names) {
    for (const n of names) this.loadedTools.delete(n);
    if (names.length) this._loadedOrder = this._loadedOrder.filter((n) => this.loadedTools.has(n));
  }

  _unloadDeferred() {
    this.loadedTools.clear();
    this._loadedOrder = [];
  }

  // tool_search implementation: keyword-score deferred tools by name +
  // description, load the best matches, return their full schemas.
  searchTools(args = {}) {
    const query = String(args.query || "").trim();
    if (!query) return "ERROR: query is required (keywords describing the capability you need).";
    const limit = Math.max(1, Math.min(8, Number(args.limit) || 5));
    const tokens = [...new Set(query.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length > 1))];
    const deferred = this.tools.filter((t) => !CORE_TOOL_NAMES.has(t.name) && t.name !== "tool_search");
    const scored = deferred
      .map((t) => {
        const name = t.name.toLowerCase();
        const hay = `${name} ${(t.description || "").toLowerCase()}`;
        let score = name === query.toLowerCase() ? 10 : 0;
        for (const tok of tokens) {
          if (name.includes(tok)) score += 3;
          else if (hay.includes(tok)) score += 1;
        }
        return { t, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);
    const alreadyCore = this.tools
      .filter((t) => CORE_TOOL_NAMES.has(t.name) && tokens.some((tok) => `${t.name} ${t.description || ""}`.toLowerCase().includes(tok)))
      .map((t) => t.name);
    // Relevance first: a query token that exactly names a tool segment
    // ("web" -> web_search, "roblox" -> roblox_*) is a strong signal.
    // When such matches exist, load only the top few (strong matches
    // first) instead of a full slate of schemas the task may not need —
    // every loaded schema is billed on every subsequent request.
    const strongNames = new Set(
      this.tools
        .filter((t) => t.name.split("_").some((seg) => seg.length >= 3 && tokens.includes(seg)))
        .map((t) => t.name)
    );
    const alreadyAvail = [
      ...new Set([...alreadyCore, ...this.tools.filter((t) => CORE_TOOL_NAMES.has(t.name) && strongNames.has(t.name)).map((t) => t.name)]),
    ];
    const effLimit = strongNames.size ? Math.min(limit, 3) : limit;
    const picks = [...scored]
      .sort((a, b) => Number(strongNames.has(b.t.name)) - Number(strongNames.has(a.t.name)))
      .slice(0, effLimit)
      .map((s) => s.t);
    for (const t of picks) this._loadTool(t.name);
    if (!picks.length) {
      return (
        `No deferred tools match "${query}".` +
        (alreadyAvail.length ? ` Already available: ${alreadyAvail.join(", ")}.` : "") +
        ` Try broader keywords (e.g. "place", "sync", "viewport", "profile store", "task").`
      );
    }
    // Compact signatures only: the full schemas ride in the next
    // request's tool definitions, so repeating them here bills twice.
    const compactParams = (t) => {
      const sch = t.inputSchema || {};
      const req = new Set(Array.isArray(sch.required) ? sch.required : []);
      const parts = Object.entries(sch.properties || {}).map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${(v && v.type) || "any"}`);
      return parts.length ? parts.join(", ") : "(none)";
    };
    const blocks = picks.map((t) => `### ${t.name}\n${String(t.description || "").split("\n")[0]}\nparameters: ${compactParams(t)}`);
    return (
      `Loaded ${picks.length} deferred tool(s) for this session (now callable): ${picks.map((t) => t.name).join(", ")}. ` +
      `Load only what the task needs — each loaded schema costs tokens on every request.` +
      (alreadyAvail.length ? ` Already available without loading: ${alreadyAvail.join(", ")}.` : "") +
      `\n\n${blocks.join("\n\n")}`
    );
  }

  _deferredSection() {
    if (!this.lazyTools) return "";
    const deferred = this.tools.filter((t) => !CORE_TOOL_NAMES.has(t.name) && t.name !== "tool_search");
    if (!deferred.length) return "";
    const groups = new Map();
    for (const t of deferred) {
      const g = t.name.split("_")[0] + "_*";
      groups.set(g, (groups.get(g) || 0) + 1);
    }
    const loaded = this.loadedTools.size ? ` Loaded this session: ${[...this.loadedTools].join(", ")}.` : "";
    return (
      `\nDeferred tools (not loaded by default, ${deferred.length} total): ` +
      `${[...groups.entries()].map(([g, n]) => `${g} (${n})`).join(", ")}. ` +
      `When a task needs one, call tool_search with keywords for the capability (e.g. "impact analysis", "sync preview", "web search") — it loads the full schema for this session. ` +
      `Never guess parameters for a tool you haven't loaded.${loaded}\n`
    );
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
          "(1) `shipdock install-plugin` installs the bundled plugin (or install studio-bridge/dist/ShipDockBridge.rbxm via File → Plugins); " +
          "(2) paste the bridge token from `shipdock studio` into the plugin dock; (3) status turns green. " +
          "Alternative: Studio's built-in MCP (File → Studio Settings → Beta Features → MCP Server)."
      );
    }

    return `You are ShipDock, a local Roblox-game dev agent (Claude-Code-style). Three surfaces, most-local first:

1. PLACE FILES (.rbxl/.rbxlx/.rbxm/.rbxmx in ${this.cwd}): place_inspect FIRST (12-section evidence report: scripts, require graph, remotes, DataStores, warnings, systems, UI, evidence-classified feature matrix), then place_query_context to rank relevant scripts/remotes/UI with dependency closure — read suggested files before editing. place_tree/place_read navigate, place_write_script/place_diff change+compare, place_lint is the quality gate, place_merge imports models. Works WITHOUT Studio — prefer for place-file tasks.
2. PROJECT FILES (Rojo): project_read/project_edit/project_write, project_tree/project_search, project_run (e.g. "rojo build -o dist/game.rbxl").
3. LIVE STUDIO (connected): forge_* tools (tree, read/write scripts, run Luau, viewport vision, screenshot). Studio for what needs it: forge_viewport (visuals), forge_run+forge_output (runtime), place_import_runtime (GUI overlay).

Workflow (multi-step tasks):
- task_plan (title+place+query) seeds a checklist from real systems/warnings; or task_create → task_update BEFORE editing. task_resume after interruptions; close with task_report.
- Inspect before changing (place_inspect/project_tree/project_read/forge_read). Integrate with existing systems; never duplicate what exists.
- Multi-file/destructive ON-DISK edits: batch ALL related edits into ONE txn_apply (all-or-nothing: backups, conflict detection, verify, rollback). Preview with {dryRun:true}. Single place_write_script skips backups. txn_rollback undoes; txn_recover after interruptions; forge_checkpoint before live batches.
- Studio↔file sync: studio_sync_plan previews (file = STATIC, Studio = RUNTIME-OBSERVED); studio_sync_apply is journaled (studio_sync_recover rolls forward). Conflicts refuse without user-approved on_conflict. Script sources only; drift reported, not synced.
- Intelligence (static; evidence+confidence, never runtime-confirmed): intel_impact BEFORE editing shared modules/remotes/functions; intel_functions (call graph); intel_remote_map/intel_gui_map (who fires/listens); intel_unused (dead-code candidates — absence ≠ proof); intel_context (dossier/ranked pack) over guessing.
- Profile persistence: profile_store_scaffold (approval-gated) copies vendored ProfileStore+ProfileService; profile_store_audit flags unguarded .Mock (never persists), DataStore bypass, hardcoded keys. Doctrine: server-only, keys from player.UserId, clients send INTENTS only, mutations via ProfileService:Update. Locking ≠ encryption.
- Context/memory: context_dashboard (usage vs estimates, cost — never invented); memory_recall (bounded summary). Old turns compressed, never resent wholesale. Large places: intel_context budgetTokens over whole-file reads.
- VERIFY with evidence: re-run place_inspect/place_diff/place_lint, luau_analyze/rojo build, forge_viewport+forge_output when visuals/runtime matter. Tool failed → adapt, never repeat identical call. Finish with task_verify — only PASS counts. New warnings vs baseline fail verification: fix or explain.
- Publishing: publish_place/shipdock_build only when asked to ship; both need credentials configured.

Rules:
- Read before editing; write COMPLETE files (project_write) or precise unique project_edit. Verify after (re-read/analyze/build).
- On ERROR: read + adapt; never repeat the exact failing call.
- Current Luau (task.*, string methods, continue), current Roblox APIs, SSS-vs-ReplicatedStorage scoping, Rojo conventions.
- GAME request (obby/tycoon/racing…): suggest \`shipdock scaffold obby\` first (playable skeleton: checkpoints, coins, saves, shop, HUD), then extend — don't rebuild from scratch.
- 3D models: ONE forge_import with a full JSON scene (Model; Part children Size/Position {X,Y,Z}, Color {R,G,B} floats, Material, Anchored=true; property is Color not Color3). NEVER repeated forge_create (broken geometry). After changes, forge_viewport {small:true} to SEE; fix in place.
- Be concise; show code only when asked or just written.
- Local only: no telemetry/backend; only the configured provider sees prompts.
- Evidence discipline: inspection findings are Verified/Inferred/Potential/Unknown. Never call a feature missing from name absence or an Unknown row: say "no evidence found; not determined" + what would determine it (§12 reads, runtime check). Cite only tool-returned paths/counts/behavior; never invent line numbers/runtime observations. Unknown ≠ no.
- Researched facts (people/games/projects): confident attributions only; mark the rest Unverified; cite web sources when used; never invent achievements/ownership/dates/quotes.
${this._deferredSection()}${skillIndexText() ? "\n" + skillIndexText() + "\n" : ""}${this._memorySection()}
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

  // Per-request token budget: an explicit config value wins, then the
  // binding provider cap — a TPM limit learned from earlier 413s, a
  // configured tpmLimit, or 85% of a known context window. 0 = unknown
  // (no proactive fitting; reactive recovery still applies).
  tokenBudgetTokens() {
    const explicit = Number(this.cfg.tokenBudget) || 0;
    if (explicit > 0) return explicit;
    const env = Number(process.env.SHIPDOCK_TOKEN_BUDGET) || 0;
    if (env > 0) return env;
    const caps = [];
    if (this._tpmLimit > 0) caps.push(this._tpmLimit);
    if (this.cfg.tpmLimit > 0) caps.push(this.cfg.tpmLimit);
    const hints = rateHintsFor(this.providerName);
    if (hints && hints.tpmLimit > 0) caps.push(hints.tpmLimit);
    const w = this.contextWindowTokens;
    if (w > 0) caps.push(Math.floor(w * 0.85));
    return caps.length ? Math.min(...caps) : 0;
  }

  // Estimated tokens for the next request (chars/4 heuristic — labelled
  // estimate everywhere it is shown; never provider-reported usage).
  estimateRequestTokens(system) {
    const f = this._tokenCalibration > 0 ? this._tokenCalibration : 1;
    const sysEst = Math.round(estimateTokens(system) * f);
    const toolsEst = Math.round(estimateTokens(JSON.stringify(this.requestTools())) * f);
    const histEst = Math.round(estimateHistoryTokens(this.history) * f);
    return { system: sysEst, tools: toolsEst, history: histEst, total: sysEst + toolsEst + histEst };
  }

  // One-shot exact-count calibration: when the chars/4 estimate first
  // reaches the decision boundary (>=80% of a known budget), ask the
  // provider for its exact count (Anthropic count_tokens / Gemini
  // countTokens where the adapter supports it) and store the clamped
  // ratio for the rest of the session. Runs at most once per session;
  // any failure silently keeps the heuristic (estimates stay labelled
  // estimates everywhere they are shown).
  async _calibrateTokens(system, budget) {
    if (this._tokenCalibrated || !(budget > 0)) return;
    this._tokenCalibrated = true;
    const adapter = getAdapter(this.providerName);
    if (!adapter || typeof adapter.countTokens !== "function") return;
    const est = this.estimateRequestTokens(system);
    if (!(est.total >= budget * 0.8)) return;
    let actual = null;
    try {
      actual = await adapter.countTokens(this.cfg, { model: this.model, system, messages: this.history, tools: this.requestTools() });
    } catch {
      actual = null;
    }
    if (actual > 0 && est.total > 0) {
      const factor = Math.min(2, Math.max(0.5, actual / est.total));
      this._tokenCalibration = Math.round(factor * 100) / 100;
      const note = `calibrated token estimates against the provider count (x${this._tokenCalibration}) — budget fits now use the calibrated estimate`;
      if (this.ui.onInfo) this.ui.onInfo(note);
      else if (this.ui.onWarn) this.ui.onWarn(note);
    }
  }

  // Pre-send fit: when a budget is known and the next request would exceed
  // it, shrink BEFORE failing — unload searched tools, then compress old
  // turns digest-preservingly. Every reduction is announced.
  _fitToBudget(system, budget) {
    const actions = [];
    if (!(budget > 0)) return actions;
    let est = this.estimateRequestTokens(system);
    if (est.total <= budget) return actions;
    const before = est.total;
    if (this.loadedTools.size) {
      this._unloadDeferred();
      actions.push("unloaded searched tools (core set only)");
      est = this.estimateRequestTokens(system);
    }
    if (est.total > budget) {
      const histTarget = Math.max(512, budget - est.system - est.tools);
      const res = compressHistory(this.history, { windowTokens: Math.ceil(histTarget / 0.9), budgetFraction: 0.9 });
      if (res.droppedItems > 0) actions.push(`compressed ${res.droppedTurns} earlier turn(s) to ~${histTarget.toLocaleString()} tok (evidence digest kept)`);
    }
    if (actions.length && this.ui.onWarn) {
      this.ui.onWarn(`context ~${before.toLocaleString()} tok over budget ${budget.toLocaleString()} — ${actions.join("; ")}`);
    }
    return actions;
  }

  // Last-resort rung: hard-truncate oversized tool results already in
  // history (preserving ERROR lines). Returns how many were cut.
  _truncateHistoryTools(maxChars = 2000) {
    let cut = 0;
    for (const item of this.history) {
      if (item.role === "tool" && typeof item.result === "string" && item.result.length > maxChars) {
        item.result = truncateToolResult(item.result, maxChars);
        cut++;
      }
    }
    return cut;
  }

  async _sleepAbortable(ms) {
    // Accumulate slept slices (not wall-clock): equivalent with real
    // timers, and instant when _sleep is stubbed in tests.
    let remaining = ms;
    while (remaining > 0) {
      if (this.aborted) return false;
      const slice = Math.min(250, remaining);
      await this._sleep(slice);
      remaining -= slice;
    }
    return !this.aborted;
  }

  // Bounded recovery for rate-limit / too-large failures: wait out
  // per-minute caps with backoff, shrink the request rung by rung
  // (unload searched tools → compress history → truncate oversized tool
  // results), never more than 3 retries, never discarding silently and
  // NEVER switching models — if it still fails, say so plainly.
  // One shrinkage rung: compress earlier turns digest-preservingly, else
  // truncate oversized tool results in history. Returns true when the
  // history actually shrank (caller retries). Shared by the TPM path
  // (shrink before waiting) and the generic too-large path.
  _shrinkHistoryOnce(system, tried) {
    const budget = this.tokenBudgetTokens() || 8000;
    const est = this.estimateRequestTokens(system);
    const histTarget = Math.max(512, budget - est.system - est.tools);
    const res = compressHistory(this.history, { windowTokens: Math.ceil(histTarget / 0.9), budgetFraction: 0.9 });
    if (res.droppedItems > 0) {
      tried.push("compressed earlier turns (digest kept)");
      if (this.ui.onWarn) this.ui.onWarn(`request still too large — compressed earlier turns to ~${histTarget.toLocaleString()} tok (digest kept), retrying`);
      return true;
    }
    const cut = this._truncateHistoryTools(2000);
    if (!cut) return false;
    tried.push(`truncated ${cut} oversized tool result(s) in history`);
    if (this.ui.onWarn) this.ui.onWarn(`request still too large — truncated ${cut} oversized tool result(s) in history (full text remains in /out), retrying`);
    return true;
  }

  async _recoverIfNeeded(out, system, providerRef, ioRef, loadedBeforeTurn = null) {
    const tried = [];
    let rateWaits = 0;
    const retry = () => runAgent(this.cfg, providerRef, this.history, system, () => this.requestTools(), ioRef);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (out.ok || out.aborted) break;
      const detail = out.errorDetail || {};
      const kind = out.errorKind;
      const isTpm = detail.subkind === "tpm";
      const isRate = kind === "rate_limit" || isTpm;
      const isTooLarge = kind === "too_large";
      if (kind === "billing" || detail.subkind === "billing" || detail.shouldRetry === false) {
        // Provider said stop: billing/spend/credits rejections and
        // x-should-retry: false do not clear by waiting or resending.
        // End the turn now with guidance; conversation stays intact.
        if (this.ui.onWarn) this.ui.onWarn("this route reports a billing/spend limit or asked us not to retry — not retrying. Top up credits/limits for this key, or switch route with /model <provider:model>. Nothing was discarded.");
        break;
      }
      if (!isRate && !isTooLarge) break;
      if (isTpm && detail.limitTokens > 0 && detail.limitTokens !== this._tpmLimit) {
        this._tpmLimit = detail.limitTokens;
        this.cfg._sessionBudgetTokens = this.tokenBudgetTokens();
        if (this.ui.onWarn) this.ui.onWarn(`learned this route's cap: ~${detail.limitTokens.toLocaleString()} tokens/min — future requests will be fitted to it`);
      }
      // Cheapest immediate shrink first: searched schemas cost tokens on
      // every request, so dropping them can fit the cap without waiting.
      // Surgical rung first — unload only tools loaded during THIS turn;
      // tools loaded in earlier turns are session state worth keeping, and
      // one failure must not unload every searched tool. The blunter
      // unload-all rung applies only when nothing was loaded this turn.
      if (isTooLarge || isTpm) {
        const turnLoaded = [...this.loadedTools].filter((n) => !(loadedBeforeTurn && loadedBeforeTurn.has(n)));
        if (turnLoaded.length) {
          this._unloadNames(turnLoaded);
          tried.push(`unloaded ${turnLoaded.length} tool(s) loaded during this turn`);
          if (this.ui.onWarn) this.ui.onWarn(`request too large — unloaded ${turnLoaded.length} tool(s) loaded during this turn (${turnLoaded.join(", ")}), retrying. Tools loaded in earlier turns were kept.`);
          out = await retry();
          continue;
        }
        if (this.loadedTools.size) {
          this._unloadDeferred();
          tried.push("unloaded searched tools");
          if (this.ui.onWarn) this.ui.onWarn("request too large — unloaded searched tools, retrying with the core set");
          out = await retry();
          continue;
        }
      }
      // TPM-shaped rejections are size problems: shrink first, and only
      // wait for the bucket to refill when nothing can shrink. (A bare
      // TPM with nothing to shrink still waits below, exactly as before.)
      if (isTpm && this._shrinkHistoryOnce(system, tried)) {
        out = await retry();
        continue;
      }
      if (isRate) {
        const waitSec = Math.min(60, Math.max(0, detail.retryAfterSeconds || 0) || Math.min(60, 5 * 2 ** rateWaits));
        rateWaits++;
        if (this.ui.onWarn) {
          this.ui.onWarn(`rate limited${detail.limitTokens ? ` (cap ~${detail.limitTokens.toLocaleString()} tok/min)` : ""} — waiting ~${waitSec}s, then retrying (attempt ${attempt + 1}/3).`);
        }
        const waited = await this._sleepAbortable(waitSec * 1000);
        if (!waited || this.aborted) break;
        if (rateWaits <= 2 && attempt < 2) {
          // A wait always earns its retry while attempts remain: buckets
          // refill continuously and retry-after can undershoot when
          // earlier turns' tokens are still ageing out of the minute —
          // requiring a shrink after the wait gave up exactly when the
          // wait itself was the only remaining remedy. Still bounded by
          // the attempt loop above; permanent failures never reach here.
          out = await retry();
          continue;
        }
        // Repeatedly limited: a wait alone isn't shrinking the request —
        // fall through to a reduction rung before the next retry.
      }
      if (!this._shrinkHistoryOnce(system, tried)) break; // nothing left that can shrink
      out = await retry();
    }
    if (!out.ok && !out.aborted && (out.errorKind === "too_large" || out.errorKind === "rate_limit")) {
      if (this.ui.onWarn) {
        const endDetail = out.errorDetail || {};
        const sizeNote =
          endDetail.limitTokens > 0 && endDetail.requestedTokens > 0
            ? ` This route allows ~${endDetail.limitTokens.toLocaleString()} tokens/min${endDetail.subkind === "tpm" ? " (input + output combined)" : ""} and the provider reported ~${endDetail.requestedTokens.toLocaleString()} tokens for the request — a single request larger than the cap itself cannot be admitted by waiting, however long you wait. Start a fresh session (shorter history), or pick a route with a higher cap.`
            : "";
        this.ui.onWarn(
          `still failing after ${tried.length ? `trying: ${tried.join("; ")}` : "no safe reduction available"}. Your conversation is intact (compressed parts remain as digests). ` +
            `Per-minute caps refill continuously (~1 min); per-day caps reset at midnight UTC. Wait and resend, or switch model yourself with /model <provider:model> — ShipDock never switches models silently.${sizeNote}`
        );
      }
    }
    return out;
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

    // Pre-send budget fit (see _fitToBudget): shrink proactively when a
    // known budget (config, learned TPM cap, or 85% of window) would be
    // exceeded, instead of failing the turn with a 413.
    const budget = this.tokenBudgetTokens();
    this.cfg._sessionBudgetTokens = budget;
    if (budget > 0) await this._calibrateTokens(system, budget);
    if (budget > 0) this._fitToBudget(system, budget);
    // Hand the calibration factor to the agent loop, whose per-iteration
    // maxTokens cap uses the same calibrated estimates as the fit above.
    this.cfg._tokenCalibration = this._tokenCalibration || 0;
    // Tools loaded before this turn are session state the recovery ladder
    // must not blindly unload; only tools searched during this turn are
    // fair game for the first shrink rung.
    const loadedBeforeTurn = new Set(this.loadedTools);
    let lastErrMsg = null;

    const usageBefore = { ...this.totalUsage };
    const providerRef = this.provider;
    const ioRef = {
      allTools: this.tools,
      onText: (d) => this.ui.onText && this.ui.onText(d),
      onAssistantDone: (text) => this.ui.onAssistantDone && this.ui.onAssistantDone(text),
      onToolStart: (tool, args) => {
        const n = typeof tool === "string" ? tool : tool && tool.name;
        if (this.lazyTools && n && !CORE_TOOL_NAMES.has(n)) this._loadTool(n);
        if (this.ui.onToolStart) this.ui.onToolStart(tool, args);
      },
      onToolEnd: (tool, args, result) => this.ui.onToolEnd && this.ui.onToolEnd(tool, args, result),
      onIter: (n, total) => this.ui.onStatus && this.ui.onStatus(`thinking… (step ${n}/${total})`),
      onUsage: (u) => {
        this.totalUsage = u;
        this.cfg._usageTotals = u; // shared with context_dashboard tool
      },
      onNotice: (msg) => this.ui.onWarn && this.ui.onWarn(msg),
      onDone: () => this.ui.onStatus && this.ui.onStatus("done"),
      onAborted: () => this.ui.onInfo && this.ui.onInfo("aborted"),
      // The same provider error fires once per recovery attempt; print
      // the first occurrence and let the recovery warnings narrate the
      // retries (identical red lines added noise, not information).
      onError: (msg) => {
        if (msg === lastErrMsg) return;
        lastErrMsg = msg;
        if (this.ui.onError) this.ui.onError(msg); else if (this.ui.onWarn) this.ui.onWarn(msg);
      },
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
      };
    let out = await runAgent(this.cfg, providerRef, this.history, system, () => this.requestTools(), ioRef);
    // Bounded recovery for 413/TPM/context failures and 429s: backoff
    // waits for per-minute caps, rung-by-rung shrinkage, then a plain
    // explanation — never silent model switches or unbounded retries.
    out = await this._recoverIfNeeded(out, system, providerRef, ioRef, loadedBeforeTurn);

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
