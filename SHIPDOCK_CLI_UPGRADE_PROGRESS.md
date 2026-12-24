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

## Stage 3 — Evidence-based inspection reports (done)

Files changed:

- **`cli/src/place/report.js` (new)** — reusable report generator (not
  templates): `buildInspectionReport(index, meta)` produces a structured
  12-section report object; `buildPartialReport(inventory, meta)` covers
  undecoded binaries; `renderInspectionText(report, {tableStyle})` renders
  Markdown (tool/model-facing; the TUI boxes the tables via Stage 2) or
  box tables + wrapped prose (direct terminal output).
  - Fixed order, always present: 1 Source & format · 2 Scale snapshot
    (class table) · 3 Verified structure · 4 Scripts inventory (capped) ·
    5 Systems detected (Inferred) · 6 Remotes & bindables (flow-status
    table, dangling flagged) · 7 UI surfaces · 8 Services & DataStores
    (literal evidence + script paths) · 9 Feature evidence matrix ·
    10 Warnings & risks · 11 Unknowns & limits · 12 Suggested next reads.
    Empty sections state `Unknown — <why>`; nothing is invented to fill one.
  - **Feature probes** (13 capabilities) classify from real indexer signals
    only: service literals (`servicesUsed`), `GetDataStore` names, remote
    flows, UI/class presence, heuristic systems, path-token hints.
    Verified = static literal/instance fact with path; Inferred =
    structural signal (rigs present, control undetermined); Potential =
    name hint only; Unknown = no signal, always with an explicit
    non-conclusion ("enemies/AI are NOT ruled out: they may be spawned in
    code, use dynamic names, or live outside this file"). Token matching is
    segment/camelCase equality — "AvailableSounds" does not match "ai".
    A passive-evidence mechanism stops a Verified side-fact (persistence
    exists) from upgrading a capability row (economy) past Potential.
  - §11 derives limits from actual gaps: unreadable/bytecode scripts,
    dynamic/unresolved requires, code-created instances, variable-name
    remote ops, no runtime observation (qualified when a Studio overlay
    marks items runtime-confirmed).
  - Partial (ZSTD-undecoded) reports: header facts (instance/class counts,
    chunk inventory by kind/compression) are Verified; all content sections
    Unknown with the reason + fixes (zstd CLI / `SHIPDOCK_ZSTD_BIN` /
    Node ≥22.15 / .rbxlx re-save / Rojo LZ4). Never pretends decode happened.
- **`cli/src/tools/place.js`** — `place_inspect` now returns the report
  (was `renderIndexText`); ZSTD files return the partial report instead of
  throwing. New optional `section` param (id or 1–12) returns one section
  with full detail. Reports are cached per path (mtime/size/overlay
  validated; separate summary/full slots) so section expansion preserves
  the raw data for later turns (user req. 7/8) without re-indexing.
  Default caps keep the model-facing text lean (~<10k chars on large places;
  full tool output remains available via the TUI `/out` buffer).
- **`cli/src/tui/tui.js`** — `/place` command prints the report in box
  style; ZSTD files print the partial report instead of a bare error.
- **`cli/src/session.js`** — system prompt gains a one-line evidence rule
  (Unknown ≠ no; cite only tool-returned facts; never invent line
  numbers/runtime observations). Initially +549 chars tripped the prompt
  budget test (7,914 > 7,800) — additions were tightened instead of raising
  the ceiling. Prompt still ≤7,800 chars.
- **`cli/test/report.test.js` (new, 8 tests)** — fixture integration (12
  sections in order, old assertions' paths preserved), matrix vocabulary +
  non-conclusion discipline, probe classification cases (Potential/Inferred/
  Verified + token-equality), empty-index report, partial report honesty,
  box width fit, tool section/runtime behavior, and a child-process ZSTD
  test (`SHIPDOCK_ZSTD_BIN` pointed at a missing binary) proving the tool
  returns a partial report rather than throwing.

Tests run: `node --test test/report.test.js` → **8/8 pass**.
Full suite → **405 pass / 0 fail / 1 skipped (406)** (Stage 2: 397/0/1;
+8 new, zero regressions; one prompt-budget failure found and fixed by
trimming, not by raising the budget).

Known limitations (Stage 3):

- Probes read indexer facts only; a capability implemented entirely with
  dynamic strings/variables legitimately lands on Unknown (by design —
  §12 suggests the reads that would settle it).
- `renderIndexText` still exists for compat but is no longer used by
  `place_inspect` or `/place`; Stage 5 may retire or unify it.

## Stage 4 — Context budgeting & provider-error recovery (done)

Root cause of the live Groq failures: after a ~37k-instance inspect, the
conversation alone (system ≈1.9k tok + core tools ≈0.9k + history with
10k-char tool results) exceeded Groq free's 8,000 TPM cap, and the only
recovery was one unload-retry that didn't shrink history at all.

Files changed:

- **`cli/src/providers/errors.js`** — `ProviderError` gains a `detail`
  payload. Classification upgrades: 413 TPM bodies parse
  `Limit N, Requested M` → `subkind:"tpm"` + token counts (retryable after
  refill; generic 413 → `subkind:"payload"`); context-window overflow
  400s ("maximum context length…") → `too_large/context` instead of
  `bad_request`; 429s carry `retryAfterSeconds`. The OpenAI-compatible
  adapter's 429 path now also emits detail (tpm/rpm/tpd/rpd subkinds).
- **`cli/src/agent.js`** — provider errors return `errorDetail` to the
  session; compaction window now also honors the session-learned budget
  (`cfg._sessionBudgetTokens`, the tightest known constraint).
- **`cli/src/session.js`** —
  - `tokenBudgetTokens()`: explicit `cfg.tokenBudget` /
    `SHIPDOCK_TOKEN_BUDGET` wins; else min(learned TPM cap, `cfg.tpmLimit`,
    85% of known window); 0 = unknown.
  - `estimateRequestTokens()`: system + tools + history (chars/4, always
    labelled estimate).
  - `_fitToBudget()`: pre-send fit when a budget is known — unload searched
    tools, then digest-preserving history compression — each reduction
    announced via `onWarn` with before/after token figures.
  - `_recoverIfNeeded()`: bounded (≤3 retries) recovery replacing the old
    single-shot unload-retry. Order: learn TPM cap from the error → unload
    searched tools (413s) → backoff waits for rate limits (Retry-After or
    5s→10s→20s ladder, abortable) → history compression → hard-truncate
    oversized history tool results (error lines preserved; full text stays
    in `/out`). Persistent failure ends with a plain explanation (caps
    refill ~1 min / daily caps reset midnight UTC; switch yourself via
    `/model`). Never retries forever, never discards silently, never
    switches models. History/tool state preserved throughout (digest keeps
    objectives/errors/decisions — verified pre-existing in `context.js`).
- **`cli/src/tui/tui.js`** — new `/context` command: component table
  (system prompt / tools sent / history / total, chars/4 estimates) +
  budget lines (known window, learned TPM cap, effective budget + headroom)
  + provider-reported session usage. Listed in `/help`.
- **`cli/test/context_budget.test.js` (new, 9 tests)** + one strengthened
  assertion in `providers.test.js` (TPM 413 now `retryable:true` with
  parsed detail — the documented semantic refinement). Tests cover TPM
  learning + wait + retry, context-overflow compression with digest,
  payload-413 unload rung (old behavior preserved), bounded persistent
  failure (≤4 calls, conversation intact, no silent switch), pre-send fit,
  budget precedence, classification, and `/context` rendering.
  Two regressions were caught and fixed during development: the 413 E2E in
  `payload_budget.test.js` (unload-first ordering restored) and a
  busy-spin in the abortable sleep under stubbed timers (now accumulates
  slices).

Tests run: `node --test test/context_budget.test.js` → **9/9 pass**.
Full suite → **414 pass / 0 fail / 1 skipped (415)** (Stage 3: 405/0/1;
+9 new, zero regressions).

Known limitations (Stage 4):

- Estimates are chars/4 (±~20% on some payloads); budgets carry headroom
  (85% of window; TPM learning is exact from provider numbers).
- Recovery re-runs the turn (pre-existing 413-retry semantics): if a turn
  fails mid-flight after side-effecting tool calls, the retry replays the
  iteration. Writes are approval-gated and the agent surfaces errors;
  replay risk is unchanged from 0.29.x and bounded to ≤3 retries.
- Waits are capped (60s per wait, ≤3 attempts ≈ ≤3 min worst case) so a
  turn can never hang indefinitely on rate limits.

## Stage 5 — Binary parsing reliability (done)

Audit result: the format layer was already file-safe in most respects
(LZ4 decoder bounds-checked, atomic writes, verify-by-reparse, honest
ZSTD inventory errors). Gaps fixed:

Files changed:

- **`cli/src/place/binary.js`** —
  - **Built-in ZSTD**: Node ≥22.15's `zlib.zstdDecompressSync` /
    `zstdCompressSync` are now feature-detected and preferred, falling
    back to the external `zstd` CLI, then to the honest
    inventory+guidance error. (Sandbox Node is v20, so the built-in path
    is code-reviewed + feature-gated but not executable here; the CLI
    path is fully tested.) New exports: `findZstdBuiltin()`,
    `zstdDecoderAvailable()`, `zstdCompressAvailable()`, `zstdCompress()`,
    `binaryCapabilities()` (node version, xml/lz4/uncompressed always true,
    zstd {builtin, cli, decode, encode} — exactly what this install can do).
  - **Cursor hardening**: all readers bounds-check via `_need()` and throw
    actionable Errors ("unexpected end of binary chunk data at offset N
    (need M byte(s), K left) — corrupt or truncated file?") instead of
    silent `undefined` reads / clamped slices / raw RangeErrors.
    `deinterleave()` rejects implausible record counts before allocating
    by them (corrupt-header OOM guard).
- **`cli/src/place/binary-write.js`** — write-side ZSTD now uses the shared
  `binary.js` encoder (built-in → CLI); the duplicated local implementation
  was deleted. Encoder-missing errors mention Node ≥22.15.
- **`cli/src/place/build.js`** — **verify-before-write** on all three paths
  (XML, binary surgery, native serializer): the serialized bytes are
  re-parsed and verified in memory first; `writeFileAtomicSync` only runs
  after verification passes, so a failed build can never replace a good
  existing file (previously the write preceded verification).
- **`cli/bin/shipdock.js`** — `doctor`'s place-engine line now reports the
  actual ZSTD route (Node built-in vs CLI path vs inventory-only).
- **`cli/test/binary_reliability.test.js` (new, 8 tests)** — capability
  truthfulness + zstd round-trip; fresh-process no-decoder test
  (`SHIPDOCK_ZSTD_BIN`→missing) proving the honest
  `ZSTD_UNSUPPORTED` error with inventory; truncated/corrupt-length/
  bad-signature/empty/truncated-XML inputs all fail with clean Errors;
  24-flip deterministic corruption fuzz-lite (parse-or-clean-throw, no
  hangs); failed zstd build leaves the sentinel original byte-identical;
  lz4/none/XML builds verify and round-trip.

Tests run: `node --test test/binary_reliability.test.js` → **8/8 pass**;
existing `place.test.js` (42) unaffected. Full suite →
**422 pass / 0 fail / 1 skipped (423)** (Stage 4: 414/0/1; +8 new).

Known limitations (Stage 5, documented honestly):

- On Node <22.15 without the `zstd` CLI, ZSTD files still cannot be
  decoded (zero-dep pure-JS ZSTD remains out of scope); Stage 3's partial
  report covers this case end-to-end. The user's Windows failure mode is
  addressed by: built-in on modern Node, clearer doctor output, and the
  partial report instead of a dead-end error.
- The built-in ZSTD path cannot be exercised on this sandbox's Node 20;
  it is feature-detected and falls back safely. First run on Node ≥22.15
  should sanity-check `shipdock doctor`'s engine line.

## Stage 6 — Output consistency (done)

Colour contract enforced everywhere: green = success, yellow =
warnings/uncertainty, red = failures, cyan = info, dim = secondary detail.
Audit found most CLI surfaces already compliant (doctor ●/○ marks,
build ✓ + [warn] yellows, lint PASS/FAIL, analyze ok/FAIL, publish
using yellow for live-version warnings). Fixes:

Files changed:

- **`cli/bin/shipdock.js`** — `shipdock inspect` now prints the unified
  12-section report (box tables) instead of the old flat index text;
  undecodable ZSTD prints the partial report (exit code 2 retained);
  `--json` still dumps the raw index; `--all` maps to uncapped report
  limits. One-shot chat UI: `onWarn` yellow + new `onError` red +
  `onInfo` cyan (was red/gray).
- **`cli/src/tui/tui.js`** — `onWarn` is now yellow (was red), new
  `onError` is red, `onInfo` is cyan (was gray). Provider failures route
  to `onError`; notices/recovery messages stay yellow `onWarn`.
- **`cli/src/session.js`** — agent `onError` prefers `ui.onError`,
  falling back to `onWarn` for UIs without it (existing stub UIs and the
  config test's expectations preserved).
- **`cli/src/place/index.js`** — deleted `renderIndexText` (73 lines);
  after the CLI switch it had no remaining callers (verified by grep
  across src/bin/test/server). One rendering path for inspections now:
  `report.js`.
- **`cli/test/tui.test.js`** — color-contract test (warn 33 / error 31 /
  info 36, env-scrubbed for determinism).

Tests run: focused (tui, tui-live, config, context_budget, report,
place) → **75/75 pass**. Full suite → **423 pass / 0 fail / 1 skipped
(424)** (Stage 5: 422/0/1; +1 new). CLI inspect smoke-tested against the
fixture (box tables render at fallback width 80).

Deliberately unchanged: banner/identity (`ShipDock>` magenta header,
tool lines cyan name + dim args — user-directed, no glyph markers),
spinner behavior (0.29.4), plain `diff`/`context` renderers (structured
text with `--json` companions already).

## Stage 7 — Full regression & release (done)

No new features; verification and release prep.

- **Full CLI suite**: 424 tests — see final run below.
- **Server suite**: `server/` → **26/26 pass** (untouched by this upgrade).
- **Lua sources**: untouched (verified via `git diff 67de5e6..HEAD` — no
  `.lua` files); luau-analyze/rojo toolchain absent in the sandbox
  (`/tmp/bin` wiped), not re-run. No Lua behavior changed.
- **Manual smokes**: `shipdock inspect` on the fixture (unified report,
  box tables at width 80), `shipdock doctor` (truthful ZSTD capability
  line: "decoded (zstd CLI)" on this sandbox).
- **Version**: `cli/package.json` 0.29.4 → **0.30.0**; CHANGELOG entry
  added (notes it folds in the previously unreleased 0.29.4 spinner fix).

### Definition of done — evidence map

| Criterion | Evidence |
|---|---|
| Aligned Markdown tables | Stage 2 (`0163192`); `table.test.js` 11 tests incl. width-fit at 80/60/48/40/30, emoji/CJK widths, streaming hold-back+flush |
| Readable long reports | Stage 3 section caps + `place_inspect {section}` full-detail retrieval + TUI `/out` retention of full tool output |
| Evidence classifications | Stage 3 (`791504b`); `report.test.js` 8 tests incl. the live-session regression (AI row = Unknown/NOT ruled out, never "None") |
| Inspections don't blow TPM | Report default caps keep model-facing text ≲10k chars; Stage 4 pre-send fit + learned TPM budgets; `payload_budget` ceilings still enforced (prompt ≤7,800 chars) |
| Recoverable provider errors handled | Stage 4 (`a03e631`); `context_budget.test.js` 9 tests: TPM learn→wait→retry, context-overflow compression, bounded failure with explanation |
| Binary capability truthful | Stage 5 (`18334f1`); `binary_reliability.test.js` 8 tests; doctor + partial reports state decode route exactly |
| Existing functionality/tests intact | Per-stage full runs (386→397→405→414→422→423 pass, 0 fail throughout); Stage 6 (`f4cfaec`) 423/0/1; server 26/26 |

### Final test counts

- Baseline (start): CLI **386 pass / 0 fail / 1 skipped (387)**.
- Final (0.30.0): CLI **423 pass / 0 fail / 1 skipped (424)**; server
  **26/26**. Net +37 CLI tests, zero regressions at any stage gate.

### Remaining limitations (carried, documented per stage)

- Tables appear whole when streaming completes (layout needs all rows;
  shown lines are immutable). Terminal resize mid-turn can cosmetically
  rewrap one table line until the turn ends.
- Node built-in ZSTD path is feature-gated but unexecutable on the
  sandbox's Node 20; verified by code inspection + CLI-path tests.
  On Node <22.15 without the `zstd` CLI, ZSTD files get the partial
  report (by design — never a pretend decode).
- Provider-error recovery replays the turn (pre-existing 413-retry
  semantics); bounded to ≤3 retries, always announced.
- A-17 live-Studio gate remains OPEN (mock-verified only, as always).

**Upgrade complete.** Local HEAD carries Stages 2–7 on top of 0.29.4;
not pushed/published (awaiting maintainer credentials).
