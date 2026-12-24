# Changelog

All user-facing changes. Dates are the build date, not a public release —
ShipDock (formerly RoForge) is pre-1.0.

## 0.31.2 — 2026-12-21 — Request pipeline reliability: no stale answers, fewer false rate-limit failures

Fixes the failure cascade where a rate-limited turn could replay the
previous answer, and where per-minute token caps rejected requests
before they started. No commands or config formats changed.

- Terminal display: a failed attempt's partial text is no longer
  re-rendered above the recovery answer, and the previous turn's
  answer can no longer reappear inside a later turn.
- Each request's output-token allowance is now fitted to the known
  per-minute budget (input + output combined), so requests on
  low-TPM routes (e.g. Groq free tier) are no longer rejected for a
  `max_tokens` value that never had room to run.
- Error messages now describe per-minute token caps accurately
  (input + output combined), and say whether tools/history were
  actually modified — no more false "nothing was discarded" claims.
- Recovery after a too-large failure unloads only the tools loaded
  during that turn first; tools loaded in earlier turns are kept.
- Tool discovery loads fewer, better-matched tools and returns compact
  parameter signatures instead of full schemas (which would be billed
  again in the next request's tool definitions).
- Identical provider errors print once per turn instead of once per
  retry attempt.

## 0.31.1 — 2026-12-21 — Rendering fix: Markdown tables and headings in every output path

Fixes raw `|---|` tables, raw `#` heading markers, and width overflow
in live terminal output. No commands or config formats changed.

- One-shot `shipdock chat` now streams through the same Markdown
  renderer as the TUI (it previously wrote model text raw).
- Headings render as bold text without `#` markers; italic (`*text*`)
  renders with an italic style instead of literal asterisks.
- Live-region wrapping measures visible width (Unicode/emoji/CJK
  aware), so wide characters can no longer push lines past the
  terminal width.
- A buffered table interrupted by a tool call is flushed as a rendered
  table on segment reset instead of being discarded.
- System prompt gains a researched-facts rule: confident attributions
  only, the rest marked Unverified, web sources cited, no invented
  achievements/ownership/dates. Fitted to the existing prompt budget
  by trimming prompt verbosity (budget unchanged).
- Offline e2e demo fixed (stale pre-rename binary path).

## 0.31.0 — 2026-12-21 — Provider correctness: header-learned limits, billing stop-signals, smarter recovery

Research-first pass over provider behavior, verified against the
official OpenAI, Anthropic, Groq, OpenRouter, and Gemini docs. No
commands, config formats, or project data changed.

- Rate-limit ceilings learned from response headers: adapters record
  `x-ratelimit-*` / `anthropic-ratelimit-*` limit headers on every
  response, so requests are fitted to your route's real per-minute cap
  before the first failure instead of after a 413.
- Billing is not a rate limit: credits/spend/quota rejections (HTTP 402,
  billing-coded 429s) now classify as `billing` and end the turn
  immediately with top-up guidance — never waited on or resent.
  `x-should-retry: false` is honored as a hard stop. OpenRouter 402s
  branch on `error.metadata.limit_source` (in-flight budget = transient,
  credits/key-limit = billing).
- Recovery order fixed for TPM failures: searched tools unload and
  history shrinks (digest kept) before any wait; a single request larger
  than the route cap is reported with both numbers instead of being
  resent unchanged.
- Exact token counts where providers offer them: one calibration call
  per session at the budget decision boundary (Anthropic `count_tokens`
  / Gemini `countTokens`) replaces guesswork in fit checks. Anthropic
  requests now send a prompt-cache breakpoint on the static system
  prefix.
- Docs: CONTRIBUTING.md gains required pre-PR checks; new
  SHIPDOCK_EXPLAINED.md; skill provenance in cli/src/skills/SOURCES.md.

## 0.30.0 — 2026-12-21 — Tables, evidence reports, context budgeting, binary hardening

The CLI/TUI upgrade (7 stages). Includes the previously unreleased
0.29.4 spinner fix below.

- Terminal tables: assistant Markdown tables render as real aligned box
  tables fitted to the terminal width (ANSI/Unicode/emoji-aware widths,
  cell wrapping, alignment, narrow-terminal fallback) instead of raw
  pipes that wrapped into garbage.
- Evidence-based inspection: `place_inspect` returns a fixed 12-section
  report classifying findings Verified / Inferred / Potential / Unknown
  with paths and detection methods. A feature is never reported missing
  because a script name wasn't found. Undecodable ZSTD binaries return
  a partial header-level report instead of a dead-end error.
- Context budgeting: requests are fitted pre-send to a known budget
  (config, a per-minute cap learned from provider 413s, or 85% of the
  model window); 413/TPM/429 failures recover with bounded retries —
  unload searched tools, backoff waits, digest-preserving history
  compression — and explain themselves. New `/context` command shows
  the component-token breakdown. The model is never switched silently.
- Binary reliability: Node ≥22.15 built-in ZSTD decode/encode with CLI
  fallback (`binaryCapabilities()` reported by `shipdock doctor`),
  bounds-hardened chunk readers, malformed-file errors that say what's
  wrong, and verify-before-write builds so failures never clobber files.
- Output consistency: one inspection renderer across tool, TUI, and CLI;
  colour contract enforced (green success, yellow warnings, red
  failures, cyan info, dim secondary).

## 0.29.4 — 2026-12-21 — Spinner actually animates during thinking

The spinner only started after the first tool call, and in live
mode the status line didn't render at all until the first model
output — so during the long first-token wait (the common case)
nothing moved. The spinner now starts the moment a turn begins,
begins the live region so the status line is visible during pure
thinking, step labels (`thinking… (step 3/30)`) are stored even
before content arrives, and the legacy-mode tick follows the
current label.

## 0.29.3 — 2026-12-21 — User messages no longer print twice in the TUI

The raw-mode prompt echoed typed input at a `> ` prompt, then
_runTurn printed a second styled `you>` line — every message
appeared twice in scrollback. The prompt is now the styled
`you>` label itself and the echo is gone: typed lines commit
exactly once, in both live and legacy rendering. History
navigation and the Ctrl+C hint line use the same prompt.

## 0.29.2 — 2026-12-21 — No glyph markers beside tools; usage footer fixed properly

Tool lines drop the ⏺ marker (renders as tofu in common Windows
fonts and reads as decoration): bold cyan tool name, dim args.
Result lines use a plain dim ›. Fixed the 0.29.1 usage mapping —
the accumulator starts at 0 so the null check never fired; Groq
prompt/completion tokens now reach the session footer (↑/↓ no
longer read 0), with a mock-transport regression test. /doctor
gains a session line:↑/↓ tokens, context estimate vs window,
estimated cost.

## 0.29.1 — 2026-12-21 — TUI visual upgrade, usage fix, player-simulation skill

The TUI adopts the visual language of Claude Code/OpenCode without
changing its renderer or behavior: `⏺` tool calls with bold names and
dim args, `⎿` result lines, bold-magenta assistant header, cyan user
echo, a bordered approval box (full target still always shown — the
A-14 no-truncation guarantee is unchanged), diff coloring (+/-/@@)
in `/out` expansions, and elapsed seconds on the spinner
(`thinking… (7s)`). Fixed OpenAI-compatible usage reporting (Groq
`prompt_tokens` now maps to input tokens — the footer no longer
reads ↑0 ↓0). New `player-simulation` skill: test gameplay logic
with fake-player handler tests and Play-Solo auto-drives, with
honest limits (no headless Roblox client exists) and cleanup rules.

## 0.29.0 — 2026-12-21 — Deferred tool loading: first turn fits free-tier TPM caps

Sending all ~75 tool schemas on every request cost ~9,200 tokens
before the conversation started — over Groq free's 8,000 TPM cap,
so even "hi" failed with HTTP 413 whenever Studio was connected.
Tools now load in two tiers (the pattern used by Claude Code and
OpenCode's tool-search ecosystem): a small core set ships every
request, and the rest are deferred behind a `tool_search` meta-tool
that keyword-searches names/descriptions, loads matches for the
session, and returns their full schemas. First-turn overhead with
Studio connected drops to ~3,700 tokens. If a mid-session request
still crosses a provider's per-minute cap (HTTP 413 `too_large`),
searched tools unload automatically and the turn retries once with
the core set. `SHIPDOCK_LAZY_TOOLS=0` restores full-manifest mode.
The bridge plugin also normalizes legacy saved `127.0.0.1` URLs to
`localhost` on load/save, so existing installs self-heal against
HttpService's private-IP rejection. Plugin binaries rebuilt.

## 0.28.3 — 2026-12-21 — Bridge URL uses localhost; clearer port-busy guidance

The Studio bridge plugin could not connect out of the box: Roblox
HttpService rejects literal private IPs ("Request to
private/reserved IP addresses is not allowed"), so the plugin's
default URL and every CLI-printed bridge URL now use the
`localhost` hostname (the server still binds 127.0.0.1; only the
display/plugin default changed). Plugin binaries rebuilt. Running
`shipdock studio` and a `shipdock` chat at the same time also
failed confusingly ("bridge disabled") because both want port
8790: the chat now explains that a separate bridge process is
probably running and to close it with Ctrl+C, and `shipdock
studio` warns against launching a chat beside it.

## 0.28.2 — 2026-12-21 — First-turn payload fits free-tier TPM caps

On low-limit free tiers (e.g. Groq's 8,000 tokens/minute) a first
message could fail with HTTP 413 before any conversation: the fixed
overhead alone — system prompt plus tool definitions — measured
~9,100 tokens. The system prompt is condensed (doctrine preserved,
now ~6,500 chars) and its redundant full tool-name list removed;
tool descriptions and schema property text are trimmed throughout
(the fattest offenders first: `txn_apply`, `intel_*`, sync, place,
publishing). First-turn overhead without Studio is now ~7,200
tokens. HTTP 413 responses get a dedicated `too_large` error kind
with an actionable remedy (switch to a higher-limit model via
`/model`, or wait a minute) and are fallback-route eligible.
Payload-budget guardrail tests fail if the overhead regrows.

## 0.28.1 — 2026-12-21 — Rebuilt plugin binaries

Fresh `ShipDockBridge.rbxm`/`ShipDock.rbxm` builds from the cleaned
plugin source (Rojo 7.7.0); validator harnesses updated for the
renamed trees and the removed Pro modules; four stale tool
descriptions corrected. Plugin validation: luau-analyze clean
(20 files), PNG/DEFLATE validators valid, bridge smoke + 35 tool
calls OK, client smoke + 12 tool calls OK (stubbed-Studio harness).
Live-Studio verification still pending (needs a real Studio).

## 0.28.0 — 2026-12-21 — ShipDock cleanup: one brand, no paid tier

ShipDock is now the only name, everywhere: the `roforge` command
alias is removed (the binary is `shipdock`; install with
`npm i -g shipdock-cli`), the Studio plugins install as
`ShipDockBridge.rbxm`/`ShipDock.rbxm`, and user-facing text, docs,
and environment variables use ShipDock (legacy `ROFORGE_*` env vars
and the old `~/.roforge` config directory are still read silently
for compatibility). The paid entitlement system is removed
end-to-end: the `pro` command, the `forge_pro`,
`forge_pro_features`, `forge_cloud_snapshot`,
`forge_cloud_restore`, and `forge_team_share` bridge tools, the
closed-module loader seam, the plugin license fields, the HQ pass
storefront place, and the Pro license file. Limits that were gated
(export depth 10, import 2500 nodes, viewport 1920x1080) are now
the defaults for everyone. Internal Phase 3-5 planning/audit
documents and probe scripts are removed from the repo; `server/`
(self-hostable backend) is kept and rebranded to `shipdock-server`.
Suites: CLI 376 pass / 1 skipped / 377; server 26/26; Lua
require/API checkers clean.

## 0.27.0 — 2026-12-21 — Post-G hardening: the last 10 Low findings closed

The ten Low findings left open at 0.26.0 are now fixed, each with a
regression test that failed before and passes after
(`cli/test/phase5g.test.js`): deeply nested places get a typed
2000-level depth cap instead of a stack overflow (parser, serializer,
and iterative model walks); truncated/unclosed XML is refused
instead of producing a partial place; malformed provider results
degrade to a clean agent error instead of throwing; terminal escape
sequences from model/tool output are stripped at every display sink
(TUI and one-shot `chat`); the approval prompt now shows the
complete command instead of a 100-char preview that could hide a
destructive suffix; aborting a shell tool kills the whole process
group (SIGTERM → SIGKILL grace) instead of orphaning the child;
provider error bodies have the caller's own API key redacted before
they can reach a terminal or transcript; `extract` builds its file
index once instead of rescanning the tree per script (1600-script
place: 37,600 directory scans → one walk); packing refuses to
silently erase a script whose workdir file was emptied; and sync
journals state in batches instead of rewriting it per operation
(60-op sync: 62 state writes → 4). Register end-state: 0 Critical ·
0 High · 0 Medium · 0 Low open · 8 Info open (accepted/documented,
listed in `PHASE5_TEST_REPORT.md` §G.2). CLI suite: 387 pass /
1 skipped / 388; server suite: 26/26. The 4A live gates (real
Studio, ProfileStore-live, publish-live) remain open and are not
claimed by any of this.

## 0.26.0 — 2026-12-21 — Phase 5G: final fixes & production readiness

Phase 5 Milestone G (last) fixed the consolidated register in
severity order — every finding reproduced first, minimal targeted
fix, regression test failing before and passing after. **Both
Highs and all ten Mediums are closed**: symlink escapes
(`cli/src/paths.js` — one realpath-confined `safeJoin` replacing six
lexical copies; symlinked project roots still work, directory walks
skip escaping entries), `luau_analyze` shell injection (argv
`execFile`, no shell), non-atomic writes (`cli/src/atomic.js`
tmp+rename everywhere durable; corrupt config/tasks/users stores
quarantined byte-for-byte, server auth fails closed), `url_fetch`
now streams with its byte cap enforced mid-body (CLI + server) and
the SSRF guard covers CGNAT/benchmark/reserved/documentation
ranges and IPv4-mapped IPv6 in dotted and hex forms, server login
is throttled per IP+username with a loopback default bind and
async scrypt, plugin command/mutating tools are always-confirm
(destructive-class: yolo/headless can no longer auto-run them) with
bare-argv-slot option injection refused, transaction apply
revalidates against descriptor-time hashes, the credential vault
gains a cross-process lockfile (120/120 concurrent writes survive;
stale locks from crashed holders break), persistent memory again
reaches the provider payload, and intel/index quadratic paths
(per-script `findByPath` scans, a per-script invariant flatMap, and
an O(n²) mention scan) are now map-based (15.9s → 0.33s at 6k
scripts). Low/Info opportunistic closures: bridge timeout plumbing
(server `jobTimeoutMs` honored; sync keeps its 120s floor),
explicit bridge too-large errors replacing silent truncation,
CDATA entity-decoding corruption fixed, journal recovery/rollback
guards (missing `files[]`, escaping paths, backup confinement),
rate-limiter key eviction, publish `redirect:"manual"`. Remaining
open: 10 Low + 8 Info dispositioned in `PHASE5_TEST_REPORT.md` §G.2
(recursion-depth crashes, truncated-XML leniency, provider-error
key echo, aborted shell orphans, extract/sync scaling, and
accepted-by-design items). CLI suite: 374 pass / 1 skipped / 375
total (+30 regression tests in `cli/test/phase5g.test.js`); server
26/26. Live items (Studio sync/bridge plugin, ProfileStore-live,
publish-live, recovery drills) remain OPEN behind the 4A gates —
nothing in Phase 5 was verified live.

## 0.25.0 — 2026-12-21 — Phase 5F: integration & end-to-end testing

Phase 5 Milestone F drove complete flows through the real code paths
with mock transports and local integration only — no live provider,
Roblox, or DataStore calls (evidence probe preserved at
`scripts/phase5f-probes.mjs`; 8 new tests in `cli/test/phase5f.test.js`;
no behaviour changes — fixes consolidate in G). Verified end-to-end:
a full Session turn (stubbed OpenAI SSE → real tools execute → memory
journal persisted; approval grant and decline both behave), provider
fallback on a real 429 dispatch → announced switch → Gemini
completes, the Studio bridge protocol against an independent fake-
Studio HTTP client (claim/result/auth/16MiB-cap/not-connected
fast-fail), publish request formation against a mock fetch (exact
URL/header/body capture, typed errors, API-key redaction even when
the upstream body echoes the key, zero-fetch preflight rejects), and
ShipDock→Rojo→ShipDock roundtrip fidelity. Two defects surfaced:
**persistent-memory prompt injection is dead in the normal send path**
(the summary guard trips on the just-pushed user message, so earlier
sessions' memory never reaches the provider — journal and
memory_recall tool unaffected) and bridge tools hardcode a 60s job
timeout ignoring server configuration. Consolidated register:
**0 Critical, 2 High, 10 Medium, 19 Low, 9 Info** (40 findings).
CLI suite: 344 pass / 1 skipped / 345 total. Live items (Studio
sync/bridge plugin, ProfileStore-live, publish-live) remain OPEN
behind the 4A gates.

## 0.24.0 — 2026-12-21 — Phase 5E: performance, stress & resource testing

Phase 5 Milestone E measured scaling behaviour against the Phase 3
baselines (identical Node/core context; no regression) and stress
probed the hot paths with controlled synthetic fixtures (evidence
probe preserved at `scripts/phase5e-probes.mjs`; 5 new tests in
`cli/test/phase5e.test.js`; no behaviour changes — fixes consolidate
in G). Headline results: **quadratic blowups at script scale** —
`buildIntelGraph` 1.7s→48.8s from 2k→10k scripts, `extractPlace`
1.5s→37.8s (root cause: a full recursive directory scan per script
in the Rojo-project builder; raw-filesystem baseline excludes the
fs), `buildPlaceIndex` 238ms→8.6s; **sync state-write amplification**
— 165MiB written for a 1,314-script push (per-path whole-state
rewrites, O(n²) bytes). Quantified earlier findings: server login
~40ms sync scrypt inflates `/health` latency 4.2ms→24–34ms during a
12-burst; rate-limiter keys retained forever at ~271B/key; url_fetch
materializes the full body (incl. 32MiB through a 512KiB cap) before
rejecting. Verified healthy: XML parse/build ~linear to ~20k
instances (11.6MB), binary parse 22ms at 6.5k instances, 300-file
transaction apply 84ms. Consolidated register: **0 Critical, 2 High,
9 Medium, 18 Low, 9 Info** (38 findings). CLI suite: 336 pass /
1 skipped / 337 total.

## 0.23.0 — 2026-12-21 — Phase 5D: data integrity, concurrency & recovery

Phase 5 Milestone D probed torn writes, corrupt journals, concurrent
applies, real SIGKILL interruption/recovery, cross-process races, and
ProfileStore Mock outage scenarios (evidence probe preserved at
`scripts/phase5d-probes.mjs`; 6 new tests in `cli/test/phase5d.test.js`
plus 9 new checks in the ProfileService spec, now 35/35; no `src/`
behaviour changes — fixes consolidate in G). Headline results:
**transaction apply never revalidates hashes or locks** — external
edits between plan and apply are silently overwritten and two
concurrent applies to the same target both commit; **credential vault
lost updates confirmed** under tight cross-process writes (87/120 keys
persisted, no file locking, scrypt widens the window); a torn `.rbxlx`
write parses back as a *partial* place (6 of 12 instances) compounding
non-atomic writes with lenient XML parsing; a torn server `users.json`
silently resets the account store (first-login-after-crash window).
Verified sound: transaction SIGKILL atomicity (24/24 files restored),
sync SIGKILL roll-forward recovery, rollback refusal of escaping
paths and missing-backup reporting, ProfileStore Mock outage
behaviour (autosave-outage continuity, leave-retry persistence,
fail-closed steal, Mock/live isolation — fake-DataStore evidence
only). Consolidated register: **0 Critical, 2 High, 8 Medium, 15 Low,
9 Info** (34 findings) — full evidence in `PHASE5_TEST_REPORT.md`.
CLI suite: 331 pass / 1 skipped / 332 total.

## 0.22.0 — 2026-12-21 — Phase 5C: security & credential audit (severities finalized)

Phase 5 Milestone C ran live security probes against a local server
instance, the plugin gating path, the SSRF guards, terminal rendering,
redaction layers, the credential vault, publish inputs, and the bridge
(evidence probe preserved at `scripts/phase5c-probes.mjs`; 14 new tests
in `cli/test/phase5c.test.js`; no behaviour changes — fixes consolidate
in G). Headline results: an **IPv4-mapped IPv6 SSRF bypass**
(`[::ffff:7f00:1]` reaches fetch in both CLI and server guards) plus
CGNAT/benchmark/reserved ranges passing the guard and DNS-rebinding
TOCTOU by construction; provider error bodies echo API keys verbatim
through classifyHttpError → adapters → agent onError (OpenAI-style
key-echo errors would print the user's key); terminal escape sequences
pass through markdown and tool-result rendering unfiltered; the
approval prompt truncates args at ~100 chars, hiding decisive command
tails. Verified sound: server token lifecycle (tamper/expiry/deletion
all 401, equal-cost scrypt on both login paths), vault perms/tamper/
symlink handling, publish numeric-id + versionType validation and
key redaction, doctor output hygiene, plugin approval gating in the
interactive path (declined ⇒ never executes), bundled-only skills.
Final register: **0 Critical, 2 High** (symlink escape; luau_analyze
filename injection), **6 Medium**, 11 Low, 8 Info across 27
consolidated findings — full evidence table in `PHASE5_TEST_REPORT.md`.
CLI suite: 325 pass / 1 skipped / 326 total.

## 0.21.0 — 2026-12-21 — Phase 5B: deep functional & adversarial testing

Phase 5 Milestone B executed the adversarial battery planned in A
(evidence probe preserved at `scripts/phase5b-probes.mjs`; 20 new
regression tests in `cli/test/adversarial.test.js`; no behaviour
changes — fixes consolidate in G). Headline confirmations: symlink
escape reproduced through 16 tool paths (project read/write/edit/tree/
search, place inspect/read/write/merge, intel, ProfileStore scaffold/
audit, sync snapshot, transactions write + place_script) with lexical
traversal still blocked; `luau_analyze` filename injection confirmed
via both `$(...)` substitution and quote-breakout; `url_fetch` (CLI +
server) measurably buffers full 8 MiB bodies before its 512 KiB cap
fires; XML parse stack-overflows at nesting depth 3453 (walks and both
serializers share the recursion). New findings beyond A: XML round-trip
silently entity-decodes script sources inside CDATA (`&amp;` in a string
literal becomes `&` — binary path is exact); the XML parser accepts
truncated/unclosed documents as partial places; the agent loop throws
uncaught TypeErrors on malformed provider results instead of failing
cleanly; corrupt `tasks.json` with junk entries crashes `createTask`;
aborted `project_run` shell children keep running after the abort;
corrupt transaction journals are invisible to `listTransactions`.
Positives: 93/93 declared tool-arg types rejected when wrong, CLI
argument fuzzing exits cleanly with no stack traces, abort between
turns and huge-result truncation behave, 9/9 fixtures second-generation
idempotent in both formats, 120-model seeded random battery passes
binary + XML (240 checks), binary truncations throw clean errors.
CLI suite: 311 pass / 1 skipped / 312 total. Full register in
`PHASE5_TEST_REPORT.md` (B-01…).

## 0.20.0 — 2026-12-21 — Phase 5A: architecture & attack-surface audit

Phase 5 (deep security audit, adversarial testing & reliability
hardening) begins with a complete architecture and attack-surface
audit — no behaviour changes. Method: codebase inventory (~24.2k lines),
trust-boundary mapping, targeted hunts (process execution, file writes,
JSON parsing sites, network listeners, randomness), close reads of the
highest-risk files, and live evidence probes (preserved at
`scripts/phase5a-probes.mjs`). Headline findings (full register with
evidence in `PHASE5_TEST_REPORT.md`): symlink path escape through the
lexical `safeJoin` helpers (read and write reproduced outside the
project root); shell injection via crafted filenames in `luau_analyze`;
non-atomic writes to config/tasks/auth stores; unbounded response
buffering in `url_fetch`; parser stack overflow on deeply nested XML.
Bridge authentication, the SSRF guard core, credential-vault crypto,
and publish error redaction were probe/code-verified sound. A
28-subsystem testing matrix assigns every area to Milestones B–G.
17 findings registered (A-01…A-17) with candidate severities for C to
finalize; fixes consolidate in G per the Phase 5 structure.

## 0.19.0 — 2026-12-21 — Phase 4G: DX, code quality & production integration (Phase 4 complete)

Evidence-driven audit sweep; no behaviour changes. The scaffold test's
phantom-skip hack is replaced with a proper `t.skip()`, making suite
totals deterministic (291 pass / 1 skipped / 292, identical across
runs; previously the self-registering skip made totals flap ±1). A
real `.gitignore` bug is fixed: the bare `bin/` pattern also ignored
new files under `cli/bin/` (the shipped entry point) — now `/bin/`
(root only, as intended) plus `.shipdock/` for project-local state.
Thirteen proven-dead exports are removed (zero references anywhere,
including tests; verified by full-suite runs after removal). Docs are
corrected against the actual CLI surface: CLI.md login row (vault, not
config.json), provider table (+local/+compatible, current OpenRouter
free model), missing `credentials`/`demo`/`scaffold` rows, README
provider/test-count claims and publish quick-start, and a CLI key-
custody section in SECURITY.md. Startup was profiled (--version ~115ms,
tools ~210ms, doctor ~170ms; Node startup dominates — no pathology, no
restructure). Phase 4 (A–G) is now complete except Milestone A's live
items, which remain OPEN pending user-supplied Studio + test
credentials. No live calls; no behaviour changes.

### Audit fixes
- `test/scaffold.test.js`: `test.skip?.call?.(null)` → context
  `t.skip(...)` — deterministic counts; the skip remains honest.
- `.gitignore`: `bin/` → `/bin/` (verified with `git check-ignore`:
  `cli/bin/*` no longer ignored, root `/bin/` still is); added
  `.shipdock/`.
- Dead code removed (13): `CONFIG_DIR`, `listTaskSummaries`,
  `fetchJson`+`HttpError`, `detectPlaceFormat`, `deleteProp`,
  `getProp`, `findAll`, `diffForests` (+ orphaned `fingerprint`,
  `stableValue`, `ancestorChanged` cascade), `listToolNames`,
  `MOVE_UP`. Internal-only exports (42) were kept — they are module
  API used in-file, not dead code.
- Docs: `docs/CLI.md` (login→vault row, `credentials`/`demo`/
  `scaffold` rows, local/compatible provider rows, current OpenRouter
  free model, build `--compress` flag, unpinned heading), `README.md`
  (publish quick-start, command list, providers/test-count claims),
  `docs/SECURITY.md` (CLI credential-custody section).
- Verified intact: `--help` covers all 25 switch commands; `npm pack
  --dry-run` ships 81 files incl. `bin/roforge.js` and all Phase 4
  modules; zero TODO/FIXME markers in src/bin.

## 0.18.0 — 2026-12-21 — Phase 4F: Roblox Open Cloud & automated publishing

Publishing is productionized on the re-verified Open Cloud contract
(Creator Hub usage guide + Universes v1 reference + official OpenAPI
size limits, checked 2026-12): `POST /universes/v1/{universeId}/places/
{placeId}/versions?versionType=Published|Saved`, `x-api-key` with scope
`universe-places:write`, `.rbxl` octet-stream / `.rbxlx` application/xml,
success ONLY on a confirmed `{versionNumber}`. Files are validated
locally before any upload — including the documented **10 MiB limit**
(refused pre-flight with sizes stated) and a full place parse; ZSTD
binaries upload unchanged with a warning, and instances of classes the
API does not update (EditableImage/EditableMesh/PartOperation/
SurfaceAppearance/BaseWrap) produce warnings. Authorization is explicit
everywhere: the `publish_place` tool stays destructive-gated, and the
CLI requires a typed confirmation (or `--yes`) for LIVE publishes while
`--saved` stages a private, not-live version. No live publishes were
made (mocked fetch only); Milestone A's live items remain OPEN.

### Publishing engine (`cli/src/place/publish.js`)
- `validatePublishFile(file)` — extension, existence, non-empty,
  ≤10 MiB (documented `x-roblox-size-limit` 10,485,760), and content
  parse. Hard failures are `PublishError` kind `invalid-file` thrown
  BEFORE any request; ZSTD binaries warn and proceed byte-identical;
  unsupported-class instances warn with per-class counts. Returns
  {bytes, format, instanceCount, unsupported, warnings}; content-type
  follows the DETECTED format.
- `publishPlaceFile` — 300s default upload timeout (external AbortSignal
  forwarded by the agent tool), typed failures: not-configured /
  invalid-request (400) / unauthorized (401) / forbidden (403) /
  not-found (404) / conflict (409 — not-in-universe OR publish-limit,
  both stated) / server (5xx) / bad-response / timeout / aborted /
  network. Server error text is capped and the API key is redacted out
  of it by construction. A 200 without a numeric versionNumber throws
  `bad-response` (UNCONFIRMED) — success is never claimed unconfirmed.
- Key resolution unchanged in shape, now end-to-end explicit:
  env > credentials vault (`roblox/openCloudApiKey`, Phase 4E) > config.

### CLI & tool
- `shipdock publish <file> [--universe N] [--place N] [--saved] [--yes]`:
  prints a validation summary (size, format, instances, ids, warnings),
  requires typed `yes` confirmation for LIVE (non-TTY shells must pass
  `--yes`; `--saved` never goes live), and prints the Roblox-confirmed
  version number only after the upload resolves.
- `publish_place` tool reports `Published LIVE … (Roblox-confirmed)` vs
  `Saved staged … NOT live`, forwards cancellation, and appends
  validation warnings. Still `requiresApproval` + destructive-classified.

### Tests
- New `cli/test/publish.test.js` (11 tests): request shape for
  Published/XML and Saved/binary, pre-flight refusals (key, ids,
  extension, missing, empty, garbage, >10 MiB; exactly-at-limit passes
  the size gate) with ZERO fetch calls, the full HTTP error-kind table
  incl. key-echo redaction and nested `errors[]` payloads, unconfirmed-
  200 rejection, timeout bounding, unsupported-class warnings, env/cfg
  resolution, and tool wording for Saved vs LIVE.

## 0.17.0 — 2026-12-21 — Phase 4E: secure credential & account management

All secrets now live in a dedicated vault (`<configDir>/credentials.json`)
with three namespaces — `ai` (provider API keys), `roblox` (Open Cloud
key), `generic` (search/ShipDock Cloud tokens) — instead of plaintext
fields in config.json. The vault is either PLAIN (0600, and labelled
PLAINTEXT everywhere it is written or reported) or ENCRYPTED at rest
(scrypt + AES-256-GCM; passphrase from `SHIPDOCK_VAULT_PASSPHRASE` or an
interactive hidden prompt — there is no fallback secret and no silent
plaintext downgrade). Resolution precedence env > vault > legacy config
field keeps every existing install working; `shipdock credentials
migrate` moves legacy plaintext keys (including nested env-style copies)
into the vault and scrubs them out of config.json. `login` now writes to
the vault. Listings/doctor/providers show names and key SOURCES only
(`key: env|vault|config`) — never values. Agent tools have no vault
access by design: keys never enter prompts or tool results. No live
calls; Milestone A's live items remain OPEN.

### Credential vault (`cli/src/credentials.js`, new)
- `readVault`/`writeVault`/`setCredential`/`removeCredential`/
  `listCredentials` over `{ai, roblox, generic}` string maps. Encrypted
  files store scrypt params (N=16384, r=8, p=1) + salt; fresh salt/IV
  per write; AES-256-GCM tag verified on read (wrong passphrase and
  tampering are indistinguishable → `VaultAuthError`; missing passphrase
  → `VaultLockedError`, never a plaintext fallback).
- Atomic writes (tmp + rename, dir 0700 / file 0600), defensive
  normalization of hand-edited files (unknown namespaces/values dropped).
- `loadVaultForConfig` NEVER throws: a locked/corrupt vault records
  `cfg._vault` ({exists, mode, locked, error}) and resolution falls back
  to env/legacy keys so chat keeps working.
- `secretFieldMap()` maps every config secret field to its vault slot
  (all 7 providers + robloxOpenCloudKey + serper/brave/shipdockToken);
  `cfg._credentialSources[field]` records env|vault|config|none.
- `migrateLegacyCredentials` imports top-level fields and nested
  env-style keys (the same lenient import resolveConfig uses), then
  deep-scrubs those key names from config.json. Idempotent; vault wins
  on conflict; field NAMES only in results.

### CLI (`bin/roforge.js`)
- `shipdock credentials list|set|remove|encrypt|decrypt|migrate [ns name]`
  — set/remove prompt hidden (never argv), encrypt rotates the
  passphrase (double-entry confirm), decrypt warns it goes PLAINTEXT.
  Locked vaults prompt to unlock for writes; `list` on a locked vault
  says how to unlock instead of guessing.
- `login` saves into the vault (encrypted when a passphrase is
  available) and scrubs any legacy plaintext copy of that provider's key.
- `doctor` gains a vault line (mode/locked/count); `providers` shows
  `key: <source>` per configured provider; publish hints point at
  `credentials set roblox openCloudApiKey`.
- Hidden-prompt logic extracted to `cli/src/hiddenPrompt.js`, shared by
  login and credentials (identical TTY/raw-mode behaviour).

## 0.16.0 — 2026-12-21 — Phase 4D: advanced AI tool execution engine

Every tool call in an agent turn now runs under an explicit execution
policy (`cli/src/toolrun.js`): arguments are validated against the
tool's declared schema before anything executes, calls are classified
read/write/destructive, destructive calls (publishing, delete-shaped
tools, whole-project targets) always require confirmation — even under
`approve=yolo` and remembered "always" approvals — and headless runs
fail closed on destructive calls. Each call has a timeout
(`toolTimeoutMs`, default 120s), turns have an execution cap
(`maxToolCallsPerTurn`, default 24), only transiently-failed READ calls
retry (exactly once; mutating tools never auto-retry), and consecutive
parallel-safe read calls run concurrently with results kept in call
order while writes act as barriers. Cancellation is checked before
every call and forwarded into tool contexts. Conversation behaviour
(decline strings, repeat-failure guard, truncation, history) is
unchanged. No live calls; Milestone A's live items remain OPEN.

### Tool execution engine (`cli/src/toolrun.js`, new)
- `validateToolArgs` — shallow JSON-schema checks (required, primitive
  types, enums, unknown keys when `additionalProperties: false`).
  Failures return model-correctable ERROR results; nothing executes.
  Tools without a usable object schema pass through (their own runtime
  checks still apply).
- `classifyToolRisk` — `read` / `write` / `destructive`. Destructive =
  publish/delete/remove/destroy-shaped tool names, or a write-shaped
  tool aimed at a broad target (`.`, `*`, `~`, `/`). Destructive calls
  go through approval with `{ destructive: true }`: session approval
  never bypasses them via yolo/always-approve, and with no interactive
  prompter they are DECLINED (fail closed) instead of silently approved.
- Timeouts race each call (`ToolTimeoutError` → typed `timeout` result);
  the caller's AbortSignal is forwarded as the tool's ctx signal, and
  abort checks happen before every call (remaining calls report
  `aborted`; the agent still stops the turn).
- Retry: one retry, read-class only, transient-shaped errors only
  (network codes/messages). Writes never retry.
- Parallelism: consecutive calls to allowlisted read tools run
  concurrently (explicit name allowlist + `intel_*` prefix + tools that
  declare `readOnly: true`; `forge_*` bridge tools are never parallel by
  default). Any non-read/approval-gated call is a sequential barrier.
  Results always keep call order.
- Statuses: ok / error / invalid / declined / unknown / timeout /
  limit / aborted. Unknown-tool and decline strings are byte-identical
  to the pre-D loop; repeat-failure guard, truncation, compaction, and
  image handling still live in the agent exactly as before.
- Config: `toolTimeoutMs` (120000), `maxToolCallsPerTurn` (24); env
  `SHIPDOCK_TOOL_TIMEOUT_MS` / `SHIPDOCK_MAX_TOOL_CALLS`.

## 0.15.0 — 2026-12-21 — Phase 4C: intelligent context & token management

ShipDock now budgets context on measured/estimated sizes instead of raw
character caps, compresses history without losing evidence, persists a
bounded project memory across sessions, and reports token usage with
estimates and actuals clearly separated. Retrieval builds on the Phase 3
intel engine (ranked dossiers + dependency closure) and now accepts an
estimated-token budget. No live provider calls were made (none available
here); Milestone A's live items remain OPEN.

### Context engine (`cli/src/context.js`, new)
- **Estimation, labelled:** `estimateTokens` (chars/4 heuristic) for
  history/tool text and intel dossiers. Every consumer-facing surface
  calls these ESTIMATES; provider-reported usage is tracked separately
  and never blended. Context windows are used only when KNOWN (user
  config `contextWindowTokens`/`SHIPDOCK_CONTEXT_WINDOW`, or
  provider-reported values cached from discovery) — unknown stays unknown.
- **Evidence-preserving compression:** `compressHistory` drops whole
  turns only (tool pairs never split; active turn always intact). With a
  known window it budgets to 60% of it; without one it keeps the legacy
  turn/char behaviour exactly. Either way, dropped turns leave a bounded
  digest preserving unresolved ERRORs, objectives, tools used, and last
  assistant notes — surfaced to the user via a compaction notice.
- **Error-aware truncation:** tool results keep their head plus up to 5
  ERROR lines from the omitted tail, so the model can still adapt.
- **Intel budgeting:** `budgetDossiers` trims ranked dossiers to an
  estimated-token budget (top hit always kept, kept/omitted reported);
  `intel_context` gained an additive `budgetTokens` argument.
- **Usage report:** `buildUsageReport`/`renderUsageReport` separate
  provider-reported input/output/cached tokens from the history-size
  estimate, window utilization (estimate-based, only when known), and
  cost (config pricing table; null — never invented — for unknown models).

### Persistent memory (`cli/src/memory.js`, new)
Bounded per-project journal at `.shipdock/memory/session.json` (atomic
writes, 0600): objective, plan, inspected/changed files (classified by
tool), findings, unresolved problems, last successful operation, tool
activity. Recorded best-effort after every turn; a fresh session's system
prompt carries only the bounded resume summary (problems + objective
lead) — earlier conversations are never resent wholesale. Corrupt files
load as absent, never throw.

### Wiring
- **Agent:** compaction delegates to the context engine with the session's
  known window; cached-token fields are normalised across adapters
  (Anthropic/OpenAI naming) into `usage.cached_tokens`.
- **Session:** records memory per turn, loads it at init, injects the
 bounded section only into fresh sessions, exposes `usageReport()`, and
  extends the status line with cached tokens + `ctx ~est/window (est.)`
  when the window is known. `cfg._usageTotals` shares actuals with tools.
- **Tools:** `context_dashboard` (route, actuals vs estimates, window,
  cost, memory stats) and `memory_recall` (bounded resume summary) —
  both read-only.
- **Discovery:** `shipdock providers --models` now persists
  provider-reported context windows to `modelContextLengths` for the
  dashboard/compaction.

### Compatibility
Legacy compaction behaviour is the default when no window is known
(existing agent tests pass unchanged); intel_context output is unchanged
unless budgetTokens is passed; usage objects only gain `cached_tokens`.
Tests: CLI **263 pass / 1 skipped / 0 fail** (+12 new in
`test/context.test.js`), server **21/0**.

## 0.14.0 — 2026-12-21 — Phase 4B: universal AI provider architecture

ShipDock's AI layer is now provider-independent: one documented adapter
contract behind every provider, classified errors, live model discovery,
and routing (per-task models + announced fallbacks) that never switches
silently. Honest scope note: **no live provider calls were made** this
session (no keys, no local model server in this environment) — adapters
and routing are verified against mock SSE servers and injected fake
fetches, and discovery smokes against absent endpoints fail with
classified errors. Milestone A's live items remain OPEN.

### Adapter architecture (`cli/src/providers/`)
- **Contract** (documented in `providers/index.js`): every adapter exposes
  `chatStream(cfg, params, events)` over the shared internal history/tool
  format, `listModels(cfg, {fetchImpl})`, and `CAPABILITIES`
  {streaming, toolCalling, modelDiscovery, usageReporting, visionInput}.
- **`errors.js`** (new): `ProviderError` with stable `kind` taxonomy
  (config/auth/rate_limit/model_unavailable/bad_request/server/network/
  timeout/aborted/unknown), `retryable`, HTTP status, provider+model —
  never key material. `classifyHttpError` gives friendly, actionable
  messages; `isFallbackEligible` encodes which failures may route over.
- **OpenAI-compatible core** (`openai.js` refactored): one parameterized
  implementation (`createCompatibleChatStream`) now backs OpenAI, Groq,
  OpenRouter — preserving behaviours incl. Groq's output-token cap,
  tokens-per-minute 429 wording, and OpenRouter's retired-free-slug hint.
  `fetchImpl` is injectable everywhere for tests.
- **`local.js`** (new): keyless local OpenAI-compatible servers (Ollama
  default `http://localhost:11434/v1`, LM Studio etc. via
  `SHIPDOCK_LOCAL_BASE_URL`). **`compatible.js`** (new): arbitrary user
  OpenAI-compatible endpoints (`SHIPDOCK_COMPAT_BASE_URL`, key optional).
  Both explicit-only — never auto-picked.
- **Anthropic/Gemini**: same contract — taxonomy errors, discovery
  (Gemini filters embedding-only models), capabilities. `listModels`
  surfaces `contextLength` ONLY when the provider reports it
  (OpenRouter `context_length`, Gemini `inputTokenLimit`, Anthropic
  `max_input_tokens`) — never estimated or hardcoded.

### Routing + model selection (`providers/index.js`, `config.js`)
- Precedence, manual always beats automatic, always with a visible reason:
  explicit `provider:model` pin → `taskModels[kind]` (search/edit/debug/
  architecture/chat; ref or bare model) → configured/auto (free-first
  semantics unchanged) → `fallbacks[]` refs. `createRoutedProvider` walks
  candidates and announces every switch (`⇄ provider switched: …`) via
  the session's onWarn; aborts and malformed-request errors never switch.
- New config: `taskModels`, `fallbacks`, `localKey/localBaseUrl`,
  `compatibleKey/compatibleBaseUrl`; env `SHIPDOCK_PROVIDER/MODEL/
  LOCAL_*/COMPAT_*` (legacy `ROFORGE_*` still honored). Model defaults
  remain only as overridable starting points in the one registry table —
  no model names scattered in code; live ids come from discovery.
- `shipdock providers` now shows per-provider capabilities, explicit-only
  markers, the active route with its reason, task models and fallbacks;
  `shipdock providers --models [provider]` discovers live model ids
  (with context windows when reported). `login` accepts `local`/
  `compatible` (empty key = valid) and rejects unknown providers cleanly.

### Compatibility
All Phase 1–3 behaviour preserved: existing provider tests, session
error contracts (auto-no-keys throws friendly help; explicit-unconfigured
surfaces its named error via onWarn), `roforge` alias, legacy env/config.
One test evolved deliberately: the registry-sanity check now requires
default models only of cloud providers (explicit-only providers declare
a base field + NO hardcoded model instead).

## 0.13.0 — 2026-12-21 — Phase 4A: live-integration verification (environment-limited)

Phase 4 opens with verification, not features. This environment has **no
Roblox Studio binary and no Roblox/provider credentials**, so the live
items below could not be executed — they are recorded as OPEN with exact
closing steps in `PHASE4_PROGRESS.md`, and nothing here claims a live pass.

### Verified this session (actual outputs)
- Baseline intact: CLI **235 pass / 1 skipped / 0 fail**, server **21/0**
  (identical to Phase 3G close; version bump is the Phase 3G precedent for
  a verification milestone, not a live-success claim).
- **Open Cloud publish code vs current official docs:** endpoint
  (`POST /universes/v1/{universeId}/places/{placeId}/versions?versionType=`),
  `x-api-key` auth (scope `universe-places:write`), content types, and
  `{versionNumber}` response all match the Creator Hub usage guide.
  Documented limitations recorded for Milestone F (Beta endpoint; does not
  update EditableImage/EditableMesh/PartOperation/SurfaceAppearance/
  BaseWrap; 404/409 semantics). No real upload was attempted.
- **Failure behaviour at every live boundary (7/7 local probes):** bridge
  `/health` honestly reports disconnected; bridge jobs 401 without/with a
  wrong token, 200 with the correct token; publish without a key refuses
  cleanly with guidance and sends nothing; zero `forge_*` tools exist
  without a bridge server; `studio_sync_plan` without a bridge returns an
  honest ERROR (no crash, no phantom capability).

### Still OPEN (blocked on Studio + scoped test credentials)
ProfileStore vs real DataStores; Studio sync round-trip + bridge plugin
in running Studio; Open Cloud publish (Saved→Published on a throwaway
universe). Exact step-by-step checklist: `PHASE4_PROGRESS.md` §"Exact
remaining live-verification steps". Mock/harness results were not
transcribed as live passes anywhere.

## 0.12.0 — 2026-12-21 — Phase 3G: production verification (Phase 3 complete)

Final Phase 3 milestone: full verification pass over everything A–F built,
vs the Phase 2 baseline (0.5.0: CLI 185 pass / 1 skipped). No new features;
one real defect found by the end-to-end smoke and fixed, with a regression
test. Honest scope note up front: **no live Studio or DataStore pass was
possible in this environment** (no Studio binary, no Roblox credentials —
`shipdock doctor` confirms both), so the items below marked "still
unverified live" remain exactly that. Nothing live is claimed.

### Verification results (actual outputs, this session)
- CLI suite: **235 pass / 1 skipped / 0 fail** (236 total). The single skip
  is pre-existing and understood: the scaffold-obby `luau-compile` syntax
  check skips because no `luau-compile` binary is bundled (converting it
  needs luau-analyze-class tooling; documented, not hidden). Every oracle
  test whose tool exists (Rojo, zstd, Luau spec) executed for real.
- Server suite: **21 pass / 0 fail**. ProfileStore file: 7/7 incl. the
  26-check Luau spec executed under Luau 0.751.
- Recovery drills (in-suite, all green): transaction rollback/crash-recover,
  sync roll-forward recover, ProfileStore outage fail-closed + two-server
  takeover.
- Performance sanity (`scripts/phase3-perf.mjs`, new, re-runnable): all
  seven shipped fixtures parse/build/reparse with instance counts preserved;
  worst observed parse 4.7ms, build (lz4) 6.4ms, `buildPlaceIndex` 6.8ms,
  `buildIntelGraph` 8.4ms on this 2-core sandbox. Fixtures are small —
  these are regression baselines, not scale claims.
- CLI end-to-end smoke on a scratch project: inspect → extract → build
  (native `.rbxlx` and Rojo `.rbxl`) → diff clean (`instances 23→23 ·
  remotes 4→4 · warnings 7→7 · no script changes`); `txn list` / `sync
  status` empty-project messages correct; `doctor` honest (no provider /
  no Studio / no publish credentials configured).

### Fix — packed script sources dropped on binary→XML builds
`binaryValueToXml` handled `String`/`SharedString` source recs but not
`ProtectedString` — the tag `packWorkdir` stamps — so `shipdock build
<extract-dir> -o out.rbxlx --base <binary>` silently wrote empty Sources
for every packed script (the Rojo `.rbxl` path masked it). Added the
`ProtectedString` case (binary→XML conversion boundary), verified all
three output paths (native XML, native binary, Rojo) preserve sources,
and locked it in with a regression test (binary-base extract→pack→build)
in `cli/test/place.test.js`. The build's own round-trip verify had flagged
the differing sources — the safety net worked; the conversion didn't.

### Still unverified live (needs a real Studio + API-accessible place)
- ProfileStore against real DataStores: live load/save, cross-server
  steal, throttling (verified here against Mock + faithful fakes only).
- Studio sync (D) round-trip and the bridge plugin's `forge_*` tools
  against a running Studio (fake-adapter/harness verified only).
- Open Cloud publish (needs credentials; not exercised).

Phase 3 (A–G) is complete at 0.12.0. All Phase 1–3 work remains
uncommitted pending explicit instruction.

## 0.11.0 — 2026-12-21 — Phase 3F: ProfileStore integration

ProfileStore integration: ship the production-proven MAD STUDIO ProfileStore
(session locking, reconcile, Mock-DataStore support) vendored byte-identical
under Apache-2.0 at pinned commit `45c9847cbcf1fc260369c50eb335aba7c35aecdd`
(SHA-256 `ad43737203688b8e88cab34ebe8c483000c157e53bfb41e35f1b49ee89d0c95f`),
plus ShipDock server-side glue and scaffold/audit tooling. Honest scope note:
no live Studio/DataStores exist in this environment, so verification is the
full lifecycle spec executed under the Luau CLI against in-memory fakes;
the live pass is queued as Milestone G (Production Verification).

### Template — `cli/templates/profilestore/`
- `ProfileStore.luau` — **vendored upstream, unmodified** (64,654 bytes;
  SHA-256 re-verified by test). Never edited; `UPSTREAM.md` records the pin,
  fetch date, license pointer, and update procedure.
- `ProfileService.luau` — ShipDock glue (server-only): fail-closed load
  (kick, never hand out a half-loaded profile), own load deadline inside the
  cancel condition (passing `Cancel` disables ProfileStore's internal
  start-session timeout — the spec caught this real bug), migration +
  reconcile + sanitize + Validate gates, draft-validate-commit `Update`
  (mutations never touch live data until validated; mutators must not yield),
  intent-only `TryPurchase` (server-side prices; clients never send amounts),
  `OnSessionEnd` kick, idempotent shutdown. Studio Mock only when
  `MockInStudio` is not false.
- `ProfileBootstrap.server.luau` — example wiring (Players signals,
  BindToClose, v1 template, v0→v1 migration example).
- `ProfileService.spec.luau` — 26-check lifecycle spec (Mock load, purchase
  atomicity/validation, autosave persistence, leave/rejoin, migration,
  two-server polite takeover kick, outage fail-closed, shutdown) run by
  `cli/test/profilestore.test.js` under the Luau CLI when installed
  (`~/.local/bin/luau`), else explicit skip — never a fake pass.
- `package.json` `files` now includes `templates/` so the published package
  ships the template.

### Tools
- `profile_store_scaffold` (approval-gated): copies the six template files
  byte-identical into a project; refuses overwrites without `force`;
  rejects destinations escaping the project root.
- `profile_store_audit`: static checks — unguarded `.Mock` (high),
  direct `DataStoreService` bypassing session locking (medium), hardcoded
  credentials (medium), `Data` mutations near remote handlers (low). The
  vendored module is skipped. Lexical findings only; absence is not proof.

### Security doctrine (enforced by tests + docs)
Mock only in Studio/automated tests, never live keys; server derives keys
from `player.UserId`; clients submit intents only, never currency/inventory
amounts; no credentials in shipped source; session locking is **not**
encryption or anti-exploit and is never advertised as such.

## 0.10.0 — 2026-12-21 — Phase 3E: advanced project intelligence

### Added — `cli/src/intel.js` + `intel_*` agent tools
- **Function-level dependency graph**: a lexical Luau scanner (comment/
  string masking, function-block spans, enclosing-function attribution)
  inventories named functions per script and resolves call edges —
  same-script calls (high confidence), cross-module calls through
  require() bindings (medium; low + explicit caveat when the exported
  name can't be pinned). Anonymous-handler callers roll up to their
  script. Phantom calls inside comments/strings never appear; backtick
  interpolation code stays visible.
- **Impact analysis** (`intel_impact`): dependents, callers, remote
  fire×listen counterparties, GUI referencers, and contained nodes of a
  script / function / remote / GUI target — grouped by depth with
  per-edge evidence (script:line + snippet) and weakest-link confidence
  along each path. A script target includes callers of its functions.
- **Remote map** (`intel_remote_map`): per-remote senders/listeners
  attributed to the enclosing function and line, cross-checked against
  index buckets; names used with no instance in the file are listed as
  unresolved ops instead of being silently dropped.
- **GUI map** (`intel_gui_map`): elements ↔ statically referencing
  scripts (literal names/paths, function-attributed) plus contained
  scripts; unreferenced elements flagged at low confidence.
- **Dead-code candidates** (`intel_unused`): ModuleScripts with no
  static require, local functions never referenced again in their own
  script, unreferenced GUI elements — each with confidence and explicit
  caveats (dynamic/asset requires, name mentions). Candidates, never
  verdicts: absence of static evidence is not proof of deadness.
- **Context dossiers** (`intel_context`): per-script dossier (functions,
  requires/required-by, function-attributed remote ops, GUI refs, call
  edges) or query-ranked dossiers over the existing context ranking.
- Every finding is STATIC lexical evidence with per-finding confidence;
  nothing is upgraded to runtime-confirmed. Tools are read-only.

## 0.9.0 — 2026-12-21 — Phase 3D: Studio synchronization (script sources)

### Added — `cli/src/sync.js` + `studio_sync_*` agent tools + `shipdock sync` CLI
- **Bidirectional script-source sync** between a place file and live Studio
  over the RoForge Bridge tier: three-way classification (file hash /
  Studio hash / last-synced hash) yields push, pull, push-create,
  pull-create, or unchanged. Divergences — both-changed, first-sync
  differences, deleted-in-Studio, deleted-in-file — are CONFLICTS: reported
  and refused, never auto-resolved. Resolution happens only under an
  explicit `onConflict: file-wins | studio-wins` policy.
- **Honest evidence model**: the file side is a static snapshot parsed from
  disk at plan time; the Studio side is runtime-observed at snapshot time
  via a fixed read-only bridge enumeration. Scope is script SOURCES only —
  instance/property drift is not synced and not claimed to be.
- **Exact-source channel**: enumeration rides `forge_run` returning a
  single JSON string (path, class, full source per script) — `forge_read`
  truncates at 20k chars and decorates output, so sync never trusts it for
  bytes; enumeration entries without source text refuse loudly instead of
  silently misclassifying.
- **Journaled applies** (`.shipdock/sync/<place>.json`): the journal is
  written `syncing` with the pending op list BEFORE the first transfer.
  Pushes are sequential adapter writes after a best-effort `forge_checkpoint`;
  pulls land as ONE Milestone-C transaction (backups, sha256 conflict
  check, verify, rollback). A mid-push failure leaves the journal
  `syncing`; `studio_sync_recover` re-plans from fresh snapshots and rolls
  forward — completed transfers classify unchanged, the rest replay.
- Tools: `studio_sync_plan` (read-only preview), `studio_sync_apply`
  (approval-gated), `studio_sync_status` (disk-only journal view, no Studio
  needed), `studio_sync_recover` (approval-gated). CLI: `shipdock sync
  status [--place f]`. Bridge-only by design: the MCP tier has no
  guaranteed script enumeration/write contract, so the tools fail with
  explicit guidance rather than guessing.

## 0.8.0 — 2026-12-21 — Phase 3C: autonomous multi-file transactions

### Added — `cli/src/transactions.js` + `txn_*` agent tools + `shipdock txn` CLI
- **Multi-file transactions**: batch related edits (place script edits,
  extracted-workdir packs, plain file writes — across several files) into
  ONE all-or-nothing unit via `txn_apply`. Flow: plan → preview (place ops
  are really built to temp files and diffed; `dryRun:true` stops there) →
  conflict check (sha256 of every target recorded at plan time, re-checked
  before backups and again per file immediately before writing — a file
  changed on disk mid-transaction aborts the transaction and is left
  exactly as the outsider left it) → backups (`.shipdock/backups/<id>/`) →
  apply → verify (written place files re-parsed + validated; new warnings
  vs the plan-time baseline fail, same policy as task verification) →
  commit. Any failure rolls back every touched file byte-identically.
- **Journal + recovery**: `.shipdock/transactions/x<N>.json` is written
  before any write and updated as the transaction proceeds. A process
  killed mid-apply leaves status `applying`; `txn_recover` /
  `shipdock txn recover` restores from backups (untouched files detected
  by hash and skipped). Committed transactions undo later with
  `txn_rollback` / `shipdock txn rollback [--force]` — refusing files
  modified since commit unless forced. `shipdock txn list|show` inspects.
- **Dependency planning**: ops declare `dependsOn` (paths in the same
  transaction); application is topologically ordered, cycles and unknown
  dependencies refuse the plan. Duplicate target paths refuse.
- The agent prompt now steers multi-file work to `txn_apply` (single
  `place_write_script` calls skip backups — still available, now flagged).

### Fixed
- Rollback clean-check: files created by a transaction whose current hash
  equals the committed hash are now correctly recognised as clean to
  delete (previously falsely reported as post-commit conflicts). Found by
  the new transaction tests.

## 0.7.0 — 2026-12-21 — Phase 3B: serializer completeness

### Added — every documented binary type round-trips
- **CFrame rotation ids (0x10/0x1e)** — new `cli/src/place/cframe.js` holds
  the spec's 24-entry snapped-rotation table (id → Euler degrees, fitted
  against Rojo byte-for-byte). The reader now always carries the rotation
  matrix; the writer emits the snapped id when a matrix matches a table
  entry (Studio's canonical form) and id 0 + matrix otherwise. Undefined
  ids are preserved verbatim. Rojo-built `rotations.rbxl` fixture covers
  all 24 ids.
- **Content (0x22)** — decoded/emitted per the pooled layout (zigzag source
  types, uri/object/external-object pools), verified byte-for-byte against
  Rojo output and through Rojo ingest. XML forms `<uri>` / `<null>` /
  `<Ref>` supported both ways. Internal-vs-external object distinction has
  no XML form (single `<Ref>`); unattributable pool leftovers make the
  chunk opaque with a warning — never dropped. New `content.rbxl` fixture.
- **AssetContentMap (0x23)** — binary decode/encode (sequential per
  instance, bundle-id flag + entries with base64 data) and the XML JSON
  form. Bundle-only maps refuse XML conversion explicitly (dropped with
  warning count) — the XML spec forbids writing them as empty.
- **Bytecode (0x1d) pass-through** — raw bytes are retained (base64 in the
  model) and re-emitted verbatim, never interpreted; written files carry
  no SIGN chunk so preserved bytecode stays inert. XML form is
  `<BinaryString>` base64. (Previously: bytes were discarded on read and
  writes refused.)
- **UniqueId XML form** — 16-byte hex (Random bit-rotated, Time/Index LE),
  conversion in both directions verified against Rojo 7.8.1 with crafted
  vectors.
- **XML enum tokens** — numeric tokens (the XML spec's canonical form) now
  encode as Enums; named tokens resolve through prop-name tables
  (Material: 40 names, Shape/PartType: 3, RunContext: 3) extracted
  empirically from Rojo 7.8.1's reflection DB. Unknown names still refuse
  explicitly. XML `<int>` encodes Int32, except the prop literally named
  BrickColor (0x0b). Net effect: `game2.rbxlx` → `.rbxl`, refused in 0.6.0,
  now builds natively and re-reads equal to the Rojo binary fixture.

### Changed
- Three Phase 3A tests updated to the new (correct) behavior: snapped
  CFrame emission in the per-type parity test, unknown-name refusal in the
  refusals test, and the pipeline test now asserts the XML→binary build
  succeeds. Eight new Phase 3B tests (table, fixtures, tokens, UniqueId
  vectors, synthetic ACM/Bytecode/Content-object, Rojo oracle).

### Not yet / known limits
- Enum name tables are prop-name-keyed and partial (only Material, Shape,
  RunContext verified). Newer Studio material names Rojo 7.8.1 rejects are
  absent rather than guessed.
- UniqueId Random: binary assumed i64 LE (struct-wide LE convention);
  the XML bit-rotation mapping itself is Rojo-verified. Studio-written
  files were not available to cross-check endianness.

## 0.6.0 — 2026-12-21 — Phase 3A: native binary serializer foundation

### Added — `cli/src/place/binary-write.js`
- **Native .rbxl/.rbxm writer**: full place model → binary (header, META,
  SSTR, INST, PROP, PRNT, END). Exact inverse of the Phase 1 reader;
  interleaved/zigzag/Roblox-float encodings, accumulated referents with
  remapping, service markers preserved, PRNT written in Studio's
  depth-first post-order.
- **Pure-JS LZ4 block encoder** (greedy hash matcher; per-chunk uncompressed
  fallback when compression doesn't shrink) and **ZSTD encoding** via the
  optional zstd CLI. `buildPlaceFile` gains the native path after surgery
  and Rojo (precedence preserved); `shipdock build --compress lz4|zstd|none`.
- **SharedString handling**: emitted as plain String by default (rbx-dom
  rejects 0x1c SharedString Source — verified with minimal repros against
  Rojo 7.8.1; Studio accepts String). `{ sharedStrings: "shared" }` opts
  into the spec-exact SSTR form.
- **Explicit refusals**: Bytecode, Content/AssetContentMap, opaque values,
  XML enum tokens (need reflection tables), ambiguous XML `<int>`, and
  dangling referents fail the build with every offending
  instance+property named. Nothing is silently dropped; refused builds
  write no file.

### Fixed — binary reader Color3uint8 values
- `Buffer.prototype.map` coerced {r,g,b} objects to 0, silently zeroing
  Color3uint8 values since Phase 1. Found by the serializer's Rojo oracle;
  fixed and regression-tested.

### Tests
- CLI 193 pass / 1 skipped (was 185). New: LZ4 encoder round-trips, deep-equal
  binary fixture round-trips (game/game2/Turret/rich × lz4/none/zstd),
  per-type parity across every supported type, shared-string modes,
  refusal quality, pipeline integration, and a Rojo (rbx-dom) ingestion
  oracle that parses our written .rbxm (skips when rojo is absent).

## 0.5.0 — 2026-12-21 — Phase 2: project intelligence, agent depth, file-engine fidelity

### Added — deep project intelligence (`cli/src/place/index.js`)
- **Relationship graph**: requires (incl. `local RS = game:GetService(...); require(RS.Mod)`),
  code-creates, remote ops (FireServer/InvokeServer/OnServerEvent/dotted chains/variable
  aliases), containment — every edge carries `evidence: "static"` + a confidence
  (`static-literal` vs `static-heuristic`). Nothing is ever upgraded to
  "runtime-confirmed" from static analysis.
- **Remote cross-linking**: client fires ↔ server handlers, invoke pairs, Bindable
  buckets; warnings for dangling remotes (fired, no handler), RemoteFunctions with no
  `OnServerInvoke` (deadlock), client-side DataStore access, code-created duplicates of
  existing instances, missing `WaitForChild` targets (code-created ones noted, not
  false-warned), duplicate names. Signal/property chains (`LocalPlayer`, `PlayerAdded`)
  are not false-warned.
- **UI hierarchy**: per-GUI-root entries (buttons/labels, scripts inside by full path).
- **Game systems**: heuristic grouping (union-find over relationships + shared name
  tokens, document-frequency filtered so service names don't collapse everything).
- **Context queries** (`place_query_context`, `shipdock context`): rank scripts/remotes/UI
  for a request with dependency closure (requires, required-by, same-remote peers,
  services, DataStores) and suggested first reads.

### Added — file engine (`cli/src/place/binary.js`, `build.js`, NEW `merge.js`)
- **ZSTD decode via optional `zstd` CLI** (`SHIPDOCK_ZSTD_BIN` override): Node 20 ships no
  zstd in `node:zlib` and a pure-JS decoder is 1k+ risky lines, so ShipDock follows the
  existing rojo/luau-analyze precedent — zero-dep core, external binary when present,
  honest inventory + guidance when absent. Verified live: a real zstd-compressed `.rbxl`
  decodes identically to its LZ4 twin; with the binary hidden it refuses with exit 2.
- **Spec-exact binary→XML property conversion**: CoordinateFrame children, UDim/UDim2,
  Rect2D, sequences, Color3uint8 packing, Font, OptionalCFrame, PhysicalProperties…
  Rotation-id CFrames / UniqueId are dropped with a counted warning — never guessed.
- **Model merging** (`place_merge`, `shipdock merge`): merge `.rbxmx`/`.rbxm` into a place
  under a container path; clash policies error/suffix/replace; missing containers created
  as Folders and reported; cloned referents renumbered (no collisions).

### Added — quality gates & tasks (`lintPlaceFile`, `cli/src/tasks.js`)
- **`shipdock lint` / `place_lint`**: structural validation + intelligence warnings +
  real luau-analyze over extracted sources when installed; always lists what remains
  unverified (runtime behavior, visuals).
- **Task warning-regression gate**: baselines snapshot warnings; verification FAILs on
  any NEW warning. New `task_plan` (context-seeded checklist), `task_resume`
  (interrupt recovery), `task_report` (final changed/passed/unresolved report).
- **Agent loop**: identical failing tool calls are detected and the result tells the
  model to change approach instead of repeating; system prompt now routes through
  `place_query_context` before edits and requires `place_lint` evidence.
- **Runtime overlay** (`place_import_runtime`): live Studio GUI observations (via
  `forge_run`) merge into the file index — UI entries become runtime-confirmed,
  script/remote facts stay static. `physics_audit` file-side BasePart census.
- `validateModel` now rejects scripts placed directly under the DataModel.

Tests: CLI 185 pass / 1 skipped (was 175). New fixtures `game2.rbxl(x)` (shop/inventory/
trade systems with planted dangling remote, client DataStore, code-created duplicates)
and `Turret.rbxm(x)`.

## 0.4.0 — 2026-12-21 — ShipDock: place engine + tasks + Open Cloud publishing

The RoForge → ShipDock transformation (see `docs/SHIPDOCK_AUDIT.md` for the
full KEEP/IMPROVE/REPLACE/BUILD/REMOVE audit). RoForge remains a working
alias (`roforge` command, `forge_*` tools, `~/.roforge` config).

### Added — local place engine (`cli/src/place/`)
- **XML places/models** (`.rbxlx`/`.rbxmx`): full parse + serialize with
  byte-for-byte preservation of untouched properties; CDATA script sources.
- **Binary places/models** (`.rbxl`/`.rbxm`): LZ4/uncompressed chunk decode
  (META/SSTR/INST/PROP/PRNT), 20+ property types, hierarchy rebuild;
  script `Source` editing via PROP-chunk surgery, verified by re-parse.
  ZSTD chunks (Studio's current default) → header/chunk inventory +
  conversion guidance, never a fake decode.
- **Project index**: scripts w/ hashes, require-graph resolution, remote
  cross-references, DataStores, duplicate-sibling/placement warnings.
- **Extract/pack**: place ⇄ editable workdir (`.server.lua`, `.lua`,
  `.shipdock.json`, `.instance.json`); pack preserves untouched content
  verbatim, never deletes silently (`--prune` to opt in).
- **Build pipeline**: validate → serialize → re-parse verify; `.rbxl` via
  surgery or `rojo build` when a project is present.
- **CLI**: `shipdock inspect|extract|build|diff|doctor|publish|tasks`;
  TUI slash `/place`, `/doctor`, `/tasks`; `shipdock` bin alias.

### Added — agent
- Tools: `place_inspect`, `place_tree`, `place_read`, `place_write_script`,
  `place_diff`, `publish_place`, `task_create/update/verify/list`.
- System prompt now follows plan→inspect→checkpoint→edit→verify;
  iteration cap default 12 → 30.
- Plugin: `forge_output` — recent Studio Output lines (new `OutputLog.lua`
  LogService buffer) for runtime verification evidence.

### Added — publishing
- Roblox Open Cloud place publishing (`publish_place` tool,
  `shipdock publish`): `ROBLOX_OPEN_CLOUD_API_KEY` / `ROBLOX_UNIVERSE_ID` /
  `ROBLOX_PLACE_ID`, `Published`/`Saved` versions of `.rbxl`/`.rbxlx`.
  Complements the existing ShipDock Cloud platform tools.

### Changed
- Product rebranded ShipDock; config dir `~/.shipdock` for new installs
  (legacy `~/.roforge/config.json` honored); `SHIPDOCK_CONFIG_DIR` env.
- `shipdock_*` platform tools documented as **ShipDock Cloud** to
  distinguish from the local product of the same name.

### Tests
- 15 new place-engine/task/publish tests (real Rojo fixtures); CLI suite
  160 → 175 pass. Plugin rebuilt (`RoForgeBridge.rbxm`) and revalidated:
  tools battery now 35 calls incl. `forge_output`, smoke/PNG/DEFLATE/Pro
  validators green, `luau-analyze` syntax gate clean.

## 0.3.25 — 2026-10-14

### Fixed (provider bugs from live use)
- **Gemini "additionalProperties" error**: Gemini's function declarations
  accept an OpenAPI 3.0 subset that does not allow `additionalProperties`.
  RoForge's strict tool schemas carry it, so every Gemini request was
  rejected. It is now stripped (recursively) before sending — schemas are
  unchanged for every other provider.
- **Groq output-TPM 429s**: requests no longer rely on Groq's default
  (uncapped) output — `max_tokens` (8000 default) is always sent, so a
  single response can no longer exceed a 9k-tokens/minute tier by itself.
  A 429 now produces a friendly, actionable message (which limit, how long
  to wait, `/model` hint) instead of a raw API blob.

### Added
- Provider regression tests: Gemini schema stripping, max_tokens sent,
  429 → friendly error.

## 0.3.24 — 2026-09-20

### Fixed (Roblox API accuracy audit)
Audited every Roblox API the product touches against the current Studio
API dump + official docs. Four real bugs found and fixed:

- **`Part.Color3` does not exist** — the real property is `Part.Color`
  (type Color3). All scene JSON (demo house, obby scaffold), the agent's
  system prompt, and the skills now use `Color`. Setting `Color3` on a
  part threw "not a valid member" in real Studio, silently dropping every
  part color.
- **ChangeHistoryService: the undo/redo tools used a removed API**
  (`SetChangePoint` / `SetChangeHistoryIndex` / `ChangeHistoryIndex` no
  longer exist). Rewritten on the modern API: `SetWaypoint`, `Undo`,
  `Redo`, `GetCanUndo`, `GetCanRedo` — and a new `forge_redo` tool.
  Checkpoints are now honest named waypoints; undo is step-based
  (`forge_undo {steps: N}`).
- **Removed the `game:Screenshot` fallback** in the client plugin —
  `DataModel:Screenshot` was removed from Studio (~0.714);
  StudioCaptureService is the only path.
- **`Sound.Looped`, not `Loops`** — corrected in the visuals skill.

### Hardened (harness fidelity)
- Harness now REJECTS unknown Part/SpawnLocation/MeshPart properties
  exactly like real Roblox (`Color3` on a Part now errors in tests, so
  this bug class can never ship again).
- `buffer` bytes are read with `tostring(buf)` (the documented path).
- Tool battery: 32 bridge calls — new regression steps prove the
  Color3 rejection, Color read-back, and redo.

## 0.3.23 — 2026-09-20

### Added
- **RoForge Skills** (ECC-style progressive disclosure): the agent now
  ships with domain playbooks that load on demand instead of relying on
  the model to know Roblox:
  - System prompt lists each skill (name + "Use when …" trigger, ~1 line)
  - New `roforge_skill` tool loads the full playbook when a task matches
  - Six bundled skills: `obby-course` (scaffold + attribute contract +
    difficulty), `character-player` (humanoid, respawn, attributes),
    `ui-hud-menus` (ScreenGui/HUD/menu patterns), `data-saves`
    (DataStore pcall/retry/fallback, session locks), `monetization`
    (gamepass/dev product kiosk flow, pricing), `visuals-presentation`
    (palette/material/neon/lights/sound/particles)
  - Integrity tests: frontmatter triggers required, bodies load, fences
    balanced, tool errors list available skills
- This is the "tool skills" layer: the tools are the hands, the skills
  are the know-how — a free-tier model + skills now follows proven
  sequences instead of hallucinating Roblox APIs.

## 0.3.22 — 2026-09-15

### Added
- **`roforge scaffold obby`**: pushes a *playable* obby into your open
  place through the bridge — 19-part course (platforms, lava, a moving
  platform, coins, checkpoint pads, shop kiosk), plus four wired
  scripts:
  - `ObbyData` — leaderstats (Coins/Stage) with DataStore load/save
    (degrades to in-memory with a hint if API Services are off)
  - `ObbyGameplay` — coins (respawn in 10s, 2x with pass), checkpoint
    pads, kill bricks, moving platforms (tween), respawn-at-checkpoint
  - `ObbyShop` — gamepass kiosk via ProximityPrompt (set `PASS_ID`
    after creating the pass; safe no-op until then)
  - `ObbyHUD` — local coins/stage/pass readout
  - `forge_write` gains a `class` arg (Script / LocalScript /
    ModuleScript) so the scaffold — and the agent — can write
    LocalScripts.
  - Scaffold integrity test in CI (scene JSON, part/attribute
    completeness, every script compiles).

### Improved
- **System prompt**: for game requests the agent now points at the
  scaffold first and extends it, instead of building game systems from
  scratch.

## 0.3.21 — 2026-09-15

### Improved
- **`forge_create` now reports the values it actually applied**
  (`Size = 5, 5, 5` instead of a bare `set Size`), so the model sees
  ground truth after every create and stops guessing whether properties
  landed. Failed properties still show the exact Roblox error.
- **`forge_viewport` gains `{small: true}`**: a compact 320×180 capture
  sized for a free-tier model's context window — this is what the model
  uses to see its own work.
- **System prompt (blunter, for weaker models)**: build models with ONE
  `forge_import` JSON scene, never repeated `forge_create` calls; always
  pass `Size`/`Position` in the same call as `forge_create`; look at the
  result with `forge_viewport({small: true})` and fix in place instead of
  deleting and rebuilding.

## 0.3.20 — 2026-09-15

### Fixed
- **Demo house imported 0 of 12 parts**: `house.json` used the abstract
  class `BasePart`, which `Instance.new` rejects in real Studio. All parts
  are now `Part` with correct geometry (sits flush on the baseplate,
  gabled slate roof, door, windows, chimney).
- **`forge_game_info` used `game.ServerName`, which does not exist** on
  DataModel in current Studio. It now reports `game.Name` (the place
  name) instead.
- **Duplicate plugin installs**: `install-plugin` and `demo` now warn when
  other `RoForge*.rbxm` files are still in the Studio plugins folder
  (Studio loads every file there, so two versions run at once and jobs
  flap between them).
- **Harness fidelity** (test infra): `Instance.new` now rejects
  non-creatable/unknown classes exactly like Studio (`Invalid class
  name: …`); renaming an instance updates the parent's child map;
  `Size`/`Position`/`CanvasSize` are no longer force-typed as UDim2 for
  every class (they're Vector3 on parts); `workspace` has a
  `CurrentCamera`; `DataModel` no longer fakes a `ServerName` member.

### Added
- **Vector/value coercion in `forge_set_property` and `forge_create`**
  (bridge + client): the model can now pass `"20, 1, 20"`,
  `"{20,1,20}"`, or `{x=20,y=1,z=20}` and get a real `Vector3` — plus
  `UDim2` (`"sx, ox, sy, oy"`), `Color3` (`"r, g, b"` or `{R,G,B}`,
  0-1 or 0-255) and `CFrame` (`"x y z"` / 12-number) strings. This is
  what lets the agent actually build sized, positioned models instead of
  getting "Vector3 expected, got string".
- **`forge_screenshot` camera fallback** (bridge): when
  `StudioCaptureService` is unavailable or not permitted, the screenshot
  is rendered from `workspace.CurrentCamera` into an offscreen
  `RenderSurfaceTexture` and encoded to PNG — so screenshots work even
  without the Studio screenshot permission. Errors now say which path
  failed and why.
- **Tool battery expanded**: vector coercion, table-form properties,
  abstract-class rejection, and `Place name: Place1` assertions — 28
  bridge / 12 client calls.
- **System prompt**: model-building rule — build models with one
  `forge_import` JSON scene, then verify with `forge_viewport`.

## 0.3.19 — 2026-09-14

### Fixed
- **`forge_screenshot` / `forge_viewport` failed on current Studio**: the
  capture object returned by `StudioCaptureService:CaptureScreenshot` was
  read from the wrong variable, so both tools fell through to the removed
  `game:Screenshot` API ("Screenshot is not a valid member of DataModel").
  The capture object is now handled correctly in both plugins (file
  screenshot + viewport base64 image).
- **`forge_game_info` (bridge + client) used `RunService:IsPaused`, which
  does not exist** ("IsPaused is not a valid member of RunService"). The
  studio mode now comes from `IsRunning`/`IsStudio`, pcall-guarded.
- **`forge_tree` rejected lowercase roots** ("unknown root 'workspace'").
  Root names are case-insensitive now.
- **Path errors on `forge_read`/`forge_write`/`forge_delete` raised a raw
  error instead of a readable one**: the "no child named …" message itself
  indexed the nil instance (bridge + client).

### Added
- **Tool execution tests in CI**: every `forge_*` tool (24 bridge / 9
  client) now executes under a stubbed Studio harness, asserting no Roblox
  API crash signatures ("is not a valid member", "attempt to call
  missing", …) and matching the expected result text. The harness stubs
  are verified against the current Roblox API dump
  (`StudioCaptureService`, `Selection`, change history, `HttpService`
  JSON).
- **`roforge demo house`**: builds a small house into your open place
  through the bridge (import → tree → screenshot) — a fast end-to-end
  check that the tools produce real results in Studio.

## 0.3.18 — 2026-09-14

### Fixed
- **`Save & connect` / `Save settings` crashed (`string.trim`)**: Luau has
  no `string.trim` — both plugins now use a local `trim()` helper. This was
  why pasting the bridge token did nothing (the save handler died before
  storing it, so the CLI kept rejecting the empty token with HTTP 401) and
  why the client chat stayed dead after entering an API key.
- **Bridge status now shows the real reason when not connected**:
  network errors, `HTTP 401 — token mismatch`, and an explicit
  "enable Game Settings > Security > Allow HTTP Requests" hint (the
  loopback HTTP the bridge uses is blocked by Studio until that place
  setting is on).

### Improved

### CI
- New static checker (`check_luau_api.mjs`) fails the build on string
  methods that don't exist in Luau (`trim`, `split`, `startsWith`, ...) —
  the "hallucinated JS method" bug class is now guarded.

## 0.3.17 — 2026-09-14

### Fixed
- **Toolbar button click crashed (`Visible` on dock)**:
  `DockWidgetPluginGui` has no `Visible` property — show/hide is controlled
  by `Enabled`. The toggle handlers in both plugins now use `Enabled` only.
  (Plugins already started and printed their ready lines; only the
  button-click handler was affected.)

## 0.3.16 — 2026-09-14

### Fixed
- **Toolbar button dead after click (`ClickableWhenOff`)**: that property
  does not exist on `PluginToolbarButton` — a hallucination on our side.
  Replaced with the real `ClickableWhenViewportHidden` in both plugins.
  Because the crash happened before the button's click handler was attached,
  this is also why the button appeared but did nothing.
- The smoke-test harness now enforces the **real** `PluginToolbarButton`
  property set (`ClickableWhenViewportHidden`, `Enabled`, `Icon`), so
  invented property names can never ship again.

## 0.3.15 — 2026-09-14

### Fixed
- **"Argument 3 missing or nil" at plugin startup (both plugins)**: the
  traceback pointed at `toolbar:CreateButton(label, tooltip)`. Recent Studio
  builds use the signature `CreateButton(buttonId, tooltip, iconname, text)`
  where the icon argument is required. Plugins now call the full
  `(id, tooltip, icon, text)` form (empty icon = text-only button, matching
  the documented Icon fallback) and fall back to the classic 2-argument form
  on older builds. If neither works the plugin still starts — the dock is
  the primary UI — and Output explains where to re-open it.

## 0.3.14 — 2026-09-14

### Fixed
- **Plugin startup crash on `UIPadding`**: we set `PadTop/PadBottom/...`,
  but the real property names are `PaddingTop/PaddingBottom/...`. Fixed in
  both plugins; the smoke tests now reject unknown property names per class.
- **Toolbar name collision**: both plugins created a toolbar named
  "RoForge". The bridge's toolbar is now "RoForge Bridge".

### Improved
- Plugin startup failures now include the **exact file and line** in the
  Output warning (xpcall + debug.traceback), so any remaining startup issue
  is diagnosable in one log paste.

## 0.3.13 — 2026-09-14

### Fixed
- **Plugins failed to start in Studio** with "BackgroundColor3 is not a
  valid member of DockWidgetPluginGui" (bridge) and a follow-on startup
  error (client): the dock widget had a background color set on it, but
  `DockWidgetPluginGui` has no such property. The dock's root Frame paints
  the background instead.
- New **plugin smoke tests** (CI + local): each plugin's full `start()`
  now runs under a stubbed Studio that replicates the engine's strict
  property and argument checks, so this bug class is caught before ship.

## 0.3.12 — 2026-09-13

### Fixed
- **Plugins now actually load in Studio.** Eight `require` calls in the
  bridge and two in the client referenced sibling modules as if they were
  children (`require(script.Pro)` from `LocalTools` instead of
  `require(script.Parent.Pro)`, etc.). Studio errored at load time with
  "Pro is not a valid member of ModuleScript …" and the plugins never
  started. All 10 paths fixed and verified against the built tree.
- New CI gate: `scripts/check_plugin_requires.mjs` resolves every
  `script.*` require against the real Instance tree and fails the build
  on any broken level — this bug class can no longer ship.

### Added
- `roforge install-plugin [bridge|client] --name <file>` — install a
  plugin under a different filename. Studio remembers a declined
  first-run prompt per filename, so a fresh name re-triggers the prompt.
- `install-plugin` help now documents the `client` argument.

## 0.3.11 — 2026-09-13

### Changed
- **Plugins now ship in the classic XML format** (same `.rbxm`
filename, classic XML inside). Modern Studio reads both formats, but
older Studio builds can only read the classic one — this makes the
plugins work on any Studio version. If Studio showed a one-time prompt
about the plugin and it was declined, the new file content re-triggers
the prompt.

## 0.3.10 — 2026-09-13

### Fixed
- **0.3.9 npm package shipped stale plugin dists.** `cli/dist/` (the
copy bundled into the npm package, used first by `roforge
install-plugin`) had not been synced with the 0.3.9 rebuild, so npm
installs still received the broken plugins. `cli/dist` is now synced
with the rebuilt `studio-bridge/dist` and `client/dist`.

## 0.3.9 — 2026-09-13

### Fixed
- **Studio file plugins now actually load.** The bundled `RoForgeBridge.rbxm`
  and `RoForge.rbxm` had no executable script at the model root (everything
  was `ModuleScript`s), so Studio silently loaded them and did nothing — no
  toolbar button, no dock, and the plugin was missing from the Plugin
  Manager. Both plugins now ship a proper entry
  (`src/Root/init.server.luau`, matching Rojo's own plugin template) that
  runs at plugin load time, guarded by the `plugin` global so importing the
  model into a place is a no-op.
- **Rebuilt with Rojo 7.7.0 conventions.** Rojo 7.x treats a lone `X.json`
  next to `X.lua` as a separate JSON module, so the old `X.json` sidecars
  were injecting 16+ junk instances into the model. They're gone; module
  roots now use the `init.lua` convention (e.g. `Bridge/init.lua`), which
  Rojo merges into a single `ModuleScript` with its siblings as children —
  the tree the Lua `require`s already expect.
- Rebuilt `studio-bridge/dist/RoForgeBridge.rbxm` (10 instances),
  `client/dist/RoForge.rbxm` (13 instances).

## 0.3.8 — 2026-09-13

### Fixed
- **`roforge install-plugin` paste-in comment:** copying a doc line with its
  trailing `:: comment` (cmd.exe passes `::` as an argument) used to fail
  with a cryptic `unknown plugin: ::`. The CLI now detects the pasted
  comment/arrow and prints exactly what to run instead.

## 0.3.7 — 2026-09-13

### Security hardening (massive battery — 51 new checks, all green)
- **`cli/test/security.test.js`** (29 tests) + 2 allowlist tests: the
  security/production gate for the network surface, plugin surface, config
  store, and offline behavior.
- **Plugin SSRF guards (real gaps found & fixed):**
  - redirect-following was an SSRF hole — a 302 to a private address is now
    refused; redirects are manual, ≤3 hops, and **every hop re-validates**
    against the public-host guard;
  - host check is now fail-closed: IPv4 numerics (decimal/octal/shorthand,
    normalized by the URL parser) and all non-public IPv6 forms
    (`[::1]`, link-local, ULA, IPv4-mapped) are rejected;
  - response bodies are **capped at 1 MiB** while streaming (a hostile
    public host can't stream gigabytes into memory);
  - header values with CRLF/control characters rejected at load time;
  - `read-file` now resolves symlinks (`fs.realpathSync`) and re-checks
    project-root containment — a link pointing outside is refused;
  - backslash paths (`..\win\path`) count as traversal on every platform.
- **Bridge server:** constant-time token comparison
  (`crypto.timingSafeEqual`); loopback bind, 16 MB result cap, job-id
  traversal patterns, oversized bodies, and malformed JSON all covered by
  live-HTTP tests.
- **Config store:** API-key file now written `0600` in a `0700` dir (was
  umask-dependent); `deepMerge` refuses `__proto__`/`constructor`/`prototype`
  keys; corrupt config degrades to `{}`.
- **Supply chain:** both npm packages have **zero runtime dependencies**
  (verified) — nothing to audit, nothing to be compromised through.
- **Closed Pro module** (private repo): hardened against a poisoned
  `RoForgeProStore` — `restore` type-checks the record and pcall-guards the
  rebuild (a hand-edited/malicious entry returns a clean "corrupt snapshot",
  never a throw); `listSnapshots`/`listShared` type-guard records. 9 new
  adversarial checks → **57/57**.

### Added — LRM as an AI addon
- `plugins.allowedCommands` config (default `["roforge"]`, sanitized) wired
  through `buildTools` — extend it to run other binaries from plugins while
  keeping every guarantee (no shell, approval gate, caps).
- `cli/examples/plugins/lrm-status.json` — read-only
  [`lrm`](https://github.com/hacvilke/lrm) tools (`lrm_repo_status`,
  `lrm_repo_log`, `lrm_repo_peers`) so the agent can see P2P VCS state;
  docs section in `docs/PLUGINS.md`.

### Tests
- CLI **145/145** (51 new security/allowlist checks), server 21/21, Pro
  60/60, PNG + DEFLATE valid, analyze clean (both repos), e2e OK, closed
  suite 57/57.

## 0.3.6 — 2026-09-13


### Added — strict declarative plugin system (CLI)
- **JSON-only plugins** in `<project>/plugins/*.json` and
  `~/.roforge/plugins/*.json` (plus `ROFORGE_PLUGINS_DIR`). No code fields —
  the validator is a strict allowlist at every depth, so a plugin cannot
  contain malicious intent by construction.
- Four actions: `http` (public https only — localhost/private hosts rejected
  at load time), `command` (allowlist: `roforge`; argv array, no shell),
  `read-file` (project-root-relative, size-capped), `transform` (placeholder
  fill). No env/key injection — the only substitution is `{{arg}}` for
  declared input args.
- Guarantees: mutating actions (POST/PUT, command) always approval-gated;
  outputs capped (default 8,000 chars, hard 64 KB); rejections listed in the
  TUI status line and the agent's system prompt.
- Two working examples in `cli/examples/plugins/` and `docs/PLUGINS.md`.
  Wired into `buildTools` as a third tier; `cfg.plugins.enabled = false`
  disables it.

### Fixed

### Tests
- CLI 114/114 (20 new plugin-system tests),
  server 21/21, PNG + DEFLATE valid, analyze gate clean, e2e demo OK.


## 0.3.4 — 2026-09-13

### Added — "where do I get the plugin?" is now a one-liner
- **`roforge install-plugin [bridge|client]`** — copies the built `.rbxm`
  straight into your OS Roblox Studio plugins folder (Windows:
  `%LOCALAPPDATA%\Roblox\Plugins`, macOS: `~/Documents/Roblox/Plugins`,
  Linux: `~/.local/share/Roblox/Plugins`). `--list` shows the target dir.
- **The plugin now ships inside the npm package** (`cli/dist/*.rbxm`), so
  `npm i -g roforge-cli && roforge install-plugin` works with no git clone
  and no rojo. A test keeps the bundled `.rbxm` byte-identical to the repo
  build.

### Fixed
- **TUI now shows the bridge token** while waiting for Studio (the `/studio`
  line and the startup banner) — previously only `roforge studio` printed it,
  so TUI users had no token to paste into the plugin dock.
- **The agent no longer invents connection steps** — the system prompt now
  tells it the exact install path and that the RoForge Bridge plugin is *not*
  in the Roblox Toolbox (it's installed from the bundled `.rbxm`).
- Help / README / docs: "not in the Toolbox" spelled out in every place that
  explains connecting Studio.

### Tests
- 8 new tests (plugin install: per-OS target dirs, source resolution, copy
  behavior, npm↔repo parity, TUI token visibility) — CLI total **94/94**.


## 0.3.2 — 2026-09-14

### Fixed
- **Free default model was dead** — the shipped free slug (`qwen/qwen3-coder:free`)
  was retired from OpenRouter's free tier, so a fresh install with only a free
  OpenRouter key hit a 404. New default: `nvidia/nemotron-3-super-120b-a12b:free`,
  verified live (public models API + real tool-calling request). A comment in
  `config.js` documents the free-tier churn and where to find live slugs.
- **Flaky first request could kill a turn** — OpenAI-compatible requests
  (OpenAI + OpenRouter) now use a 60s per-attempt timeout with one automatic
  retry on network-level failures (`UND_ERR_CONNECT_TIMEOUT`, DNS, EPIPE…).
  Ctrl+C aborts are never retried.
- **Retired free slug 404s** now say exactly what happened and what to do:
  the paid replacement slug (parsed from OpenRouter's body) plus the
  `?max_price=0` list for live free models.

### Added — flicker-free TUI ("live region")
The terminal UI now renders the active assistant block as a **LiveRegion**:
a small bottom block that is rewritten in place (one write per frame, no
intermediate clears) while everything committed above it stays put — the
same framebuffer/differ idea behind Claude Code's TUI, sized to preserve the
terminal scrollback instead of owning the whole screen.
- Streaming markdown updates in place; the growing partial line is rewritten
  without touching committed lines.
- Status line (spinner + step label + cost) lives on the region's last row
  and updates without scrolling.
- Tool cards, approvals, and results commit to history as they happen; each
  assistant segment gets its own `RoForge>` header.
- Terminal resize erases and re-renders the region (no stale-width artifacts).
- Piped/non-TTY output keeps the legacy append rendering (auto-detected).
- Correctness is pinned by a fake-terminal test suite (screen grid + cursor +
  scroll simulation): in-place rewrite, scroll-at-screen-bottom invariant,
  release/commit, sameLine header, resize erase, word-aware styled wrapping
  incl. hard-broken long words — plus an end-to-end TUI turn test and a
  real-PTY smoke driver (`cli/scratch/pty-smoke.mjs`).

### Changed
- Markdown renderer now emits styled segments (heading bold, bullets cyan,
  numbered dim, quotes dim, inline code cyan, **bold** bold); the legacy
  string output is generated from the same segments, so piped output looks
  identical.
- Config tests assert the free model via `PROVIDERS.openrouter.freeModel`
  instead of pinning a slug (free tier churns).

## 0.3.1 — 2026-09-13

### Fixed (from the first real Windows install)
- **Config: env-var-style keys now work anywhere in `config.json`** —
  `{"bridge": {"OPENROUTER_API_KEY": "…"}}` (or top-level) is imported onto
  the right provider. Previously only the canonical `openrouterKey` field was
  read, so hand-written configs silently showed "no API key found".
- **"No Anthropic API key" dead-end** — with zero keys configured, `auto`
  mode now errors with `No API key found … run roforge login …` instead of
  silently routing to Anthropic; `roforge chat` shows the same friendly error
  (no stack trace).
- **TUI: shell commands get a hint** — typing `roforge login` (or
  `npm`/`node`/`npx`/`git …)` into the TUI now prints "that's a shell
  command — /exit first" instead of being sent to the model.
- **TUI: version banner** now reads from `package.json` (was hard-coded 0.2.0).
- **TUI: `/model <name>`** warns (softly) on unrecognized model names.
- **Windows: `roforge login`** falls back to a visible paste prompt when raw
  terminal input isn't supported (legacy consoles).
- Config path resolves lazily (honors `ROFORGE_CONFIG_DIR` set after import —
  tests + late env).

### Added
- Regression tests: lenient config import, no-key friendly error, explicit
  provider named error, TUI shell guard (63 CLI tests total).

## 0.3.0 — 2026-09-12

### Fixed
- **DEFLATE multi-block streams**: blocks > 65 535 input bytes now emit
  several zlib blocks in one continuous bitstream (zlib only byte-pads the
  *final* block; stored blocks get byte-aligned LEN/NLEN headers). Previously
  every block was byte-padded, which inflated as garbage past the first block.
  Validated byte-exact against Node `zlib` on 12 cases (16 KB → 2.4 MB,
  incompressible 200 KB, mixed dynamic/stored, 65 536-byte edge).
- **Per-block stored fallback**: each block independently picks dynamic vs
  stored by exact bit cost — incompressible chunks inside a big stream no
  longer inflate the archive (200 KB random: 200 026 B vs 200 000 B input;
  half-repetitive half-random 200 KB: 101 184 B).

### Added
- **`forge_import`** (approval-gated): applies a `forge_export` JSON back
  into Studio — recreates the instance tree with properties (Vector3 from
  `{X,Y,Z}` or `"x y z"`, Color3 from `{R,G,B}`, CFrame from string), script
  sources, and attributes. `dry_run=true` previews the node/class count;
  `path` reads the JSON from a plugin-folder file; max 500 nodes per call.
  Closes the export → edit → import loop.
- **`forge_export`** now includes each instance's `Name` (round-trips into
  `forge_import`).
- **`forge_diff`** now reports property-level changes too: `~` lines for
  changed `Name`/`Position`/`Size`/`CFrame`/`Color`/`Anchored`
  (snapshot → now), next to the existing added (+) / removed (−).

### Changed
- Bridge toolset 23 → 24 tools (`forge_*`).

## 0.2.0 — 2026-09-12

### Added
- **Vision on both Studio tiers**: the model sees the 3D viewport via the
  bridge plugin's `forge_viewport` (real PNG, our own encoder + RFC 1951
  DEFLATE compressor), and Studio's built-in MCP screenshot/capture tools are
  auto-detected and their images flow to the model too.
- **Undo-able edits**: `forge_checkpoint` / `forge_undo` / `forge_checkpoints`
  wrap `ChangeHistoryService` — checkpoint before a destructive batch, roll
  back after. `forge_undo` is approval-gated.
- **More Studio tools**: `forge_find` (name/class search), `forge_bulk_create`
  (paste-style multi-create, approval-gated), `forge_snapshot` + `forge_diff`
  (instance-tree diff: what was added/removed), `forge_export` (subtree JSON:
  properties, script sources, attributes).
- **TUI**: streaming Markdown rendering (headings, lists, code fences,
  bold/inline code, blockquotes) drawn line-by-line as tokens arrive;
  `--no-color` / `ROFORGE_NO_COLOR` / `NO_COLOR`; expandable tool output —
  each tool call gets an id, multi-line results show a first line plus
  `(more: /out n)`; `/out [n]` prints full output, `/out` lists recent calls.
- **Windows guard**: the TUI verifies raw terminal mode is available and
  exits with guidance (Windows Terminal / PowerShell 7+) instead of hanging.
- **Multi-provider + free tiers**: Gemini, Groq, OpenRouter joined Anthropic
  and OpenAI. `provider: "auto"` routes free-tier-first
  (gemini → groq → openrouter → anthropic → openai); `ROFORGE_FREE_FIRST=0`
  reverses; `--provider` / `provider:model` pins. `roforge providers` lists
  everything.

### Changed
- Bridge toolset 12 → 23 tools (`forge_*`).
- `tools/call` MCP responses now extract image content blocks instead of
  JSON-stringifying them into text.
- PNG transfer size cut ~23× by real DEFLATE (was stored blocks).

### Packaging
- `cli/package.json` publish-ready: `files`, `keywords`, `engines`
  (Node ≥ 18.17), package-level `cli/README.md`. No runtime dependencies —
  ever.

## 0.1.0 — initial scaffold

- Local-first CLI/TUI agent (Claude-Code-style loop, streaming, approval
  gates, per-turn token/cost footer).
- BYOK providers: Anthropic (SSE streaming, tool use), OpenAI-compatible.
- Studio tiers: built-in MCP server client (loopback, 4s probe) + RoForge
  Bridge plugin (loopback HTTP + token auth) with the original `forge_*`
  toolset, PNG viewport encoder, and from-scratch inflate/deflate work.
- Rojo project tools (`project_tree/read/write/edit/search/run`) + official
  `luau-analyze` integration + web search/fetch + Roblox lookups.
- In-Studio chat plugin (`client/`) and hosted backend (`server/`) as
  secondary surfaces.
- Offline test suites (mock providers incl. vision contract, mock MCP,
  pixel-validated PNG, byte-exact DEFLATE validation) + e2e demo + GitHub
  Actions CI.
