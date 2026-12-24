// ShipDock TUI — Claude-Code-style interactive terminal session.
// Append-style rendering (terminal scrollback preserved).
//
// Two render paths, picked once at startup:
//   • LIVE (stdout is a TTY): the streaming block (markdown + status line) is
//     a LiveRegion — rewritten in place every frame, zero flicker, history
//     committed above it. See frame.js.
//   • LEGACY (piped output / tests): plain append + \r-spinner, exactly the
//     pre-LiveRegion behavior.
import { createRequire } from "node:module";
import { bold, dim, red, green, yellow, cyan, magenta, gray, wrap, SPINNER_FRAMES, CLEAR_LINE, COLUMNS } from "./ansi.js";
import { stripTerminalEscapes } from "../util.js";
import { parseModelRef, PROVIDERS, bridgeDisplayHost } from "../config.js";
import { MarkdownStream, segsToAnsi } from "./markdown.js";
import { LiveRegion, ATTR } from "./frame.js";
import { renderTableText } from "./table.js";
import { estimateTokens, estimateHistoryTokens } from "../context.js";

const VERSION = (() => {
  try {
    return createRequire(import.meta.url)("../../package.json").version;
  } catch {
    return "dev";
  }
})();

// Known model names (for a soft /model warning; anything else is allowed).
const KNOWN_MODELS = new Set();
for (const p of Object.values(PROVIDERS)) {
  if (p.defaultModel) KNOWN_MODELS.add(p.defaultModel);
  if (p.freeModel) KNOWN_MODELS.add(p.freeModel);
}

// Diff-aware coloring for /out expansions (place_diff / txn previews).
function colorDiffLine(line) {
  if (line.startsWith("+++") || line.startsWith("---")) return bold(line);
  if (line.startsWith("+")) return green(line);
  if (line.startsWith("-")) return red(line);
  if (line.startsWith("@@")) return cyan(line);
  return line;
}

export class TUI {
  constructor(session, { out = process.stdout, err = process.stderr, live } = {}) {
    this.session = session;
    this.out = out;
    this.err = err;
    this.busy = false;
    this.history = [];
    this.historyIndex = -1;
    this.buffer = "";
    this.inputLine = null; // active readline for line input
    this.charMode = false; // single-char mode (approval)
    this.charResolve = null;
    this.spinnerTimer = null;
    this.spinnerFrame = 0;
    this.spinnerVisible = false;
    this.ctrlCTime = 0;
    this.running = false;

    // LiveRegion (live path). `live` overrides detection (tests).
    this.live = new LiveRegion((s) => this.out.write(s), { maxRows: 6 });
    this._liveOK =
      live === undefined ? Boolean(process.stdout.isTTY) && this.out === process.stdout : live;
    this._md = null; // active MarkdownStream for the current assistant segment
    this._segLines = []; // completed styled lines for the current segment
    this._statusLabel = "thinking…";
    this._spinnerStartedAt = 0;
    this._costStatus = null; // final cost line for this turn (plain text)
    this._lastLiveSig = null;
    this._toolOutputs = []; // recent tool outputs, expandable via /out
    this._toolOutSeq = 0;
  }

  // ---------------- low-level input ----------------

  _setRaw(on) {
    const stdin = process.stdin;
    try {
      if (on) {
        stdin.setRawMode(true);
        stdin.resume();
      } else if (stdin.isTTY) {
        stdin.setRawMode(false);
        stdin.pause();
      }
    } catch {
      /* non-tty */
    }
  }

  _onData(chunk) {
    const s = String(chunk);
    if (this.charMode) {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          this._endCharMode();
          this.charResolve && this.charResolve("(empty)");
          break;
        }
        if (ch === "\x7f" || ch === "\b") {
          this.out.write("\b \b");
          continue;
        }
        this.out.write(ch);
        this._endCharMode();
        this.charResolve && this.charResolve(ch.toLowerCase());
        break;
      }
      return;
    }
    for (const ch of s) {
      if (ch === "\x03") {
        // Ctrl+C
        if (this.busy) {
          this.session.abort();
          this._stopSpinner();
          this._liveCommit();
          this.out.write("\r\n" + yellow("aborted — type a new message or /exit\n"));
          continue;
        }
        const now = Date.now();
        if (now - this.ctrlCTime < 1500) {
          this.stop();
          process.exit(0);
        }
        this.ctrlCTime = now;
        this.out.write("\r\n" + dim("press Ctrl+C again to exit") + "\r" + cyan(bold("you> ")));
        this.buffer = "";
      } else if (ch === "\x04") {
        // Ctrl+D
        this.stop();
        process.exit(0);
      } else if (ch === "\x7f" || ch === "\b") {
        if (this.buffer.length) {
          this.buffer = this.buffer.slice(0, -1);
          this.out.write("\b \b");
        }
      } else if (ch === "\u001b") {
        // escape sequence start (arrows) — consume via next chunks; we ignore here
        this._pendingEsc = true;
      } else if (this._pendingEsc) {
        this._pendingEsc = false;
        if (ch === "[") {
          this._pendingArrow = true;
          continue;
        }
      } else if (this._pendingArrow) {
        this._pendingArrow = false;
        if (ch === "A") this._historyNav(-1);
        else if (ch === "B") this._historyNav(1);
      } else if (ch === "\r" || ch === "\n") {
        const line = this.buffer;
        this.buffer = "";
        this.out.write("\r\n");
        this._submit(line);
      } else if (ch >= " " || ch === "\t") {
        this.buffer += ch;
        this.out.write(ch);
      }
    }
  }

  _historyNav(dir) {
    if (!this.history.length) return;
    const width = this.buffer.length;
    this.historyIndex = this.historyIndex === -1 ? this.history.length - 1 : Math.min(this.history.length - 1, Math.max(0, this.historyIndex + dir));
    const entry = this.history[this.historyIndex] || "";
    this.out.write("\r" + CLEAR_LINE + cyan(bold("you> ")) + entry + " ".repeat(Math.max(0, width - entry.length)));
    this.buffer = entry;
  }

  _submit(line) {
    line = line.trim();
    if (!line) return;
    if (line.startsWith("/")) {
      this._slash(line);
      return;
    }
    // Shell commands typed into the TUI go to the model and fail
    // confusingly — catch the common ones and point at the terminal.
    if (/^(shipdock|npm|node|npx|git)\b(\s|$)/.test(line)) {
      this.out.write(
        yellow(
          "that's a shell command, not a chat message — /exit first, then run it in your terminal " +
            "(e.g. `shipdock login`). In the TUI use /help for commands.\n"
        )
      );
      return;
    }
    this.history.push(line);
    this.historyIndex = -1;
    this._runTurn(line);
  }

  // ---------------- commands ----------------

  _slash(line) {
    const [cmd, ...rest] = line.split(/\s+/);
    const arg = rest.join(" ");
    if (cmd === "/save") {
      this._save(arg);
      return;
    }
    switch (cmd) {
      case "/exit":
      case "/quit":
        this.stop();
        process.exit(0);
        break;
      case "/help":
        this.out.write(
          [
            bold("/help") + "  this help",
            bold("/tools") + "  list available tools",
            bold("/studio") + "  studio connection status (MCP / bridge)",
            bold("/place <file>") + "  index a place file (.rbxlx/.rbxl/…) — scripts, requires, remotes",
            bold("/doctor") + "  environment status (provider, Studio, rojo, publishing)",
            bold("/context") + "  context budget: system/tools/history tokens vs provider cap",
            bold("/tasks") + "  list ShipDock tasks (.shipdock/tasks.json)",
            bold("/clear") + "  clear the conversation",
            bold("/model <name>") + "  switch model this session (supports provider:model, e.g. gemini:gemini-2.5-flash)",
            bold("/yolo") + "  approve all tool runs this session (careful!)",
            bold("/ask") + "  require approval again",
            bold("/save [path]") + "  save the conversation as a Markdown transcript",
            bold("/out [n]") + "  show the full output of tool call #n (no arg: list recent)",
            bold("/exit") + "  quit",
          ].join("\n")
        );
        break;
      case "/tools":
        for (const t of this.session.tools) {
          const tier = t.tier ? gray(` [${t.tier}]`) : "";
          const appr = t.requiresApproval ? gray(" (approve)") : "";
          this.out.write(`  ${cyan(t.name)}${tier}${appr} — ${gray(t.description.split(".")[0])}\n`);
        }
        break;
      case "/studio":
        this.out.write(this._studioStatusText() + "\n");
        break;
      case "/place": {
        if (!arg) {
          this.out.write(dim("usage: /place <file.rbxlx|file.rbxl|…> — indexes the place file (no Studio needed)\n"));
          break;
        }
        this._place(arg).catch((e) => this.out.write(red(`place: ${e.message}\n`)));
        break;
      }
      case "/doctor":
        this.out.write(this._doctorText() + "\n");
        break;
      case "/context":
        this.out.write(this._contextText() + "\n");
        break;
      case "/tasks": {
        this._tasks().catch((e) => this.out.write(red(`tasks: ${e.message}\n`)));
        break;
      }
      case "/clear":
        this.session.clear();
        this.out.write(dim("conversation cleared") + "\n");
        break;
      case "/model":
        if (arg) {
          const ref = parseModelRef(arg);
          if (ref) {
            this.session.cfg.provider = ref.provider;
            this.session.cfg._activeModel = ref.model;
          } else {
            this.session.cfg._activeModel = arg;
          }
          const free = PROVIDERS[this.session.providerName]?.hasFreeTier ? dim(" · free tier") : "";
          this.out.write(`model → ${this.session.cfg._activeModel} (${this.session.providerName}${free})\n`);
          if (!ref && !KNOWN_MODELS.has(arg)) {
            this.out.write(
              dim(`  (unrecognized model name — double-check the spelling, or pin explicitly: /model provider:model, e.g. /model gemini:2.5-flash)\n`)
            );
          }
        } else {
          const free = PROVIDERS[this.session.providerName]?.hasFreeTier ? dim(" · free tier") : "";
          this.out.write(`current: ${this.session.model} (${this.session.providerName}${free})\n`);
        }
        break;
      case "/yolo":
        this.session.cfg.approve = "yolo";
        this.out.write(yellow("all tool runs auto-approved for this session") + "\n");
        break;
      case "/ask":
        this.session.cfg.approve = "ask";
        this.out.write("approval prompts re-enabled\n");
        break;
      case "/out": {
        const n = parseInt(arg, 10);
        if (arg && Number.isNaN(n)) {
          this.out.write(dim("usage: /out [n] — e.g. /out 3\n"));
        } else if (arg) {
          const entry = this._toolOutputs.find((e) => e.id === n);
          if (!entry) {
            this.out.write(dim(`no tool call #${n} in the buffer (last ${this._toolOutputs.length} kept)\n`));
          } else {
            this.out.write(cyan(`— #${n} ${entry.tool}(${entry.args})\n`));
            this.out.write((entry.full || "(no output)").split("\n").map(colorDiffLine).join("\n") + "\n");
          }
        } else if (!this._toolOutputs.length) {
          this.out.write(dim("no tool calls yet\n"));
        } else {
          for (const e of this._toolOutputs.slice(-10).reverse()) {
            const lines = (e.full || "").split("\n").length;
            this.out.write(dim(`  [${e.id}] ${e.tool} — ${lines} line(s)\n`));
          }
        }
        break;
      }
      default:
        this.out.write(`unknown command ${cmd} — /help\n`);
    }
  }

  async _save(arg) {
    try {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const target =
        arg && arg.trim()
          ? path.resolve(this.session.cwd, arg.trim())
          : path.resolve(this.session.cwd, `shipdock-transcript-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
      await fs.writeFile(target, this.session.transcript(), "utf8");
      this.out.write(green(`transcript saved → `) + target + "\n");
    } catch (e) {
      this.out.write(red(`could not save transcript: ${e.message || e}`) + "\n");
    }
  }

  async _place(file) {
    const { parsePlaceFile, ZstdUnsupportedError, partialBinaryInfo } = await import("../place/build.js");
    const { buildPlaceIndex } = await import("../place/index.js");
    const { buildInspectionReport, buildPartialReport, renderInspectionText } = await import("../place/report.js");
    const pathMod = await import("node:path");
    const abs = pathMod.default.resolve(file);
    try {
      const model = parsePlaceFile(abs);
      const index = buildPlaceIndex(model, { sourceLabel: file });
      const report = buildInspectionReport(index, { sourceLabel: file, format: model.format });
      this.out.write(renderInspectionText(report, { tableStyle: "box" }) + "\n");
    } catch (e) {
      if (e instanceof ZstdUnsupportedError || e.code === "ZSTD_UNSUPPORTED") {
        const report = buildPartialReport(e.inventory || partialBinaryInfo(abs), { sourceLabel: file, decodeNote: `Decoder reported: ${e.message}` });
        this.out.write(red("cannot decode yet — partial report:\n"));
        this.out.write(renderInspectionText(report, { tableStyle: "box" }) + "\n");
        return;
      }
      throw e;
    }
  }

  // /context: where the next request's tokens go, against the budget
  // ShipDock is actually enforcing (config / learned TPM cap / window).
  _contextText() {
    const s = this.session;
    const lines = [bold("Context budget")];
    if (!s) {
      lines.push(dim("no active session"));
      return lines.join("\n");
    }
    const system = s.systemPrompt();
    const tools = s.requestTools();
    const histEst = estimateHistoryTokens(s.history);
    const rows = [
      ["System prompt", estimateTokens(system), "chars/4 est."],
      [`Tools sent (${tools.length}${s.lazyTools ? `; ${s.loadedTools.size} searched loaded` : "; all"})`, estimateTokens(JSON.stringify(tools)), "chars/4 est."],
      ["History (this conversation)", histEst, "chars/4 est."],
    ];
    const total = rows.reduce((n, r) => n + r[1], 0);
    rows.push(["Total estimated request", total, "chars/4 est."]);
    lines.push(renderTableText({
      head: ["Component", "~Tokens", "Basis"],
      rows: rows.map((r) => [r[0], r[1].toLocaleString(), r[2]]),
      aligns: ["left", "right", "left"],
    }));
    const budget = s.tokenBudgetTokens();
    const win = s.contextWindowTokens;
    const bits = [win ? `model window: ${win.toLocaleString()} tok (known)` : "model window: unknown"];
    if (s._tpmLimit > 0) bits.push(`per-minute cap learned from provider: ~${s._tpmLimit.toLocaleString()} tok/min`);
    bits.push(budget > 0
      ? `effective budget: ${budget.toLocaleString()} tok (headroom ~${Math.max(0, budget - total).toLocaleString()})`
      : "effective budget: unknown — ShipDock learns TPM caps from provider errors, or set tokenBudget in config");
    lines.push(dim(bits.join(" · ")));
    const u = s.totalUsage || {};
    lines.push(dim(`session usage (provider-reported): \u2191${(u.input_tokens || 0).toLocaleString()} \u2193${(u.output_tokens || 0).toLocaleString()} tok${u.cached_tokens ? ` · cached ${u.cached_tokens.toLocaleString()}` : ""}`));
    return lines.join("\n");
  }

  _doctorText() {
    const s = this.session;
    const lines = [bold("ShipDock doctor")];
    lines.push(`${s.providerName ? green("●") : yellow("○")} provider: ${s.providerName} (${s.model})`);
    try {
      const r = s.usageReport();
      const a = r.actualUsage || {};
      const pct = r.contextWindowTokens ? Math.round((100 * (r.estimatedHistoryTokens || 0)) / r.contextWindowTokens) : null;
      lines.push(
        `${green("●")} session: ↑${(a.input_tokens || 0).toLocaleString()} ↓${(a.output_tokens || 0).toLocaleString()} tok` +
          (a.cached_tokens ? ` (cached ${a.cached_tokens.toLocaleString()})` : "") +
          ` · ctx ~${(r.estimatedHistoryTokens || 0).toLocaleString()}${r.contextWindowTokens ? `/${r.contextWindowTokens.toLocaleString()} (${pct}%)` : ""}` +
          ` · est. $${r.estimatedCostUsd != null ? r.estimatedCostUsd.toFixed(4) : "\u2014"}`
      );
    } catch { /* usage summary is best-effort in /doctor */ }
    lines.push(`${green("●")} config dir + bridge port ${s.cfg.bridge.port} (see /studio)`);
    lines.push(
      dim("  place engine: .rbxlx/.rbxmx full · .rbxl LZ4 read/edit · run `shipdock doctor` in a terminal for rojo/luau/publishing checks")
    );
    return lines.join("\n");
  }

  async _tasks() {
    const { loadTasks, renderTask } = await import("../tasks.js");
    const tasks = loadTasks(this.session.cwd);
    this.out.write((tasks.length ? tasks.map(renderTask).join("\n\n") : dim("no tasks yet — ask me to create one with task_create")) + "\n");
  }

  _studioStatusText() {
    const s = this.session.studioInfo;
    const lines = [];
    if (s.mcp) lines.push(`${green("●")} studio MCP (built-in): ${s.mcpToolCount} tools @ ${this.session.cfg.mcpUrl}`);
    else lines.push(`${red("○")} studio MCP (built-in): not reachable @ ${this.session.cfg.mcpUrl}` + dim(" (File → Studio Settings → Beta Features → MCP Server)"));
    if (this.session.bridgeServer) {
      const b = this.session.bridgeServer;
      if (b.connected) {
        lines.push(`${green("●")} bridge plugin: connected (http://${bridgeDisplayHost(b.host)}:${b.port})`);
      } else {
        lines.push(
          `${yellow("○")} bridge plugin: waiting for Studio (http://${bridgeDisplayHost(b.host)}:${b.port})` +
            dim(` — run \`shipdock install-plugin\` if not installed; token to paste in the plugin dock: ${b.token}`)
        );
      }
    }
    if (s.plugins && s.plugins.length) {
      lines.push(`${green("●")} plugins: ${s.plugins.map((p) => `${p.name}@${p.version}`).join(", ")} (declarative JSON, no code)`);
    }
    if (s.pluginErrors && s.pluginErrors.length) {
      lines.push(`${red("✕")} rejected plugins: ${s.pluginErrors.map((e) => `${e.file}: ${e.error}`).join("; ")}`);
    }
    return lines.join("\n");
  }

  // ---------------- turn rendering ----------------

  async _runTurn(text) {
    // No user-line echo: the prompt line the user typed on already shows
    // "you> <text>" in scrollback exactly once.
    this.busy = true;
    // Reset BEFORE starting the spinner: _startSpinner refreshes the live
    // region immediately, and painting the previous turn's still-buffered
    // segment made it reappear inside the new turn — a fast failure then
    // committed it permanently (the stale-greeting replay).
    this._resetSegment();
    this._startSpinner("thinking…");
    this._costStatus = null;
    this._lastLiveSig = null;
    try {
      await this.session.send(text);
    } catch (e) {
      this._stopSpinner();
      this._liveCommit();
      this.out.write(red(`error: ${e.message || e}`) + "\n");
    }
    // commit the live block with the final cost line as its status
    this._liveCommit(this._costStatus ? [{ text: this._costStatus, attr: ATTR.DIM }] : null);
    this.busy = false;
    this._printPrompt();
  }

  _printPrompt() {
    this._stopSpinner();
    // The prompt IS the user-turn label: the typed line stays in scrollback
    // as the single committed "you> …" record (echoing it again in
    // _runTurn duplicated every message).
    this.out.write(cyan(bold("you> ")));
  }

  // ---------------- live-region plumbing ----------------

  // Region content for the current assistant segment: completed lines + the
  // partial line, with the magenta "ShipDock> " header on the first
  // non-empty line (leading blank lines from the model stay blank).
  _regionLines() {
    const lines = [...this._segLines];
    const partial = this._md ? this._md.partialLines() : null;
    if (partial) lines.push(partial);
    const first = lines.findIndex((l) => l && l.some((s) => s.text));
    if (first === -1) return [];
    const firstText = lines[first].map((s) => s.text).join("");
    if (firstText.startsWith("┌")) {
      // Table-first segment: header on its own line so the border row
      // stays aligned (and never wraps from the extra header width).
      lines.splice(first, 0, [{ text: "ShipDock> ", attr: ATTR.MAGENTA | ATTR.BOLD }]);
    } else {
      lines[first] = [{ text: "ShipDock> ", attr: ATTR.MAGENTA | ATTR.BOLD }, ...lines[first]];
    }
    return lines;
  }

  _statusSegs() {
    if (this._costStatus) return [{ text: this._costStatus, attr: ATTR.DIM }];
    const frame = SPINNER_FRAMES[this.spinnerFrame];
    return [{ text: frame + " " + this._statusLabel + this._elapsedSuffix(), attr: ATTR.DIM }];
  }

  // Redraw the live region (no-op when nothing changed since the last frame).
  _liveRefresh() {
    if (!this._liveOK || !this.live.isActive) return;
    const lines = this._regionLines();
    const status = this._statusSegs();
    const last = lines.length ? lines[lines.length - 1] : null;
    const sig =
      lines.length +
      ":" +
      (last ? last.map((s) => s.text).join("") : "") +
      "|" +
      status.map((s) => s.text).join("");
    if (sig === this._lastLiveSig) return;
    this._lastLiveSig = sig;
    this.live.update(lines, status);
  }

  // Commit the live block to history. statusSegs = final status line, or null
  // to commit with a blank one (acts as a separator).
  _liveCommit(statusSegs = null) {
    if (!this._liveOK || !this.live.isActive) { this._segLines = []; return; }
    this._finalizeMd();
    this.live.update(this._regionLines(), statusSegs || []);
    this.live.release();
    this._lastLiveSig = null;
    // The segment is consumed. Clearing _segLines keeps a recovery retry
    // (or the next turn) from re-rendering this segment's text above the
    // new answer — the retry-replay half of the stale-response bug.
    // _finalizeMd already folded any markdown tail into _segLines for the
    // render above, so nothing pending is lost.
    this._segLines = [];
  }

  _finalizeMd() {
    if (this._md) {
      for (const l of this._md.finishAllLines()) this._segLines.push(l);
      this._md = null;
    }
  }

  // Start a fresh assistant segment (clears streamed content + markdown).
  // The "running tool" region and gaps between segments show no content, so
  // the stale block never re-renders in a new region.
  _resetSegment() {
    if (this._md) {
      const tail = this._md.finishAllLines();
      this._md = null;
      if (tail.length) {
        if (this._liveOK) {
          // Normally unreachable: _liveCommit/_finalizeMd already flushed
          // into _segLines before _resetSegment runs in live mode.
          for (const l of tail) this._segLines.push(l);
        } else {
          // Non-live writes are immediate: flush a buffered (possibly
          // partial) table as rendered lines instead of discarding it —
          // the unflushed-buffer path used to drop rows or leak raw pipes.
          if (!this._assistantHeaderShown) {
            this.out.write(magenta(bold("ShipDock> ")));
            this._assistantHeaderShown = true;
          }
          this.out.write(tail.map(segsToAnsi).join("\n") + "\n");
        }
      }
    }
    this._segLines = [];
  }

  // ---------------- spinner ----------------

  _elapsedSuffix() {
    if (!this._spinnerStartedAt) return "";
    const s = Math.floor((Date.now() - this._spinnerStartedAt) / 1000);
    return s >= 2 ? ` (${s}s)` : "";
  }

  _startSpinner(label = "thinking…") {
    this._stopSpinner();
    this._statusLabel = label;
    this._spinnerStartedAt = Date.now();
    if (this._liveOK) {
      if (!this.live.isActive) this.live.begin(); // status must render before first output too
      this.spinnerTimer = setInterval(() => {
        this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
        if (this.live.isActive) this._liveRefresh();
      }, 90);
      this.spinnerTimer.unref && this.spinnerTimer.unref();
      this._liveRefresh();
    } else if (process.stdout.isTTY) {
      this.spinnerVisible = true;
      this.out.write(label);
      this.spinnerTimer = setInterval(() => {
        this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
        this.out.write("\r" + CLEAR_LINE + this.spinnerFrame + " " + this._statusLabel + this._elapsedSuffix());
      }, 90);
      this.spinnerTimer.unref && this.spinnerTimer.unref();
    }
  }

  _stopSpinner() {
    this._spinnerStartedAt = 0;
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.spinnerVisible) {
      this.out.write("\r" + CLEAR_LINE);
      this.spinnerVisible = false;
    }
  }

  // ---------------- ui event sink (Session) ----------------

  onText(delta) {
    // A-12: streamed model text is untrusted — never let its escape
    // sequences reach the terminal (see util.stripTerminalEscapes).
    delta = stripTerminalEscapes(delta);
    this._stopSpinner();
    if (!this._md) this._md = new MarkdownStream();
    const newLines = this._md.pushLines(delta);
    for (const l of newLines) this._segLines.push(l);
    if (this._liveOK) {
      if (!this.live.isActive) this.live.begin();
      this._liveRefresh();
    } else {
      if (!this._assistantHeaderShown) {
        this.out.write(magenta(bold("ShipDock> ")));
        this._assistantHeaderShown = true;
      }
      if (newLines.length) this.out.write(newLines.map(segsToAnsi).join("\n") + "\n");
    }
  }

  onAssistantDone() {
    if (this._md) {
      const tail = this._md.finishAllLines();
      this._md = null;
      if (tail.length) {
        if (this._liveOK) {
          for (const l of tail) this._segLines.push(l);
          this._liveRefresh();
        } else {
          this.out.write(tail.map(segsToAnsi).join("\n") + "\n");
        }
      }
    }
  }

  onToolStart(tool, args) {
    this._stopSpinner();
    this._liveCommit(); // assistant block → history (blank separator)
    this._resetSegment(); // running region shows status only, no content
    let argsStr;
    try {
      argsStr = JSON.stringify(args || {});
    } catch {
      argsStr = "{}";
    }
    argsStr = stripTerminalEscapes(argsStr); // A-12: tool args are model-controlled
    if (argsStr.length > 80) argsStr = argsStr.slice(0, 77) + "…";
    this._toolOutSeq += 1;
    this._toolOutputs.push({ id: this._toolOutSeq, tool: tool.name, args: argsStr, full: "" });
    if (this._toolOutputs.length > 30) this._toolOutputs.shift();
    this.out.write(`  ${bold(cyan(tool.name))}${dim(`(${argsStr})`)} ${dim(`[${this._toolOutSeq}]`)}\n`);
    if (this._liveOK) this.live.begin();
    this._startSpinner("running " + tool.name + "…");
  }

  onToolEnd(tool, args, result) {
    this._stopSpinner();
    // A-12: strip once — covers both the inline preview and the stored
    // full output shown later by /out.
    const r = stripTerminalEscapes(result);
    const last = this._toolOutputs[this._toolOutputs.length - 1];
    if (last && last.tool === tool.name) last.full = r;
    this._liveCommit(); // "running…" block → history
    this._resetSegment(); // next assistant text starts a fresh segment
    const first = r.split("\n")[0].slice(0, 120);
    const more = (r.length > 120 || r.includes("\n")) && last ? dim(` (more: /out ${last.id})`) : "";
    if (r.startsWith("ERROR")) {
      this.out.write(`    ${red("›")} ${red(first)}\n`);
    } else {
      this.out.write(`    ${dim("›")} ${first}${more}\n`);
    }
    if (this._liveOK) this.live.begin();
    this._startSpinner("thinking…");
  }

  onInfo(msg) {
    this._stopSpinner();
    this._liveCommit();
    this.out.write(cyan(stripTerminalEscapes(msg)) + "\n"); // A-12 (info = cyan)
  }

  // Colour contract: warnings/uncertainty = yellow, failures = red
  // (onError). Session routes provider errors to onError, notices to onWarn.
  onWarn(msg) {
    this._stopSpinner();
    this._liveCommit();
    this.out.write(yellow(stripTerminalEscapes(msg)) + "\n"); // A-12
  }

  onError(msg) {
    this._stopSpinner();
    this._liveCommit();
    this.out.write(red(stripTerminalEscapes(msg)) + "\n"); // A-12
  }

  onStatus(msg) {
    const m = String(msg);
    if (m.includes("tok")) {
      // per-turn cost footer — becomes the live block's final status line
      this._costStatus = m;
      if (this._liveOK && this.live.isActive) {
        this._stopSpinner();
        this._liveRefresh();
      } else if (!this._liveOK) {
        this.out.write("\n" + gray("  " + m) + "\n");
      }
      return;
    }
    // "thinking… (step n/total)" / "done" → spinner label. Stored in both
    // modes even while the live region is inactive, so the first render
    // (and the legacy tick) already show the current step.
    this._statusLabel = m === "done" ? "finishing…" : m;
    if (this._liveOK && this.live.isActive) this._liveRefresh();
  }

  async promptApproval(name, args) {
    this._stopSpinner();
    this._liveCommit();
    let target = "";
    try {
      target = JSON.stringify(args || {});
    } catch {
      target = "{}";
    }
    // A-12 + A-14: strip escapes, and NEVER truncate the approval
    // target — a hidden tail is how a benign-looking prefix smuggles
    // a destructive suffix past the user. Long targets are shown in
    // full, wrapped across lines.
    target = stripTerminalEscapes(target);
    const innerW = Math.max(24, Math.min(COLUMNS() - 8, 96));
    const bodyLines = wrap(`${name}(${target})`, innerW).split("\n");
    const keysText = "[y]es   [n]o   [a]lways";
    const boxW = Math.max(...bodyLines.map((l) => l.length), keysText.length, `approve ${name}`.length);
    const top = `  ${yellow("┌─")} ${yellow(`approve ${name}`)} ${yellow("─".repeat(Math.max(1, boxW - name.length - 8)))}`;
    const rows = bodyLines.map((l) => `  ${yellow("│")} ${l.padEnd(boxW)}`);
    const keys = `  ${yellow("│")} ${yellow("[y]")}es   ${yellow("[n]")}o   ${yellow("[a]")}lways`;
    const bot = `  ${yellow("└" + "─".repeat(boxW + 2))}`;
    this.out.write(top + "\n" + rows.join("\n") + "\n" + keys + "\n" + bot + "\n");
    const ans = await this._readChar();
    this.out.write("\n"); // next output starts on a fresh line
    return ans;
  }

  _readChar() {
    return new Promise((resolve) => {
      this.charMode = true;
      this.charResolve = (ch) => {
        if (ch === "y") resolve(true);
        else if (ch === "a") {
          // always for this tool (session handles via return true + marker)
          resolve("always");
        } else resolve(false);
      };
    });
  }

  _endCharMode() {
    this.charMode = false;
  }

  // ---------------- lifecycle ----------------

  async start() {
    const s = this.session;
    this.running = true;
    this.out.write(
      bold(`ShipDock ${VERSION}`) +
        dim("  —  local Roblox dev environment  ") +
        cyan(s.model) +
        dim(`  (${s.providerName})  ·  ${s.cwd}`) +
        "\n"
    );
    this.out.write(this._studioStatusText() + "\n");
    if (!s.cfg._apiKeyPresent) {
      this.out.write(red("  no API key found — run `shipdock login` or set GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY (free keys work: aistudio.google.com, console.groq.com, openrouter.ai)") + "\n");
    }
    this.out.write(dim("  /help for commands · Ctrl+C aborts a turn · Ctrl+D exits") + "\n\n");

    if (process.platform === "win32" && process.stdin.isTTY) {
      // Verify raw mode is actually available (legacy conhost can claim a TTY
      // but not support raw mode — the TUI would be unusable there).
      try {
        process.stdin.setRawMode(true);
        process.stdin.setRawMode(false);
      } catch {
        this.out.write(
          red("Windows: raw terminal mode is unavailable (legacy console).\n") +
            dim("  Run ShipDock in Windows Terminal (or PowerShell 7+), or use `shipdock chat -m \"...\"` for one-shot mode.\n")
        );
        process.exit(1);
      }
    }
    if (process.stdin.isTTY) {
      this._setRaw(true);
      process.stdin.on("data", (c) => this._onData(c));
      if (this._liveOK) {
        this._onResize = () => {
          if (this.live.isActive) {
            this.live.eraseOnResize();
            this._lastLiveSig = null;
          }
        };
        process.stdout.on("resize", this._onResize);
      }
      this._printPrompt();
      return true;
    }
    this.out.write(dim("(stdin is not a TTY — use `shipdock chat -m \"prompt\"` for one-shot mode)") + "\n");
    this.stop();
    return false;
  }

  stop() {
    this.running = false;
    this._stopSpinner();
    this._liveCommit();
    if (this._onResize) {
      process.stdout.removeListener("resize", this._onResize);
      this._onResize = null;
    }
    this._setRaw(false);
    process.stdin.removeAllListeners("data");
  }
}
