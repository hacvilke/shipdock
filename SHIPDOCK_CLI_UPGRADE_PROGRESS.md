# ShipDock CLI/TUI Upgrade — Progress

Started 2026-12-21. Spec: 7 stages (audit → table renderer → evidence-based
inspection reports → context budgeting/provider recovery → binary reliability
→ output consistency → full regression). Constraints preserved throughout:
zero runtime dependencies, local-first BYOK, provider compatibility,
Windows/macOS/Linux, Node architecture, custom ANSI renderer, existing
identity/colors/spacing/streaming behavior.

Baseline before this upgrade: local HEAD `67de5e6` (0.29.4, unpushed),
full CLI suite **386 pass / 0 fail / 1 skipped (387)**.

## Stage 1 — Audit (done, no code changes)

Findings that shaped the later stages:

- **`cli/src/tui/markdown.js` had no table handling at all.** Pipe tables
  passed through raw; the terminal wrapped them mid-cell, producing the
  garbled multi-line output in the user's session paste. → Stage 2.
- **LiveRegion (`frame.js`) is an append model**: lines already shown are
  immutable scrollback; only the last (partial) line is rewritten in place.
  A table's column widths depend on rows not yet streamed, so tables must
  be buffered and flushed as one laid-out block — never emitted row-by-row.
  → Stage 2 design constraint.
- **`cli/src/tui/tui.js` prepends a `ShipDock> ` header to the first line**
  of each segment. For a table-first segment that would offset/wrap the
  border row. Handled in Stage 2.
- **Binary ZSTD**: sandbox Node v20.20.2 has no `node:zlib` ZSTD API.
  `cli/src/place/binary.js` already decodes ZSTD via an external `zstd`
  CLI when found on PATH/`SHIPDOCK_ZSTD_BIN`, else throws a diagnostic
  error with a chunk inventory + conversion fixes (good bones). The user's
  Windows install failed because no `zstd` was discoverable. Node ≥22.15
  gains a built-in (`zlib.zstdDecompress`) — Stage 5 adds that path plus
  clearer capability reporting.
- **Place index warnings already carry evidence fields**
  (`evidence: "static"`, `confidence: "static-literal"`, `level`) in
  `cli/src/place/index.js` — good bones for Stage 3's
  Verified/Inferred/Potential/Unknown classification. `renderIndexText`
  caps warnings at 30 lines.
- **Context**: `cli/src/context.js` `compressHistory()` already drops
  oldest whole turns to a char/token budget and inserts a digest of the
  dropped turns. Session layer retried 413 once by unloading deferred
  tools (0.29.0). But the user's session still hit Groq free-tier TPM 413s
  (`Limit 8000, Requested 8900`, then `10585`) after a ~37k-instance
  inspect: no pre-send size estimate, tool results/history can regrow the
  request past the retry. → Stage 4.
- **Evidence hallucination observed live**: the assistant asserted "No
  scripts…", "Enemies/AI: None" from script-*name* absence. Absence of a
  name is not evidence of absence (dynamic names, ModuleScripts, runtime
  creation). → Stage 3 (report structure + guidance), not just rendering.

## Stage 2 — Terminal table renderer (done)

Files changed:

- **`cli/src/tui/table.js` (new, ~290 lines)** — dependency-free layout
  engine:
  - `layoutTable()` — natural visible widths, widest-first shrink-to-fit
    against terminal width, min column 4, stacked key/value fallback when
    even minimum columns exceed the budget. Never exceeds terminal width.
  - `visibleWidth()` / `wrapVisible()` — ANSI-aware and Unicode-aware
    (East Asian wide + emoji = 2 cells, combining marks/ZWJ = 0).
  - Word-aware wrapping, multi-line cells (`\n`), left/right/center
    alignment, ellipsis cap per cell (`maxCellLines`), row cap with
    "… and N more rows" (`maxRows`).
  - `renderTableSegments()` for the LiveRegion and `renderTableText()` for
    plain/command output — one layout, two emitters.
  - `parseMarkdownTable()` / `splitRow()` — GFM-style parsing: optional
    leading/trailing pipes, `:---` / `:---:` / `---:` alignment, escaped
    `\|`, ragged rows padded, collection stops at first pipe-less line.
- **`cli/src/tui/markdown.js`** — streaming integration:
  - Pipe lines are held as a possible table header until the next line
    proves/disproves a separator row; confirmed tables buffer raw and
    flush as one laid-out block at the first non-pipe line, fence, or
    segment end. Prose lines containing `|` pass through untouched (one
    line of holdback latency); fenced content is never treated as a table.
  - `partialLines()` returns null while buffering (no raw pipe line is
    ever shown growing).
  - New `finishAllLines()` flushes table + partial line as multiple
    segment lines; `finishLines()` keeps its legacy single-line contract.
    String-mode `finish()` now uses `finishAllLines()`.
  - Inline markers (`**bold**`, `` `code` ``, `~~strike~~`, links) are
    stripped to visible text inside cells before layout.
- **`cli/src/tui/tui.js`** — `_finalizeMd()` and `onAssistantDone()` use
  `finishAllLines()`; `_regionLines()` puts the `ShipDock> ` header on its
  own line when the segment's first line is a table border (┌), so the
  border stays aligned and cannot wrap from the header width.
- **`cli/test/table.test.js` (new, 11 tests)** — layout fit/alignment at
  widths 80/60/48/40/30, stacked fallback, headerless/empty/multiline
  cells, row cap, ellipsis cap, ANSI/emoji/CJK widths, Markdown parsing
  edge cases, streaming hold-back + flush, prose-pipe and fence isolation,
  inline stripping, segment attrs.

Tests run: `node --test test/table.test.js` → **11/11 pass**.
Focused `tui.test.js` + `tui-live.test.js` → **10/10 pass**.
Full suite → **397 pass / 0 fail / 1 skipped (398)** (baseline 386/0/1;
+11 new, zero regressions).

Known limitations (Stage 2):

- A multi-row table is invisible while streaming and appears whole when it
  ends. Necessary: widths need all rows, and shown lines are immutable.
- A terminal **resize mid-turn** re-renders segment lines at the old table
  width; an over-wide table line would wrap awkwardly until the turn ends.
  Committed scrollback is unaffected.
- Cells render plain (inline bold/code styling stripped) — deliberate for
  correct width math in v1.

## Stage 3 — Evidence-based inspection reports (next)
