# ShipDock Phase 5 — Test Report

Deep Security Audit, Adversarial Testing & Reliability Hardening. Maintained per milestone;
every entry distinguishes **automated mock tests**, **local integration probes/tests**,
**live external integration tests**, and **manual verification**. Nothing is counted as
passing unless it was actually run in that milestone. Baseline (verified at Phase 5 start,
not taken on trust): CLI **291 pass / 1 skipped / 0 fail (292)**, server **21 pass / 0 fail**,
version 0.19.0 → 0.20.0 (A) → 0.21.0 (B) → 0.22.0 at C close (CLI 325/1/326, server 21/0).

Conventions: finding IDs `A-01…` (Phase 5 Milestone A register; later milestones append
B-/C-… or extend). Severities in A are **candidates** — Milestone C assigns final security
severities with evidence; B/D/E confirm functional severities by reproduction. Fixes
consolidate in Milestone G unless a targeted fix lands earlier with regression coverage.

---

## Milestone A — Architecture and Attack-Surface Audit (complete, 0.20.0)

### A.1 Inventory and trust boundaries

~24,209 lines audited: `cli/` (~17.2k JS incl. `bin/roforge.js` 1310 lines), `server/`
(zero-dep HTTP backend: auth, ratelimit, tools registry), `studio-bridge/` (Luau plugin:
LocalTools/ExtraTools/Viewport/Deflate/Pro seam), `client/` (in-Studio chat plugin, Luau),
`hq/` (Pro purchase place starter), `scripts/`, `cli/templates/` (vendored ProfileStore,
pinned — out of scope for edits, in scope as integration surface).

**Inputs (untrusted or semi-trusted):** CLI argv/env; `config.json` + vault files (local
user, but tamper/corruption paths tested); provider HTTP/SSE responses (remote servers);
model-generated tool calls; project files (`.rbxl/.rbxlx/.rbxm/.rbxmx`, `.lua` sources,
Rojo projects, `.shipdock.json` sidecars, `plugins/*.json` specs — all cloneable-repo
content); bridge job results (Studio plugin responses); MCP server responses (Studio
built-in MCP); web pages/search results; server HTTP requests (remote clients);
DataStore/ProfileStore data (player-influenced tables).

**Sinks (privileged):** local filesystem writes (project files, config, vault, journals,
build outputs); shell/process execution (`/bin/sh -c` in `project_run`/`luau_analyze`,
allowlisted plugin commands, `zstd`/`rojo`/`luau-analyze` binaries); network egress
(providers, Roblox Open Cloud, web fetch/search, ShipDock Cloud); Studio execution
(`forge_run` loadstring via bridge jobs); credential use (provider headers, `x-api-key`).

**Key boundaries verified in A:** bridge Bearer token (loopback) · tool approval
(Phase 4D risk gating) · `safeJoin` project confinement (6 divergent copies — see A-01/A-16) ·
vault encryption (E) · DNS/SSRF guard (web tools) · server bearer tokens + scrypt passwords ·
declaration-only plugin command execution (allowlist).

### A.2 Findings register

| ID | Candidate severity | Finding | Evidence | Files | Disposition |
|---|---|---|---|---|---|
| A-01 | **High** | **Symlink path escape in all `safeJoin`-guarded tools.** Lexical resolve+relative check never calls `realpath`; a symlink inside the project pointing outside lets `project_read` return outside content and `project_write` create files outside the root (probe-verified, both directions). Realistic chain: cloned repo plants `data -> ~/.shipdock`, agent reads `data/credentials.json` into the model prompt, or writes via a symlinked dir while the approval prompt shows only the in-project path. | Probe P1/P1b (`scripts/phase5a-probes.mjs`): outside secret returned; outside file created. Code: six lexical copies, no `realpath` (grep). Contrast plugins `read-file` action which uses `fs.realpathSync` correctly. | `cli/src/tools/project.js:17`, `tools/place.js:24`, `tools/intel.js:28`, `tools/profilestore.js:31`, `sync.js:57`, `transactions.js:68` | B: reproduce across every guarded tool (read/write/edit/extract/build/sync/txn paths). C: final severity. G: consolidate one realpath-aware helper + regression tests. |
| A-02 | Medium | **Shell injection via crafted filename in `luau_analyze`.** Path is interpolated into a `/bin/sh -c` string as `"${abs}"`; double quotes do not stop `$(...)` substitution — a file named `x$(touch${IFS}pwned).lua` executes when analyzed. | Code read (`runShell` + template interpolation). B to reproduce with fixture filename. | `cli/src/tools/project.js` (`luau_analyze` execute, `runShell`) | B reproduce; G fix (execFile argv, no shell). |
| A-03 | Medium | **Non-atomic direct writes** to durable stores: `config.json` (holds keys), `tasks.json`, server `users.json`, project sources via `project_write/edit`, in-place build outputs. Crash/power-loss mid-write corrupts; `loadTasks` on corrupt JSON silently returns `[]` (probe P4) so the next save permanently overwrites history without warning. Atomic tmp+rename already used by credentials/memory/sync/transactions — inconsistent hardening. | Code reads + P4 probe. | `cli/src/config.js:200`, `cli/src/tasks.js:30`, `server/src/auth.js:23`, `cli/src/tools/project.js:92,119`, `cli/src/place/build.js:175,197,227`; exemplars `credentials.js:233`, `memory.js:115`, `sync.js:78`, `transactions.js:90,98` | D: torn-write/recovery tests per store. G: shared atomic-write helper. |
| A-04 | Medium | **`url_fetch` buffers whole bodies before size enforcement** (CLI + server mirror): `arrayBuffer()` materializes unbounded downloads in RAM, check after. Plugin HTTP action streams with a room cap (correct contrast). Memory-exhaustion via hostile URL reachable by model tool call. | Code reads (`cli/src/tools/web.js` fetchUrl, `server/src/tools/urlfetch.js:77`); plugins streaming reader `cli/src/plugins.js:~400`. | `cli/src/tools/web.js`, `server/src/tools/urlfetch.js` | B: oversized-response probe. C/E. G: stream-with-cap. |
| A-05 | Medium | **Recursion-depth crashes on deeply nested places.** 20,000-deep nested `.rbxlx` throws `RangeError: Maximum call stack size exceeded` in ~113–169ms (probe P6; XML tokenizer itself is iterative — recursion is in tree→model conversion and model walks `walk`/`linkParents`/intel traversals). Binary parser Cursor reads and header-claimed lengths are the adjacent fuzz surface for B. | Probe P6; code reads (`place/xml.js` stack parser, `place/model.js` walks, `place/binary.js` chunk loop). | `cli/src/place/xml.js`, `model.js`, `index.js`, `intel.js`, `binary.js` | B: depth fuzz + binary header fuzz; G: depth caps/iterative walks. |
| A-06 | Medium | **Server login has no rate limiting** (checkRate applies only after auth) — unbounded password guessing (scrypt cost slows but does not bound parallel attempts). Compounded by documented-MVP open self-registration (first login creates the account) and default `HOST=0.0.0.0`. Ephemeral-secret warning and SECURITY.md roadmap (OAuth/admin-gating) acknowledged in-repo. | Code reads (`server/src/index.js` handler order, `server/src/config.js`, `auth.js`). | `server/src/index.js`, `auth.js`, `config.js`, `ratelimit.js` | C: severity + abuse probes. G: login rate limit / bind guidance. |
| A-07 | Medium | **Plugin `command` tools are approval-gated only when the manifest declares `destructive`** (`requiresApproval: destructive`); commands are allowlisted, but model-supplied args are raw-substituted into argv (flag injection against the allowlisted binary), and specs auto-load from project-local `plugins/` in cloned repos. | Code reads (`cli/src/plugins.js:342,428,225-228`; `pluginDirs` includes `cwd/plugins`). | `cli/src/plugins.js`, `cli/src/tools/index.js` | C: end-to-end gating probe with a fixture plugin. G: default-deny gating for command actions. |
| A-08 | Low | Bridge job-body truncation is silent: over 16MB (result) / 1MB (enqueue) bytes are dropped chunk-wise, then parsed as truncated JSON → misleading `bad json`/missing-tool errors instead of an explicit size refusal. No slow-request timeouts configured on bridge HTTP server. | Code read (`bridge/server.js` data handlers). | `cli/src/bridge/server.js` | B/C probes; G explicit 413s. |
| A-09 | Low | Corrupt-journal silent-empty class: `loadTasks` → `[]` on parse failure (P4); sync/txn journal loaders not yet probed (D); memory journal silent-null is by design (best-effort). Silent emptiness + next-save-overwrite = unnoticeable history loss. | P4 + code reads. | `cli/src/tasks.js`, `sync.js`, `transactions.js`, `memory.js` | D recovery matrix. |
| A-10 | Low | SSRF guard residuals: CGNAT `100.64.0.0/10` not in `ipIsPrivate`; DNS lookup→fetch TOCTOU (rebinding can swap answers between check and connect); server `urlfetch` parity unverified in A. Core guard verified (P3: 127.0.0.1, 0.0.0.0, ::1 blocked; redirects revalidated; timeouts; binary content-type refused). | Code reads + P3. | `cli/src/tools/web.js`, `server/src/tools/urlfetch.js` | C: rebinding/CGNAT probes. |
| A-11 | Low | Server rate-limiter `windows` Map never evicts keys (unbounded growth with unbounded usernames via open registration); `shift()` is O(n) per check. | Code read (`server/src/ratelimit.js`). | `server/src/ratelimit.js` | C/E. |
| A-12 | Low (cand.) | Terminal escape injection: no ANSI/control stripping found in TUI render paths (grep for strip/sanitize in `tui/*.js` empty) — project filenames/tool outputs/web text may inject escapes into the user's terminal. | Grep evidence; no probe yet. | `cli/src/tui/tui.js`, `frame.js`, `markdown.js` | C probe with crafted strings. |
| A-13 | Info | `/health` on bridge (and server) is unauthenticated (port/connected/tools-count only); server sends `Access-Control-Allow-Origin: *` (bearer-token model limits impact); bridge 500s echo `e.message` to authenticated loopback clients. | Code reads + P2. | `cli/src/bridge/server.js`, `server/src/index.js` | C disposition. |
| A-14 | Info (design) | `project_run` executes model-supplied `/bin/sh -c` with `cwd`=project root — shell can leave the root freely; the control is Phase 4D approval UX (user reads the command). Same class: `luau_analyze` shell string (but that one is A-02, unintended). | Code read. | `cli/src/tools/project.js:207` | C: approval-integrity review. |
| A-15 | Info (design) | Bridge `forge_run` = `loadstring` of job code in Studio: bearer token ≡ arbitrary Luau execution in the Studio session (by design). Token custody: config dir 0700/`config.json` 0600; token printed by `shipdock studio` to the local terminal; any local process holding the token wins. | Code reads (`LocalTools.lua:370`, bridge server). | `studio-bridge/.../LocalTools.lua`, `cli/src/bridge/server.js`, `cli/src/config.js` | C: custody review (docs already state loopback-only design). |
| A-16 | Medium (arch.) | `safeJoin`/`isWithin` duplicated in 6 modules with divergent hardening (plugins' realpath variant is the strong one, and it's separate). Duplication is the root cause of A-01; per-tool fixes would re-diverge. | Grep: 6 definitions + plugins inline variant. | listed in A-01 + `cli/src/plugins.js` | G: single shared helper, all call sites migrated + tests. |
| A-17 | Info | **Unverified integrations** (no live evidence exists anywhere in the repo): Studio bridge live round-trip, built-in MCP live, ProfileStore vs real DataStores, Open Cloud live publish, local/compatible providers live, Pro entitlement live, HQ purchase flow, in-Studio client plugin provider calls. Carried from 4A; now Phase 5F prerequisites. | Phase 4 records + code-only coverage in suites (all mocked). | — | F (needs user Studio + scoped throwaway credentials). |

### A.3 Verified-sound areas (positive evidence, do-not-regress list for C/G)

- **Bridge auth** (probe P2): no token → 401, wrong token → 401, correct → 200; `timingSafeEqual` compare; loopback default bind; 16MB/1MB body caps exist; job timers bound map growth (submit deletes on timeout, completed retire after TTL).
- **SSRF core** (probe P3): `127.0.0.1`, `0.0.0.0`, `[::1]` all blocked; all-addresses DNS check (any private answer blocks); manual redirect handling revalidates each hop (≤5); 15s timeouts; binary content types refused.
- **Credential vault** (Phase 4E, re-read): scrypt params stored in file, fresh salt/IV per write, GCM tag verified (wrong-pass/tamper indistinguishable errors, no secret material in messages), atomic 0600 writes, never-throws config loader, names-only listings.
- **Publishing** (Phase 4F, re-read): key sent only as `x-api-key` header, redacted from server-echoed text, success only on numeric `versionNumber`, typed errors.
- **Config merge**: `__proto__`/`constructor`/`prototype` pollution guard in `deepMerge` with security.test coverage.
- **Server passwords/tokens**: scrypt 64-byte hashes, `timingSafeEqual` verify with length guard first, HMAC tokens with expiry, `authenticate` re-checks user existence (deleted users' tokens die), login logs username only.
- **Token generation**: zero `Math.random` in `cli/src`+`bin`+`server/src` (grep); `util.randomToken` uses `crypto.randomBytes`.
- **SSE parser**: single shared implementation, 4MB unbounded-buffer guard.
- **Skills**: loaded only from bundled `cli/src/skills/` — no project-local override path found (C to confirm no caller passes a project `baseDir`).
- **Plugin read-file**: `realpathSync` + root-prefix + size cap — the correct pattern (adopt for A-16).
- **Binary inventory**: chunk walk bounds-checked (`off+16<=len`); zstd spawn capped (`maxBuffer` 256MB, timeouts on probes).

### A.4 Testing matrix (Milestones B–G assignments)

Legend: ● primary coverage · ○ secondary · — not planned. Priorities: P1 = A-findings-driven, do first in that milestone.

| Subsystem | B Functional/Adversarial | C Security | D Integrity/Concurrency | E Perf/Stress | F Integration |
|---|---|---|---|---|---|
| CLI argv/flags/help, bin dispatch | ● P1 (missing/invalid/extra args, exits) | ○ exit-code/info leaks | — | ○ startup (done, A) | ○ smoke |
| Config + env resolution | ● corrupt/odd configs | ● precedence, pollution, key leakage paths | ● torn writes (A-03) | — | ○ legacy migration |
| Credential vault | ○ mode matrix | ● P1 (modes, locking, redaction, perms, argv) | ● crash-during-write | — | ○ providers publishing consume |
| Providers + routing | ● malformed responses, fallback matrix | ● P1 (injection via responses/content, huge bodies) | ○ abort mid-stream | ○ long sessions, repeated failures | ● mock E2E; live opt-in |
| Agent loop + toolrun | ● P1 (bad args, repeat failures, cancel, overflow) | ● approval integrity, destructive gating | ○ interrupt mid-turn | ● long sessions | ● mock E2E workflow |
| Context engine + memory | ● overflow, corrupt journal | ○ prompt-content boundaries | ● corrupt memory/tasks interplay (A-09) | ● large histories | ○ resume flows |
| Project tools (fs) | ● P1 (A-01 all tools, A-02) | ● P1 (traversal/symlink/shell) | ● partial writes (A-03) | ○ huge files | ○ |
| Place tools (inspect/build/diff/merge) | ● malformed files, arg fuzz | ○ path confinement (A-01) | ● in-place build corruption | ● large places | ○ workflow |
| Web tools (search/fetch) | ● odd URLs/responses | ● P1 (A-04, A-10) | — | ○ streaming caps | ○ live opt-in |
| Studio/MCP tools | ○ result-shape fuzz (mock MCP) | ○ untrusted result handling | — | — | ● needs Studio (blocked) |
| Bridge server + plugin (Luau) | ○ protocol edge cases (mock) | ● P1 (auth, caps A-08, rebinding) | ● job lifecycle races | ○ polling load | ● needs Studio (blocked) |
| XML parser/serializer | ● P1 (fuzz, entities, depth A-05) | ○ entity/XXE probes | ● round-trip data loss | ● deep/large docs | ○ Rojo differential |
| Binary parser | ● P1 (truncated/corrupt chunks, header lengths) | ○ decompression bombs | ● corrupt-input crash-safety | ● large files | ○ Rojo differential |
| Binary writer | ● round-trip property matrix | — | ● partial-write safety | ● many-instance builds | ○ differential |
| Build engine (rojo/tree) | ● bad projects, missing rojo | ○ command construction | ● output corruption (A-03) | ● build times | ○ |
| Intel (context/impact) | ● weird graphs, deep chains | ○ content-as-instructions | — | ● huge graphs | ○ |
| Merge | ● conflicts, cycles | ○ path confinement | ● journal recovery | ● large merges |○ |
| Sync (Studio↔file) | ○ plan edge cases (mock bridge) | ○ | ● P1 (both-changed, interrupt, duplicate) | ○ rapid changes | ● needs Studio (blocked) |
| Transactions + tasks | ● arg/state fuzz | ○ journal tamper | ● P1 (interrupt/rollback/duplicate ops) | — | ○ agent workflow |
| ProfileStore glue + scaffold | ○ template validation | ● client-trust rules (prices/currency) | ● P1 (Mock sessions/reconcile/failed saves) | — | ● Mock in D; live needs Studio+DS |
| Publishing (Open Cloud) | ● validation matrix | ● P1 (authz, redaction, Saved vs Published) | ○ timeout/unknown-outcome | — | ● mock; live needs throwaway place |
| Plugins system | ○ spec fuzz | ● P1 (A-07 gating, arg injection, auto-load) | — | ○ output caps | ○ |
| Server backend | ○ API edge cases | ● P1 (A-06 login/ratelimit, A-11, CORS) | ● users.json torn writes (A-03) | ○ rate-limit growth | ○ client flows (mock) |
| TUI rendering | ○ rendering fuzz | ● A-12 escape injection probe | — | ○ large transcripts | ○ |
| Installer/packaging | ○ install paths | ○ plugin install targets | — | — | ○ `npm pack` verified in G |
| Client plugin (Luau) | — (needs Studio) | ○ key custody (GetSetting) | — | — | ● blocked |
| HQ purchase place (Luau) | — (needs Studio) | ● price/receipt authority review | — | — | ● blocked |

### A.5 Tests performed in Milestone A (actuals)

| # | Test | Category | Result |
|---|---|---|---|
| 1 | Baseline suites at session start (`npm test` cli+server) | Automated (existing mock suites) | CLI 291/1/292, server 21/0 — exact 4G close ✓ |
| 2 | P1/P1b symlink escape (project_read/write via planted symlinks, disposable dirs) | Local integration probe | **ESCAPED both directions** (A-01) |
| 3 | P2 bridge auth (health/ping × no/wrong/correct token, ephemeral port) | Local integration probe | 200/401/401/200 as designed ✓ |
| 4 | P3 SSRF guard (127.0.0.1, 0.0.0.0, [::1] vs local server) | Local integration probe | All blocked ✓ |
| 5 | P4 corrupt `tasks.json` → `loadTasks` | Local integration probe | Silently `[]` (A-03/A-09) |
| 6 | P6 20,000-deep nested `.rbxlx` parse | Local integration probe | `RangeError` stack overflow (A-05) |
| 7 | Static hunts: exec/spawn sites, write sites, JSON.parse sites (28), listen sites, `Math.random` (0), safeJoin copies (6), TODO/FIXME (0) | Static analysis | Findings A-02…A-17 as registered |
| 8 | Close reads: bridge server, project tools, server auth/ratelimit/config/index, plugins exec, web tools, XML/binary parsers, util, skills | Manual verification | Evidence cited per finding |
| 9 | A-end suites after 0.20.0 bump (`scripts/phase5a-probes.mjs` re-run reproduces P1–P6 identically) | Automated + probe | CLI 291/1/292, server 21/0 ✓ |

No live external tests were performed (no credentials/Studio in env — categories remain
separate per §13; F owns the live legs). No source fixes in A by design; every finding
carries its fix milestone (mostly G, targeted earlier fixes permitted with regression tests).

---

## Milestone B — Deep Functional and Adversarial Testing (complete, 0.21.0)

Method: execute the Milestone A matrix's B column — reproduce every
A finding that B owns with live probes, then fuzz the parsers,
serializers, CLI surface, agent loop, and on-disk stores. Evidence
probe preserved at `scripts/phase5b-probes.mjs` (fake secrets,
disposable tmp fixtures). 20 permanent regression tests added in
`cli/test/adversarial.test.js` pinning safe contracts (graceful
errors, validation, truncation, abort, clean CLI exits); vulnerable
behaviours are probe-documented here for C/G instead of being pinned
as passing tests. No `src/` behaviour changes in B (fixes consolidate
in G). No live-external tests (mock + local integration only).

### B.1 Tests performed (actuals)

| # | Battery | Category | Result |
|---|---|---|---|
| 1 | Baseline at session start | existing mock suites | 0.20.0 / 71 paths / CLI 291-1-292 / server 21-0 — exact A close ✓ |
| 2 | B1 symlink sweep: 16 tool paths (project_read/write/edit/tree/search incl. symlink file+dir, place_inspect/read/write_script/merge, intel_functions, profile_store_scaffold/audit, sync planSync, txn write/place_script) + 3 negative controls | local integration probe | **16/16 ESCAPED**; `../` and absolute paths blocked; in-project reads work → A-01 confirmed-expanded (B-01). Note: wholesale script replacement via txn is refused by the new-warning plan gate (legitimate); source-preserving edit escaped and committed. |
| 3 | B2 `luau_analyze` injection: `$(touch${IFS}…)` filename and quote-breakout filename vs stub analyzer | local integration probe | **Both INJECTED** (marker files created); ordinary file analyzes fine → A-02 confirmed (B-02) |
| 4 | B3 depth: XML nest 10…20000; walkAll/serializePlaceXml/serializePlaceBinary on 20000-deep model chains | local integration probe | Parses to depth 2000; **RangeError at ≥3453** (binary-searched threshold 3452 ok / 3453 throws); all recursive walks/serializers overflow at 20000 → A-05 confirmed (B-04) |
| 5 | B3 binary truncation sweep (every 251B + header lies + chunk-length lies) | local integration probe | All truncations throw clean Errors except len−1 (parses — parser stops at END chunk, trailing byte ignored); class/instance count lies (INT_MAX/−1/0) parse (counts ignored); inflated chunk plainLen → raw RangeError (B-10) |
| 6 | B3 XML seeded mutation fuzz (300 cases, mulberry32 seed 20261221) + structural truncations | local integration probe | 299/300 parse (most mutations land in text content); **every structural truncation prefix parses as a partial place; unclosed `</roblox>` parses** (B-06) |
| 7 | B4 `url_fetch` buffering vs counting stub fetch (8 MiB body, 512 KiB cap), CLI + server implementations | local integration probe | **Both generated the full 8 MiB before throwing "too large"** → A-04 confirmed measured (B-03) |
| 8 | B5 fixtures: 9 files × (XML + binary) script preservation + 2nd-generation byte idempotence | local integration probe + new suite test | **9/9 preserved + idempotent both formats** ✓ |
| 9 | B5 nasty strings: 10 hostile script sources × XML + binary round-trips | local integration probe + new suite tests | Exact everywhere **except**: XML decodes entity-like literals inside CDATA (`&amp;`→`&`, `&#65;`→`A`) — silent corruption (B-05); lone surrogates lossy via UTF-8 in both formats (expected JS limitation) |
| 10 | B5 edge numerics: NaN/±Infinity/−0/int64 bounds, Vector3 NaN | local integration probe | XML: NaN/±Inf preserved, −0→0, int64 bounds exact; binary: Infinity exact, **NaN explicitly refused** (BinaryWriteUnsupportedError) ✓; direct-XML (non-production path) returns string-typed scalars (B-12) |
| 11 | B5 seeded random battery: 120 models (mulberry32 20261221, class-uniform props) × binary + XML-via-xmlShapedCopy | local integration probe + new suite test (60 models) | **0 failures / 240 checks** ✓ (initial mismatches were probe artifacts: mixed per-class prop sets materialize sibling columns in the class-grouped binary format; fixed by class-uniform generation) |
| 12 | B6 CLI argument fuzzing: 20 invocations (unknown commands/flags, missing args, bogus providers/templates, missing files), isolated HOME | local integration probe + new suite tests | All exit cleanly, **zero stack traces**; usage errors exit 1; leniency inconsistencies at Info level (B-13) ✓ |
| 13 | B7 agent adversarial (fake provider): wrong-typed args, unknown tool, contract violations, repeated failures, aborts, 1M-char result, secret-shaped provider error, unverified final text | mock (in-process fake provider) + new suite tests | Validation blocks wrong types (0 executions); unknown tool → clean ERROR; limit/abort/truncation correct; **malformed provider results throw uncaught TypeErrors** (B-07); final text unverified + onError passthrough (B-11) |
| 14 | B7.11 validateToolArgs sweep over the real registry | mock (unit) + new suite test | 49 tools, 93 declared typed props, **0 wrong types pass validation** ✓ |
| 15 | B8 corrupt stores: 7 tasks.json shapes, sync state variants, corrupt txn journals | local integration probe + new suite test | Loaders never throw; corrupt shapes silently → empty then overwritten by next create (A-09); **junk entries crash createTask** (B-08); **corrupt journals invisible to listTransactions** (B-14); loadSyncState passes non-objects through (B-16) |
| 16 | B8 permissions + abort: chmod 000/444, write via file-as-dir, project_run abort (direct + through toolrun) | local integration probe + new suite tests | EACCES surfaces cleanly, read-only place left byte-identical ✓; **aborted shell children run to completion** (B-09); direct-execute wrong types throw raw TypeErrors, mitigated by toolrun in agent path (B-15) |
| 17 | End-of-B suites | automated mock suites | CLI **311 pass / 1 skipped / 312** (292 + 20 new), server **21/0** ✓ |

### B.2 Findings register (B-01…; severities still candidates for C)

| ID | Candidate severity | Finding | Evidence | Files | Disposition |
|---|---|---|---|---|---|
| B-01 | High (=A-01) | Symlink escape confirmed through **16 distinct tool paths** (read/write/edit/tree/search, place inspect/read/write/merge, intel, ProfileStore scaffold/audit, sync snapshot, transactions) — every `safeJoin` consumer family. Lexical controls (`../`, absolute) hold. | Probe B1.01–B1.16 escaped; B1.17–B1.19 controls correct. | six `safeJoin` modules (A-01 list) | C final severity; G single realpath helper + regression tests per tool family. |
| B-02 | Medium (=A-02) | `luau_analyze` filename injection confirmed with **two independent vectors** (`$(...)` substitution and `"` quote-breakout) executing arbitrary shell as the user. | Probe B2.1/B2.2 markers created. | `cli/src/tools/project.js` | G: execFile argv, no shell. |
| B-03 | Medium (=A-04) | `url_fetch` buffering **measured**: full 8 MiB generated before the 512 KiB check fires, in both CLI and server implementations. | Probe B4.1/B4.2 byte counters. | `cli/src/tools/web.js`, `server/src/tools/urlfetch.js` | G: stream-with-cap in both. |
| B-04 | Medium (=A-05) | Recursion ceilings measured: XML parse fails at depth **3453** (3452 ok); `walkAll`, `serializePlaceXml`, `serializePlaceBinary`, `linkParents`, `renumberReferents` all overflow on deep chains. A hostile/cloned place file crashes any tool that parses or saves it (caught as tool ERROR in agent path; uncaught in library/CLI paths like `inspect`? CLI probes showed clean errors for missing files — deep-file CLI behaviour is part of G regression scope). | Probe B3 depth + F7 threshold search. | `place/xml.js`, `place/model.js`, `place/binary-write.js`, `intel.js` | G: depth caps with typed errors + iterative walks where hot. |
| B-05 | **Medium (new)** | **Silent script corruption on XML round-trip:** entity-like text inside CDATA script sources is decoded on parse (`&amp;`→`&`, `&lt;tag&gt;`→`<tag>`, `&#65;`→`A`). A Luau string literal containing e.g. `"&amp;"` changes meaning when a place is edited and saved as `.rbxlx`; binary path is exact. Root cause: `textOf()` applies `decodeEntities()` to the concatenated text including `{cdata}` segments, so CDATA content is entity-decoded despite being written literally. | Probe B5 entity-literals + minimal F4 (exact want/got). | `cli/src/place/xml.js` (`textOf`, CDATA tokenizer branch) | G: CDATA segments must bypass entity decoding; regression test with entity-literal sources. Real-world trigger is narrow (entity-shaped sequences in sources) but corruption is silent. |
| B-06 | Low (new) | **XML parser accepts truncated/unclosed documents as partial places:** every truncation prefix of the fixture parsed; missing `</roblox>` parses with all roots. Re-saving a truncated file would silently persist the partial model. (Most of the 299/300 mutation-fuzz parses are text-content mutations, which is legitimate leniency; structural truncation is the finding.) | Probe B3 fuzz + F6 structural sweep. | `cli/src/place/xml.js` (stack tokenizer tolerates EOF with open elements; close-tag handler pops to matching ancestor) | G: decide strictness — error on EOF-with-open-stack (or at minimum warn in model.warnings, which validate/lint already surface). |
| B-07 | Low (new) | **Agent loop crashes on malformed provider results:** `toolCalls` as a string → uncaught `TypeError: calls.map is not a function`; `null` result → uncaught TypeError reading `usage`. `runAgent` throws instead of returning `{ok:false, error:true}` the session layer handles. Relevant for custom/compatible endpoints and any provider-adapter bug. | Probe B7.3/B7.4 (real providers are first-party adapters; contract shape is assumed, never validated). | `cli/src/agent.js` (result consumption after the chatStream try/catch) | G: shape-validate provider results inside the try → clean error return. |
| B-08 | Low (new; extends A-09) | **Corrupt `tasks.json` handling splits three ways:** unparseable/wrong-shape → silently `[]`, next `createTask` overwrites history without warning (A-09); **junk entries (`[null,42,{...}]`) load verbatim and crash `createTask`** (`newId` reads `.id` of null). Same silent-empty class to be probed for sync/txn journals in D (B-14/B-16 are early sightings). | Probe B8.tasks (7 shapes). | `cli/src/tasks.js` (`loadTasks`, `newId`) | D: full corrupt-journal matrix; G: validate-on-load + quarantine/repair instead of silent overwrite or crash. |
| B-09 | Low (new) | **Aborted/timed-out shell tools keep running:** through toolrun, abort returns in ~5ms with status `timeout`, but the `project_run` child is never killed — its side effects (marker file) land seconds later. Direct `execute` ignores the signal entirely (2007ms). The agent believes the tool stopped; the shell disagrees. | Probe B8.toolrun-abort + B8.project_run; agent-level abort race itself works (B7.7, 203ms). | `cli/src/tools/project.js` (`runShell` has no signal wiring/kill), `cli/src/toolrun.js` (timeout race abandons without cancelling the tool ctx) | G: wire AbortSignal → child.kill in runShell (and plugin command execution); verify no orphan side effects. |
| B-10 | Low/Info (new) | **Binary parser tolerances:** trailing-byte truncation parses (END-chunk scan stops before EOF); header class/instance counts are ignored entirely (INT_MAX/−1/0 all parse — chunk inventory drives parsing); inflated chunk lengths produce raw `RangeError` from Buffer reads rather than a typed parse error. No hangs or crashes observed across the sweep. | Probe B3.binary + F5 tail analysis. | `cli/src/place/binary.js` | G: typed errors for out-of-bounds reads; decide whether count/trailing tolerances are acceptable (document). |
| B-11 | Low/Info (new) | **Agent never verifies final text, and error strings pass through unsanitized at the runAgent layer:** after a tool ERROR the model's "All done — everything succeeded!" returns `ok:true` (task_verify discipline exists at the tool layer, but nothing connects it to final-text claims); a provider-thrown error containing a fake secret reaches `onError` verbatim. Whether real provider adapters/session layer redact before display is a C question — at this layer there is no scrubbing. | Probe B7.9/B7.10. | `cli/src/agent.js`, `cli/src/session.js`, `cli/src/providers/errors.js` | C: trace redaction through real adapters + session; G as needed. |
| B-12 | Info/Low (new) | **Numeric/string fidelity edges:** XML loses −0 sign (`String(-0)="0"`); binary writer refuses NaN explicitly (good) with a confusing "(null)" message; lone UTF-16 surrogates lossy in both formats (JS-string limitation); serializing a binary-tagged model directly to XML (bypassing `xmlShapedCopy`) yields string-typed scalars — production path unaffected, API footgun only. int64 bounds and Infinity are exact in both formats. | Probe B5 nasty/edge-numerics + F3/F5. | `place/xml.js`, `place/binary-write.js`, `place/build.js` | G polish: clearer NaN error, document −0/surrogate limits. |
| B-13 | Info (new) | **CLI leniency inconsistencies:** `tools --bogus-flag` and `doctor --bogus-flag` exit 0 silently ignoring unknown flags; bare `credentials` exits 0; `--version extra-arg` exits 0 — while unknown commands and missing args exit 1 with usage. No stack traces in any of 20 fuzzed invocations (positive). | Probe B6 (20 cases). | `cli/bin/roforge.js` | G/UX: consistent unknown-flag rejection. |
| B-14 | Low (new) | **Corrupt transaction journals are invisible:** a corrupt journal and a partial `{"status":"applying"}` journal both vanish from `listTransactions` (returns []), so `recoverTransactions` may never see a stuck `applying` journal to roll forward. `loadTransaction` itself returns null cleanly. | Probe B8.transactions. | `cli/src/transactions.js` (`listTransactions` filtering) | D: recovery matrix incl. recoverTransactions on corrupt entries; G: surface corrupt journals explicitly. |
| B-15 | Info (new) | Direct tool `execute` with wrong-typed args throws raw TypeErrors from `path.resolve` etc. — currently mitigated because the agent path validates first (93/93 declared types enforced, B7.11), but the tools themselves are not defensive if called from future surfaces. | Probe B7.11 + B8.direct-execute. | `cli/src/tools/*.js` | G: shared safeJoin (B-01 fix) should also type-check its path argument. |
| B-16 | Low (new) | `loadSyncState` returns non-object JSON (`42`, `[]`) as if it were state. `planSync` survives via optional chaining; other consumers (status rendering) unprobed — D territory. | Probe B8.sync. | `cli/src/sync.js` | D/G: shape-validate on load. |

### B.3 Verified-sound in B (positive evidence)

- Lexical path confinement (`../`, absolute) holds in every tool family probed.
- Tool-arg validation: 0 leaks across 93 declared typed properties of the real registry; wrong-typed calls never execute; unknown tools produce the exact legacy ERROR string.
- Agent loop: iteration limit stops repeated failures; abort between turns is immediate and in-flight aborts race correctly at the agent layer; 1M-char tool results truncate to ~6K chars in history; prompt compaction (existing tests) intact.
- CLI: 20 fuzzed invocations, zero stack traces, usage errors exit 1 with explanations.
- Serializers: 9/9 fixtures preserve all script sources and are second-generation byte-idempotent in both formats; 120-model seeded battery passes 240/240 checks; binary writer explicitly refuses NaN; int64/Infinity exact.
- Binary parser: truncation sweep throws catchable Errors (no hangs/crashes); chunk inventory is bounds-checked.
- Permissions: EACCES surfaces cleanly; failed writes to read-only places leave files byte-identical.
- XML tokenizer itself is iterative (depth failure is in tree→model conversion/walks) and unknown entities pass through literally (no XXE/billion-laughs surface: there is no DTD processing).

### B.4 A-register dispositions after B

A-01 **confirmed-expanded** (B-01) · A-02 **confirmed** (B-02) · A-04 **confirmed-measured** (B-03) · A-05 **confirmed-thresholded** (B-04) · A-09 **extended** (B-08/B-14/B-16) · A-03 → D (torn-write mechanics) · A-06/A-07/A-10/A-11/A-12/A-13/A-14/A-15 → C · A-08 → C (bridge truncation probes; A-03-class caps already covered by security tests) · A-16 stands (root cause of B-01) · A-17 → F.

---

## Milestone C — Security and Credential Audit (complete, 0.22.0)

Method: live security probes (preserved at `scripts/phase5c-probes.mjs`)
against a spawned loopback server instance, the real plugin loader +
toolrun gating path, both SSRF implementations with a stubbed fetch
matrix, the TUI render paths, every redaction layer, the vault file
formats, publish with an injectable fetch, and the bridge wire
protocol. 14 permanent tests added in `cli/test/phase5c.test.js`
(server spawned on an ephemeral port; safe contracts only — vulnerable
behaviours stay probe-documented for G). No `src/` changes. No
live-external tests; no real credentials anywhere (fake secrets only).

**Severity scale used for finals:** Critical = unauthenticated/low-
interaction remote compromise or credential theft at scale; High =
privilege-boundary escape reachable in normal workflows from untrusted
content, no (or misleading) approval gate; Medium = bounded impact
(memory/data-loss/auth-abuse) needing specific preconditions or
interaction; Low = limited local impact, narrow triggers, or sound-but-
fragile controls; Info = design observations / hygiene.

### C.1 Tests performed (actuals)

| # | Battery | Category | Result |
|---|---|---|---|
| 1 | Baseline at session start | existing suites | 0.21.0 / 73 paths / CLI 311-1-312 / server 21-0 — exact B close ✓ |
| 2 | C1 server instance: registration, token lifecycle, login flood (15 sequential + 12 concurrent wrong passwords), tampered/expired/deleted-user tokens, CORS/health | local integration (spawned server, tmp data dir) | Open registration issues tokens to anyone; **15/15 + 12/12 wrong-password attempts processed, zero 429s/lockout** (~50ms scrypt each, sync — event loop serializes); tampered/expired/deleted all 401 ✓; `Access-Control-Allow-Origin: *`; register-vs-wrong-pass timing equal (46–49ms both — no enumeration oracle) ✓ |
| 3 | C2 rate-limiter growth: 30k distinct keys; window sliding with injected clock | unit probe | Limit enforced + window slides ✓; **keys never evicted** (+6.8MB heap for 30k keys; key retained after window prunes) |
| 4 | C3 SSRF matrix (23 host spellings × CLI, 5 × server; stubbed fetch counts actual fetches) | local probe (stub fetch) | Core ranges blocked (loopback/private/link-local/metadata, integer/hex/octal IPv4 spellings via URL normalization, `@` confusion, localhost) ✓. **Bypasses fetched: `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]` (IPv4-mapped loopback, both impls), CGNAT 100.64/10, 198.18/15, 240/4, 255.255.255.255, 2001:db8::/32.** Redirect-to-loopback blocked pre-fetch ✓. DNS TOCTOU confirmed by construction (guard resolves, fetch re-resolves hostname) |
| 5 | C4 terminal escapes: MarkdownStream + TUI tool-result + approval prompt rendering with ESC[2J / OSC-8 / colour payloads; 100-char prompt truncation with decisive suffix | local probe (fake terminal) | **Raw ESC payloads pass through markdown and tool-result rendering**; approval prompt is ESC-safe (JSON.stringify escapes controls) but **truncates args at ~100 chars — the decisive command tail is invisible at approval time** |
| 6 | C5 redaction traces: classifyHttpError unit, Anthropic + OpenAI adapters vs stub-401 echoing a fake key, runAgent onError, `doctor` CLI with fake env keys | mock (stub fetch) + CLI spawn | **Provider error bodies echo the key verbatim at every layer** (unit + both adapters + agent onError). `doctor` prints zero fake values ✓ |
| 7 | C6 vault: umask-0 perms, wrong passphrase, ciphertext tamper (`cipher.data`), malformed shapes, symlink file (garbage + valid targets), symlinked dir, listings | local probe (tmp config dirs) | File 0600/dir 0700 hold under umask 0 ✓; tamper/wrong-pass → VaultAuthError, no secret in messages ✓; malformed → VaultCorruptError ✓; **symlink vault file: garbage target fail-closed, valid target untouched (atomic rename replaces the link)** ✓; symlinked config dir followed (user-chosen path) |
| 8 | C7 plugin gating e2e: cloned-repo `plugins/*.json` command tool through loadPlugins + executeToolCalls (decline/accept), model-chosen argv token, validateManifest flags | local integration probe | Auto-loads from project `plugins/` with no opt-in prompt; **declined ⇒ never executes** ✓; accepted ⇒ executes; model arg can occupy the subcommand argv slot ⇒ **approver sees raw args but risk classifies `write` not `destructive`** ⇒ session auto-approves under yolo/headless-fallback. Flags: command=true, POST=true, GET=false |
| 9 | C8 bridge: 17MiB valid-JSON result; server timeout posture | local integration probe | Resolves `ok:false, error:"bad json"` — **silent chunk-drop over 16MiB misreported as parse failure**; requestTimeout 300s/headersTimeout 60s/serverTimeout 0 (Node defaults, token+loopback gated) |
| 10 | C9 publish: traversal/non-numeric ids, lowercase versionType, 401 key-echo, fetch options capture (mock fetchImpl) | mock | Ids + exact-case versionType enforced **before any fetch** ✓; server key-echo redacted ✓; **fetch options carry no `redirect` setting (default follow)** for a POST bearing `x-api-key` |
| 11 | C10 skills static confirmation | static | `session.js` calls `skillIndexText()` with no args; no `baseDir` anywhere outside `skills.js` definitions ⇒ bundled-only loading confirmed |
| 12 | End-of-C suites | automated suites | CLI **325 pass / 1 skipped / 326** (+14), server **21/0** ✓ |

### C.2 FINAL severity register (consolidated A+B+C — supersedes candidates)

| ID | Final | Impact (one line) | Key evidence |
|---|---|---|---|
| A-01 (+B-01) | **High** | Symlink escape through every `safeJoin` family (16 paths): untrusted repo + agent ⇒ read/write outside project root, approval shows in-project path. | B1.01–B1.16 |
| A-02 (+B-02) | **High** | `luau_analyze` filename shell injection, **no approval gate** (read-classified), user-privilege shell from a crafted filename in a cloned repo. Upgraded from candidate Medium for the missing gate. | B2.1/B2.2 |
| A-03 | Medium | Non-atomic direct writes to config/tasks/users/sources/build outputs; crash/power-loss corruption (mechanics → D). | A code reads + P4 |
| A-04 (+B-03) | Medium | `url_fetch` buffers full bodies before caps (measured 8MiB through a 512KiB cap, CLI + server) — memory exhaustion. | B4.1/B4.2 |
| A-06 | Medium | Server login: no rate limit/lockout (measured 27 attempts, zero 429), open registration, default `0.0.0.0` bind, sync scrypt blocks the event loop per attempt (~50ms unauthenticated CPU). Documented MVP posture; unsafe if exposed. | C1.0–C1.4 |
| A-07 | Medium | Plugin specs auto-load from cloned repos; interactive gating is sound, but command tools classify `write` (not destructive) so yolo/headless auto-approve executes them, and model args can occupy argv slots of the allowlisted `roforge` binary. | C7.1–C7.4 |
| A-10 | Medium | SSRF residuals upgraded: **IPv4-mapped IPv6 loopback bypass in both implementations** (`[::ffff:7f00:1]` fetched), CGNAT/benchmark/reserved/broadcast/documentation ranges fetched, DNS-rebinding TOCTOU by construction. Core guard + redirect revalidation verified. | C3.1–C3.4 |
| A-16 | Medium | Six divergent `safeJoin` copies are the root cause of A-01; per-tool fixes would re-diverge. Architectural. | A grep + B1 |
| A-05 (+B-04) | Low | **Fixed (post-G, 0.27.0)** — typed 2000-level depth cap in parser + serializer; iterative `itemToNode`/`walk`/`linkParents`/`renumberReferents`; extract recursion bounded by the cap (depth-1990 probe: clean ENAMETOOLONG at FS limits, no RangeError); phase5g A-05 |
| A-08 | Low | Bridge silently truncates >16MiB results ⇒ misleading `"bad json"`; no explicit slow-request timeouts (Node defaults, loopback+token). | C8.1/C8.2 |
| A-09 (+B-08/B-14/B-16) | Low | Corrupt-journal family: silent-empty → overwrite, junk entries crash `createTask`, corrupt txn journals invisible to listing/recovery, sync state passthrough of non-objects. | B8 batteries |
| A-11 | Low | Server rate-limiter keys never evicted (+6.8MB/30k keys measured); growth reachable via open registration. | C2.1 |
| A-12 | Low | **Fixed (post-G, 0.27.0)** — `stripTerminalEscapes` (`util.js`) applied at every TUI sink (streamed text, tool args/results, info/warn, approval) and the one-shot `chat` UI; phase5g A-12 ×2 |
| A-14 (+C-02) | Low | **Fixed (post-G, 0.27.0)** — approval prompt displays the complete args (wrapped block for long targets), escapes stripped; phase5g A-14 |
| B-05 | Low | Silent XML corruption: entity-like literals in CDATA script text decoded on round-trip (`&amp;`→`&`); binary exact. Downgraded from candidate Medium (narrow trigger). | B5 + F4 |
| B-06 | Low | **Fixed (post-G, 0.27.0)** — EOF with open elements throws a typed truncation error in `parseXml`; phase5g B-06 |
| B-07 | Low | **Fixed (post-G, 0.27.0)** — `runAgent` shape-validates provider results (usage/text coercion, malformed tool calls filtered, null result → clean `{ok:false}`); phase5g B-07 ×2 |
| B-09 | Low | **Fixed (post-G, 0.27.0)** — `runShell`/`runFile` wire the caller's AbortSignal to a process-group kill (SIGTERM, SIGKILL after 400 ms grace); timeout uses the same path; phase5g B-09. Bridge-plugin-side execution remains under the 4A live gate |
| B-11 | Low | **Fixed (post-G, 0.27.0)** — `redactSecrets` in `classifyHttpError` (all six adapter call sites pass their key) + `secretsFromConfig` scrub on the agent `onError` path; phase5g B-11 ×2 |
| A-13 | Info | Unauthenticated `/health` (counts only), server CORS `*`, bridge 500 echoes `e.message` to authenticated loopback clients. | C1.9 + A reads |
| A-15 | Info | Bridge Bearer token ≡ arbitrary Studio Luau execution — by-design loopback trust; custody (0700 dir/0600 config) verified sound in prior phases. | A reads + C8 |
| A-17 | Info | Live integrations still unverified anywhere (Studio, MCP, real DataStores, Open Cloud live, local providers, Pro) — Phase 5F prerequisites, never claimable from mocks. | A–C category discipline |
| B-10 | Info | Binary parser tolerances: trailing-truncation + header-count lies parse; inflated chunk lengths throw raw RangeError. | B3/F5 |
| B-12 | Info | Numeric/string fidelity edges: XML −0 sign lost, lone surrogates lossy (JS limitation), binary NaN refusal message confusing; int64/Infinity exact. | B5/F3 |
| B-13 | Info | CLI leniency inconsistencies (unknown flags ignored by `tools`/`doctor`, bare `credentials` exits 0); zero stack traces across all fuzzing. | B6 |
| B-15 | Info | Direct tool execute throws raw TypeErrors on wrong-typed args; mitigated by toolrun validation (93/93) in the agent path. | B7.11/B8 |
| C-01 | Info | Publish POST sets no `redirect` option (fetch default: follow) while bearing `x-api-key`; fixed TLS host makes exploitation theoretical — set `redirect:"manual"` + treat 3xx as error in G. | C9.4 |

**Totals: 0 Critical · 2 High · 6 Medium · 11 Low · 8 Info (27 consolidated findings).**

### C.3 Verified-sound security controls (probe-backed, do-not-regress)

- **Server tokens:** HMAC verify (timing-safe), expiry enforced, tamper rejected, deleted users' tokens die on next request (`authenticate` re-checks), equal scrypt cost on register vs verify paths (no enumeration oracle), generic 401 body, password min length, username grammar, logs carry username only.
- **Vault:** 0600/0700 enforced under umask 0, scrypt+AES-256-GCM tamper detection with generic errors (zero secret material in messages), atomic rename (symlink target never overwritten; garbage-symlink vault fail-closed), malformed shapes → typed VaultCorruptError, listings value-free, `loadVaultForConfig` never-throws contract intact.
- **Publish:** numeric-id and exact-case versionType validation strictly pre-fetch, ≤10MiB preflight, key only in `x-api-key` header to the fixed Roblox host, server-echoed key redacted, success only on numeric `versionNumber`, Saved≠Published wording verified in 4F tests.
- **Plugin system (interactive path):** declaration-only actions, `roforge`-only command allowlist, no shell anywhere in execution (execFile argv), template injection rejected at validation, read-file realpath containment, streaming 1MiB response cap, redirect SSRF re-guard, approval flag derived from action kind (declined ⇒ never executes).
- **Bridge:** loopback bind, timing-safe Bearer auth (401/401/200), job lifecycle bounds, oversized results resolve rather than hang.
- **CLI/doctor:** configured-only reporting (zero fake-key leakage measured), clean usage errors with no stack traces under fuzzing.
- **Skills:** bundled-only (no caller-supplied baseDir exists outside definitions).
- **Approval prompt:** JSON escaping neutralises ESC/newline spoofing in displayed args (truncation is the residual issue, A-14).

### C.4 Disposition of candidate severities

Upgraded: A-02 Medium→High (no approval gate), A-10 Low→Medium (mapped-IPv6 bypass found). Downgraded: A-05 Medium→Low (catchable, parse-before-write), B-05 Medium→Low (narrow trigger). Confirmed as candidate: A-01 High, A-03/A-04/A-06/A-07 Medium, A-08/A-09/A-11 Low, A-12 Low (was Low/Info candidate), A-13/A-15/A-17 Info, A-14 Info→Low (truncation evidence), A-16 Medium (architectural). B-06/B-07/B-09/B-11 Low; B-10/B-12/B-13/B-15 Info. No finding was refuted; B-05's narrow trigger and A-06's documented-MVP status are recorded so G can weigh fix cost honestly.

---

## Milestone D — Data Integrity, Concurrency and Recovery (complete, 0.23.0)

Evidence probe preserved at `scripts/phase5d-probes.mjs` (exit 0; D1–D9
plus disposable follow-ups F1–F4). All D evidence is **local-integration**
(tmp fixtures, patched `fs`, real child-process SIGKILLs, loopback
server) except D8 ProfileStore, which is **Mock only** (Luau CLI +
in-memory fake DataStore) and is reported as such — no live DataStore
claim is made anywhere in D. No `src/` behaviour changes in D; fixes
consolidate in G. `.rbxlx` (XML) sources were used wherever the format
allowed easier source access, per user direction.

### D.1 Tests performed (actuals)

| Probe | What was tested | Headline result |
|---|---|---|
| D1 | Torn writes via one-shot patched `fs.writeFileSync` (tasks/config/users.json, project_write, place_write_script on .rbxlx + .rbxl) | Every direct-write store loses data silently (see §D.2 / A-03 update) |
| D2 | Corrupt-loader matrix: task entries, config shapes, sync states, memory journal | resolveConfig TypeErrors; sync shapes silently accepted; memory fails soft |
| D3 | Txn journal tamper: torn, missing `files[]`, missing backup, `../` target, `../` backup | Recovery loop-abort crash; backup traversal read; target traversal refused |
| D4 | Double-apply, concurrent same-target apply, external edit between plan/apply, double rollback | Both concurrent applies commit; external edit silently overwritten |
| D5 | Sync SIGKILL mid-push (400ms/script, killed at 700ms, 1/8 written) then `recoverSync` | Rolled forward: 7 remaining pushes, clean idle state |
| D6 | Txn SIGKILL mid-apply ×3 delays over 24 .rbxlx files then `recoverTransactions` | 200ms kill → 24/24 originals restored; 500/900ms kills landed post-commit |
| D7 | Cross-process races: vault 2×12, tasks 2×10, server 16 parallel registrations (wrong-password oracle) | No loss at probed load (tight-loop follow-up F3/F4 splits vault from tasks) |
| D8 | ProfileStore glue outage scenarios in Luau (fake DS): autosave outage, leave-during-outage, steal-during-outage, Mock isolation | D1/D2/D4 pass as specified; D3 expectations corrected — steal fails closed (safe) |
| D9 | .rbxlx integrity: XML↔binary source equivalence, binary→XML build, extract/pack delete+truncate, stale-read write | Equivalence + conversion clean; empty-source pack silent; external edit lost via tool |
| F1–F4 | Follow-ups: memory heal mechanism; recover loop-abort with real `x<N>` ids; tight vault race (4 procs × 30); tight tasks race (4 × 15) | F1 heals by overwrite; F2 loop-abort confirmed; F3 vault 87/120 lost; F4 tasks 60/60 |

Permanent regression coverage added: `cli/test/phase5d.test.js` (6 safe-
contract tests) and 9 checks (D1–D4) in `ProfileService.spec.luau`
(spec now 35/35; `profilestore.test.js` count assertion updated).
Suites after D: CLI **331 pass / 1 skipped / 332 total**, server
**21 pass / 0 fail**.

### D.2 Findings register (new D-01…D-07; severities final for D findings)

- **D-01 Medium — transaction apply never revalidates or locks.** `hashBefore`
  is captured at `opsFromDescriptors()` time; `applyTransaction` writes
  unconditionally. An external edit between plan and apply is silently
  overwritten (D4.3, and at tool level D9.5 `place_write_script`), and two
  concurrent applies to the same target both report committed,
  last-writer-wins (D4.2). Root cause: `cli/src/transactions.js`
  (`applyTransaction`, `opsFromDescriptors`); `cli/src/tools/place.js`
  (`place_write_script` has no hash check at all).
- **D-02 Medium — credential vault cross-process lost updates (confirmed).**
  4 processes tight-looping 30 `setCredential` calls each persisted only
  87/120 keys (F3); no file locking — plain read-modify-write, window
  widened on passphrase vaults by `scryptSync` per load/save
  (`cli/src/credentials.js:173,210`). Silent credential loss. Tasks share
  the pattern but did not reproduce (60/60 tight, F4; 20/20 at 2ms
  interleave, D7.2); server users did not reproduce in-process (D7.3) —
  recorded as latent, same-pattern risk.
- **D-03 Low — `recoverTransactions` aborts the whole loop on a malformed
  journal.** An `applying` journal missing `files[]` throws TypeError at
  `journal.files.length` (outside the per-file try/catch); later
  well-formed journals are never recovered (F2: crafted x1 poisons x2;
  the good file stays half-applied, x2 stays `applying`). Extends B-14.
  (`listTransactions` only surfaces `x<N>.json` filenames — by design.)
- **D-04 Low — rollback/recover backup path is not confined.** A crafted
  journal with `backup: "../outside-secret.txt"` copies an arbitrary local
  file's contents into the project file (D3.5); target paths ARE confined
  via `safeJoin` (D3.4 throws "path escapes the project root"), but backups
  are read via unchecked `path.resolve(root, f.backup)`. Extends B-14/A-16.
- **D-05 Low — `resolveConfig` throws TypeError on malformed bridge
  config.** `{"bridge":null}` → "reading 'token'"; `{"bridge":"x"}` →
  "Cannot create property 'token' on string" (D2.2). Startup/doctor crash
  on hand-edited config (loud, local-only). `cli/src/config.js`.
- **D-06 Low — `packWorkdir` silently packs an emptied script.** Truncating
  an extracted `.lua` to zero bytes packs a 0-byte source with no warning
  (D9.4). Deleting a file from the workdir does NOT propagate (original
  source retained, D9.3) — safe direction, but the asymmetry is
  undocumented. `cli/src/place/extract.js`.
- **D-07 Info — memory journal fails soft but silent.** Any corrupt shape
  → `loadMemory` null (context lost, no signal); `recordTurnMemory` heals
  by overwriting with a fresh valid journal (F1). No crash risk found.

Disposition updates to earlier findings (severities unchanged):
- **A-03 Medium — confirmed on every leg and extended.** Torn write →
  tasks silently `[]` + id reuse (D1.1); config silently `{}` with bridge
  token lost (D1.2); server `users.json` torn → store reset at next login,
  so the first login after the crash can re-create an account under an
  attacker-chosen password (D1.3); `project_write` leaves a partial source
  prefix (D1.4); a torn `.rbxlx` build parses back as a **partial place**
  (6 of 12 instances) — non-atomic write compounding B-06's lenient XML
  parser (D1.5) — while a torn binary build fails loud on parse (D1.6).
- **A-09 Low — extended** by D-03 (recovery crash) and D-04 (backup traversal).
- **B-08 Low — extended:** junk task entries also crash `renderTask` /
  `updateTaskItem` with TypeErrors (D2.1), beyond `createTask`.
- **B-14 Low — extended** by D-03 and D-04.
- **B-16 Low — extended:** *all* corrupt sync-state shapes are silently
  accepted by `planSync` (`ok=true, problems=[]`), including bad-hash
  entries (D2.3); no problem is surfaced.

Consolidated register after D: **0 Critical · 2 High · 8 Medium · 15 Low ·
9 Info (34 findings)**.

### D.3 Verified-sound in D (positive evidence)

- **Transaction atomicity under SIGKILL:** kill mid-apply over 24 `.rbxlx`
  files → journal `applying` → `recoverTransactions` restored 24/24
  originals from backups (D6). Atomic tmp+rename file writes hold.
- **Sync roll-forward under SIGKILL:** kill mid-push → persisted
  `syncing` + `pending.done` → `recoverSync` completed the remaining
  pushes and left clean state (D5).
- **Rollback discipline:** hash-conflict gating (prior suites),
  double-rollback idempotent (D4.4), missing backup reported with
  manual-restore guidance and file untouched (D3.3), escaping target
  refused (D3.4), torn journal listed `unknown` and skipped gracefully
  (D3.1).
- **ProfileStore glue under outage (Mock/fake-DS only):** autosave outage
  keeps the profile loaded in memory and the healed autosave persists the
  latest value without rejoin (D1); leave-during-outage mutation is
  persisted on retry, not lost to stale (D2); a session steal attempted
  during outage **fails closed** — no acquisition, no kick, no stale
  regress (D3, expectations corrected from the probe's initial wrong
  assumption); Mock sessions wrote 0 keys to the fake live store (D4).
  Spec 35/35. **No live DataStore claim.**
- **`.rbxlx` integrity positives:** XML↔binary script-source equivalence
  on both fixtures (D9.1); binary→`.rbxlx` conversion preserved 12/12
  instances with 0 warnings (D9.2); torn binary fails loud (D1.6).
- **Races not reproduced at probed load (limits stated):** tasks 60/60
  tight-loop (F4); server 16 parallel registrations 0 lost with the
  sequential wrong-password 401 oracle intact (D7.3).

### D.4 Notes for G

D-01/D-02 (apply-time revalidation/locking, vault locking) and the A-03
atomic-write conversions are the fix candidates with data-loss impact;
D-03 is a one-line-shaped guard (`journal.files || []` + per-journal
try/catch); D-04 needs the same confinement `safeJoin` gives targets;
D-05 needs shape validation in `resolveConfig`. D8's D3 correction is
recorded so G does not "fix" the fail-closed steal — it is the safe
behaviour, now locked by the spec.

---

## Milestone E — Performance, Stress and Resource Testing (complete, 0.24.0)

Evidence probe preserved at `scripts/phase5e-probes.mjs` (exit 0; E0–E13
plus disposable follow-ups F1–F7). All E evidence is **local** (tmp
fixtures, deterministic synthetic places, loopback server, stubbed
fetch) — no live-external measurement. Machine context: Node v20.20.2,
linux/x64, 2 cores (Xeon 2.60GHz), 1.9GiB — the *same* context class as
the Phase 3 baseline, so E1 comparisons are direct. Absolute numbers
are environment-relative; the findings are the scaling exponents and
ratios. Sizes were capped throughout (≤11.6MB places, ≤32MiB stub
bodies, tmp only). No `src/` behaviour changes in E; fixes in G.

### E.1 Tests performed (actuals)

| Probe | What was measured | Headline result |
|---|---|---|
| E1 | Phase 3 perf probe re-run (identical methodology) | No regression: rich parse 3.4ms (was 4.7), lz4 build 5.9 (6.4), index 6.4 (6.8), intel 9.8 (8.4) |
| E2 | Synthetic `.rbxlx` scaling: parse + XML build + reparse at 141 / 1,322 / 6,573 / 19,702 instances (0.08–11.57MB) | ~Linear: parse medians 4.9 / 11.6 / 60.3 / 241.5ms; build 5.4 / 23.4 / 104.9 / 452.6ms |
| E3 | Binary (lz4) build + parse at 6,573 instances | Build 165.8ms → 0.04MB; parse 22.3ms (3–5× faster than XML parse) |
| E4/F3/F7 | Nesting depth 400–4000: parse, walkAll, XML build, binary build, binary→XML conversion | Single chains OK to ≥4000 on parse/walk/XML-build/binary-build; **binary→XML conversion RangeErrors at 2400** |
| E5 | 300-file transaction apply + rollback | Apply 84ms (300/300 verified), rollback 6.6ms |
| E6 | Sync at scale (2,000-script place, fake adapter) + state-write counting | snapshotFile 24.7ms median; applySync 555ms but **1,316 state writes / 165.6MiB written** for 1,314 pushes |
| E7 | Vault latency plain vs passphrase | Plain set 0.10ms / get 0.03ms; passphrase set 65.3ms / get 33.5ms (scrypt per op; set ≈ 2 derivations) |
| E8 | Server login cost + event-loop stall (loopback) | Sequential wrong-login ~39.6ms; 12-burst wall 188ms; `/health` 4.2ms idle → 24–34ms during burst; RSS 44→61MB |
| E9/F2 | Rate-limiter retention (30k distinct keys; F2 with `--expose-gc`) | Fill 20ms; **271B/key retained** (7.8MB/30k); expiry re-access doesn't evict; `_reset()` frees |
| E10 | url_fetch buffering (counting stub fetch, both impls) | Full body materialized before cap throw at 1/8/32MiB (CLI) and 8MiB (server twin); elapsed linear |
| E11/F1/F4/F6 | extract / pack / index / intel at 2k and 10k scripts | **All quadratic**: extract 1.49s→37.8s, index 238ms→8.59s, intel 1.72s→48.8s; raw-fs baseline 67ms/10k files |
| E12 | findByPath hit/miss on 19,702-instance tree | ~0ms median per call — segment descent, not a scan |
| E13 | tasks (5,000) + memory (129KB journal) ops | Save 6.7ms, load 3.1ms, createTask 20ms; memory load 0.5ms, render 0.2ms |

Probe-correction note: E11 initially passed a file *path* to
`buildPlaceIndex`/`buildIntelGraph` (API takes a parsed model — as
`scripts/phase3-perf.mjs` correctly does); the resulting TypeError is
recorded in the probe output, and follow-ups F4/F6 re-measured with
the correct API. The extractPlace timings are unaffected.

Permanent coverage: `cli/test/phase5e.test.js` (5 correctness-at-scale
tests, no timing assertions). Suites after E: CLI **336 pass /
1 skipped / 337 total**, server **21 pass / 0 fail**.

### E.2 Findings register (new E-01…E-04)

- **E-01 Medium — `buildIntelGraph` is quadratic in script count.**
  2,000 scripts → 1.72s; 10,000 → 48.8s (28× time for 5× data).
  Per-script resolution passes over the tree (`cli/src/intel.js`,
  findByPath/walk-based resolution at :369/:395/:537). Reached from
  agent intel tools with no timeout — a ~49s silent hang at 10k
  scripts. (At ≤1k scripts it stays sub-second.)
- **E-02 Low — `extractPlace` is quadratic.** 2,000 scripts → 1.49s;
  10,000 → 37.8s (25× for 5×). Root cause: `buildRojoProject` calls
  `findScriptFile()` per script, which performs a full recursive
  `readdirSync` scan of the extract tree each time
  (`cli/src/place/extract.js`). Raw-filesystem baseline (67ms for
  10,000 writes) excludes the fs; folder-density discrimination was
  negative (100 folders = same 37.5s).
- **E-03 Low — `buildPlaceIndex` is quadratic.** 238ms @2k → 8.59s
  @10k (36×). Same per-script resolution pattern
  (`cli/src/place/index.js` :134/:246/:311).
- **E-04 Low — sync state-write amplification O(n²) bytes.**
  `markDone` rewrites the whole state file after every path:
  measured 1,316 writes totalling 165.6MiB for a 1,314-script push
  (state file itself ~260KB). Extrapolates to ~13GB written at
  10k scripts. This is the deliberate crash-safety tradeoff that
  D5's roll-forward depends on — a batching candidate for G, not a
  correctness defect. (`cli/src/sync.js` `saveSyncState` :73.)

Disposition updates (severities unchanged):
- **B-03/A-04 Medium — quantified:** counting-stub bodies of 1/8/32MiB
  are fully materialized through the 512KiB cap before the throw
  (both impls, E10); peak live bytes ≥2× body (`arrayBuffer` + `Buffer`
  copy) by construction in `cli/src/tools/web.js` `fetchUrl`.
- **A-11 Low — quantified:** 271B per retained key, forever (7.8MB per
  30k keys, GC-verified F2); window expiry prunes timestamps on
  access but never deletes keys. ~271MB at 1M distinct keys.
- **A-06 Medium — quantified:** ~40ms sync scrypt per login;
  `/health` latency inflates ~6× (4.2→24–34ms) during a modest
  12-login burst (E8) — event-loop blockage confirmed measurable.
- **B-04 Low — sharpened:** depth cliffs are path-dependent.
  Single-chain depth ≥4000 parses, walks, XML-builds and
  binary-builds fine (E4/F3/F7); the **binary→XML conversion**
  (`xmlShapedCopy` recursion) RangeErrors at depth 2400 (F7).

Consolidated register after E: **0 Critical · 2 High · 9 Medium ·
18 Low · 9 Info (38 findings)**.

### E.3 Verified-sound (performance-positive evidence)

- **No Phase 3 baseline regression** on identical Node/core context (E1).
- **XML parse/build scale ~linearly** to 19,702 instances / 11.57MB
  (241ms parse / 453ms build, E2); binary parse is 22ms at 6,573
  instances (E3).
- 300-file transaction apply+rollback: 84ms / 7ms (E5).
- `findByPath` is segment descent (~0ms median at 19.7k instances, E12) — not a scan.
- Plain-vault ops are sub-millisecond; tasks (5k) and memory-summary
  ops are trivial at probed scale (E7/E13). Passphrase vault cost is
  exactly the expected scrypt-per-op (65ms set / 33ms get).
- Rate-limiter *fill* cost is negligible (20ms/30k keys); its issue
  is retention (A-11), not CPU.

### E.4 Notes for G / measurement limits

- E-01/E-03 fix shape: build a script index once, resolve requires
  against it (no per-script tree walks). E-02 fix shape:
  `findScriptFile` is unnecessary — `writeNode` already knows each
  script's path; record it during extraction. E-04 fix shape: batch
  `markDone` persistence (every N paths / time-based) while
  preserving D5 roll-forward semantics.
- E9's in-probe heap deltas lacked `--expose-gc`; F2 re-measured with
  GC (271B/key). E10's heap deltas were likewise noisy and are NOT
  relied on — the finding rests on materialized-byte counters plus
  the structural 2× peak. E8's burst wall (188ms) came in *under*
  naive 12× serialization (475ms), so the stall claim rests on the
  `/health` latency inflation, not the wall time — recorded honestly.

---

## Milestone F — Integration and End-to-End Testing (complete, 0.25.0)

Evidence probe preserved at `scripts/phase5f-probes.mjs` (exit 0;
F1–F7 plus disposable follow-ups G1–G4). Labelling: **mock transport**
(stubbed global fetch emulating provider SSE; injected publish
`fetchImpl`) for F1/F1b/F3/F5; **local-integration** (real loopback
bridge HTTP, spawned CLI binary, real Rojo binary) for F4/F6/F7;
**live-external: none.** No live provider/Roblox/DataStore calls were
made; the 4A OPEN live items (real Studio sync + bridge plugin,
ProfileStore-live, publish-live) remain OPEN behind their gates —
mock/local evidence here does not close them. (The Supabase/Vercel
connectors enabled for this session have no ShipDock surface:
publish targets Roblox OpenCloud and the server is standalone Node;
nothing live was invoked.) No `src/` behaviour changes in F.

### F.1 Tests performed (actuals)

| Probe | Flow | Result |
|---|---|---|
| F1 | Session E2E turn: stubbed OpenAI SSE tool-call → real `project_write` → final text | File written byte-exact; tool result present in 2nd provider request; memory journal objective persisted |
| F1b | Same turn with approval declined | File NOT created; provider received the refusal; loop finished cleanly |
| F2/G1 | Memory continuity into a fresh Session | **Broken — see F-01.** Pre-send `systemPrompt()` contains the seeded objective; the actual during-send payload does not (probe confound in first F2 — turn-2 text itself contained "hello.lua" — isolated and corrected by G1's seeded marker) |
| F3/G2–G2d | Provider fallback | Final form verified genuine: resolveConfig-built cfg → OpenAI dispatched once, real 429 → announced `(rate_limit)` switch → Gemini SSE completes the turn. Earlier zero-call variants traced to hand-built cfg missing `openaiBaseUrl` (adapter has no default; `resolveConfig()` supplies it → relative-URL fetch) — probe artifact, resolved |
| F4 | Bridge E2E vs fake-Studio HTTP client | Ping 200; job claimed (`forge_tree`); result roundtrips verbatim; no-token/bad-token polls 401; 17MiB result → tool resolves `"ERROR: bad json"` (16MiB cap confirmed at tool layer) |
| F4b/G3 | Bridge timeouts | Never-pinged → immediate not-connected fast-fail ✓; pinged-but-unclaimed → waits full 60s despite server `jobTimeoutMs=400` — **see F-02** (60,030ms measured) |
| F5 | Publish vs mock `fetchImpl` (no network) | Exact capture: POST `…/universes/v1/555/places/777/versions?versionType=Saved`, `x-api-key` header, bodyBytes = fixture bytes; success → `{versionNumber:42,…}`; 401/404/500 → kinds unauthorized/not-found/server with **key never in message even when the upstream body echoes it**; >10MiB → `invalid-file` with 0 fetches; missing key → `not-configured`, 0 fetches |
| F6 | Spawned CLI binary | `doctor` exit 0, configured-labelling, zero key leakage; unknown command exit 1 |
| F7/G4 | Rojo interop (real rojo binary) | Extract game2 → `rojo build` (6,721B) → ShipDock parse: instances 23→23, InventoryModule source byte-equal |

Permanent coverage: `cli/test/phase5f.test.js` (8 tests: Session
happy/decline, `_memorySection` component contract, bridge
roundtrip, publish success+redaction, publish preflight, Rojo
skip-guarded, spawned doctor). Suites after F: CLI **344 pass /
1 skipped / 345 total**, server **21 pass / 0 fail**.

### F.2 Findings register (new F-01, F-02)

- **F-01 Medium — persistent-memory prompt injection never fires in
  the normal send path.** `_memorySection()` returns `""` whenever
  `this.history.length > 0` (`cli/src/session.js:183`), but `send()`
  pushes the user message *before* evaluating `systemPrompt()` — so
  the guard always trips. G1 proof: seeded objective present in
  pre-send prompt, absent from the actual payload (no memory header).
  The journal is written correctly and `memory_recall` works, but
  cross-session continuity silently never reaches the provider.
  Fix shape: build the prompt before the push (or guard on
  `turns === 0`). Deliberately NOT locked in as a test expectation —
  §F.1's `_memorySection` test guards only the component contract.
- **F-02 Low — bridge tools hardcode a 60s job timeout.**
  `cli/src/tools/studio.js:301` submits with `{timeoutMs: 60000}`,
  ignoring `BridgeServer.jobTimeoutMs` (G3: 400ms configured →
  60,030ms actual wait). An unclaimed/stuck Studio job hangs the
  tool call for the full minute. Fix shape: plumb the server/cfg
  timeout through.

No prior severities changed (A-08's bridge truncation reconfirmed at
the tool layer; publish redaction/preflight reconfirmed E2E).
Consolidated register after F: **0 Critical · 2 High · 10 Medium ·
19 Low · 9 Info (40 findings)**.

### F.3 Verified-sound end-to-end (positive evidence)

- Complete Session lifecycle over mock transport: real tool
  execution, approval grant **and** decline, memory persistence (F1/F1b).
- Provider fallback on rate-limit with announced switch and
  cross-provider completion (F3 final form).
- Bridge protocol against an independent fake-Studio client:
  ping/claim/result/auth/cap/fast-fail all behave (F4/F4b).
- Publish request formation, error taxonomy, key redaction and
  zero-fetch preflight — fully network-free (F5).
- Spawned-binary doctor hygiene and exit codes (F6).
- ShipDock ↔ Rojo cross-tool fidelity: instance counts and script
  sources survive extract → rojo build → parse (F7/G4).

### F.4 Notes for G / live gates

- G additions: F-01 (one-line ordering fix + a payload-level
  regression test of the kind G1 ran), F-02 (timeout plumbing).
- Probe artifacts recorded for honesty: hand-built cfg missing
  `openaiBaseUrl` (F3 zeros), `countInstances(roots)` misuse (first
  F7), missing ping precondition (first bridge test). None are
  product findings; each was isolated by a follow-up before filing.
- Live gates unchanged: real Studio sync/bridge plugin (needs
  Studio), ProfileStore-live (needs throwaway universe + Studio),
  publish-live (needs scoped `universe-places:write` key + explicit
  user go-ahead). F closes none of the 4A items.

---

## Milestone G — Final Fixes & Production Readiness (complete, 0.26.0)

G worked the consolidated register in severity order. Per finding:
reproduce → root-cause → minimal targeted fix → regression test
failing before / passing after → full suites green. No test was
weakened; two test files were updated for *intentional* API changes
(`login()` is now async — same assertions, awaited; one phase5g
A-03 test likewise). Evidence classes below are **automated suites**
(`cli/test/phase5g.test.js` 30 tests, `server/test/phase5g.test.js`
5 tests) and **local-integration probe reruns** (B and D probes,
exit 0). Nothing in G is live-external; the 4A items stay OPEN.

### G.1 Fixes applied (in severity order)

- **A-01/B-01 High — symlink escape.** New `cli/src/paths.js`:
  lexical containment + component-wise realpath resolution (dangling
  links included, 40-hop bound); the six divergent `safeJoin` copies
  are deleted and all callers import the shared helper (**A-16**
  closed with it). Both root and target are realpath-resolved, so a
  symlinked project root still works (no false positive), while
  links *inside* the project pointing out are refused. A residual
  surface was found by the B-probe rerun: `project_search`'s own
  directory walk read through symlinked files — now skipped via
  `isWithinRoot`. B-probe rerun: all 16 paths refuse (`B1.04` label
  text is a static probe string; its result is "No matches").
- **A-02/B-02 High — `luau_analyze` shell injection.** Filename now
  passed as argv via `execFile` (`runFile`); no shell string exists.
  `project_run` deliberately keeps `runShell` (it is the shell tool,
  approval-gated write-class).
- **A-03 Medium — non-atomic writes.** New `cli/src/atomic.js`
  (tmp+rename; refuses to clobber a read-only destination, preserving
  the chmod-444 contract). Applied to config (0600), tasks, server
  users, `project_write/edit`, and all three `buildPlaceFile`
  outputs. Corrupt stores are **quarantined byte-for-byte**
  (`.corrupt-<ts>`) instead of silently reset: tasks/config fail
  soft with quarantine, server auth **fails closed** (500
  `STORE_CORRUPT`) so a torn users.json can no longer mint fresh
  accounts under attacker-chosen passwords (also closes the
  principal A-09/B-08 surfaces; junk task entries are sanitized,
  see below). Torn-write monkeypatch tests prove originals survive.
- **A-04/B-03 Medium — `url_fetch` buffering.** Body now streamed
  through a capped reader in **both** implementations (CLI
  `tools/web.js`, server `tools/urlfetch.js`); the reader is
  cancelled past the cap (test: ≤ cap + one-chunk lookahead of an
  8 MiB stream, vs full buffering pre-fix).
- **A-10 Medium — SSRF completion (both impls).** `ipIsPrivate`
  now covers CGNAT 100.64/10, benchmarking 198.18/15, reserved/
  multicast ≥224, documentation TEST-NETs, fc00::/7 and fe80::/10 by
  first-hextet range, multicast ff00::/8, and IPv4-mapped IPv6 in
  dotted **and hex** (`::ffff:7f00:1`) forms. Residual by
  construction: DNS-rebinding TOCTOU between resolution check and
  connect (would require pinning the validated IP into the TLS
  handshake — recorded, not solved).
- **A-06 Medium — server login exposure.** Login route throttled
  per source IP **and** per username (10/min default,
  `ROFORGE_RATE_LOGIN_PER_MIN`); default bind `127.0.0.1` (expose
  via `HOST=` explicitly); scrypt is now async (no ~50ms event-loop
  block per guess). The documented MVP self-registration model
  (first login creates the account) is **retained by design** —
  loopback default + throttling are the mitigations; see §C.3.
- **A-07 Medium — plugin gating.** Plugin command / non-GET http
  tools carry `alwaysConfirm`, classified **destructive** by
  toolrun: yolo, remembered approvals, and headless fallback can no
  longer execute them (interactive prompt unchanged). Core
  `requiresApproval` tools (e.g. `project_write`) stay write-class —
  yolo coverage unchanged. Additionally, a model value filling an
  *entire* argv slot must not look like an option (`-…` refused) —
  embedded `--opt={{v}}` templates cannot change argv structure.
- **D-01 Medium — transaction revalidation.** `opsFromDescriptors`
  captures `expectedHashBefore` at descriptor time; the planner
  honors it instead of re-baselining to whatever is on disk at apply
  time. External edits between planning and applying now abort as
  conflicts (files left exactly as the outsider left them); double-
  apply of stale descriptors aborts instead of overwriting.
- **D-02 Medium — vault locking.** Cross-process O_EXCL lockfile
  around every vault read-modify-write (`setCredential`,
  `removeCredential`, `migrateLegacyCredentials`), 15s wait budget,
  30s stale-lock breaking for crashed holders. Live test: 12
  processes × 10 writes = 120/120 survive (pre-fix 77/120 in the
  regression harness; D-probe measured 87/120 lost).
- **F-01 Medium — memory injection ordering.** `Session.send`
  captures `systemPrompt()` before pushing the user message (the
  guard tripped on the just-pushed message, making injection dead
  code). Regression test asserts the seeded objective in the actual
  provider payload, not just the pre-send prompt.
- **E-01 Medium + E-03 Low — intel/index quadratics.** CPU profile
  localized three distinct blowups: per-script `findByPath` sibling
  scans (→ one `buildPathMap` per build, threaded through
  `resolveRequire`/`analyzeScriptSource`/`resolveRequireVar`), a
  loop-invariant `createdNames` flatMap recomputed per script in
  index warnings (→ hoisted), and the unused-module mention scan
  compiling a fresh RegExp per (candidate × script) pair
  (→ inverted one-pass index over precomputed `wordCounts`;
  non-word-shaped names keep the exact regex path). At 6k scripts:
  index 1.72s→0.13s, intel 15.9s→0.33s (no-require shape) and
  3.4s→0.51s (all-require shape). Correctness asserted alongside
  timing (all requires still resolve; mention lists exact).
- **Opportunistic Lows/Info.** A-11 limiter keys evicted (sweep past
  4096 keys; `_size` test hook). B-05: CDATA segments bypass entity
  decoding in `textOf` (plain text still decoded) — entity-shaped
  script literals round-trip verbatim. A-08: bridge result/enqueue
  overflow is now explicit (`too large` error / HTTP 413) instead of
  silent chunk-drop → `"bad json"`/`"missing tool"`. D-03/D-04:
  recovery/rollback report malformed journals (missing `files[]`,
  escaping file paths) instead of throwing, and backup paths must
  resolve inside the transaction's own backup dir (crafted
  `../outside` backups refused — D-probe D3.5 now shows the target
  untouched). D-05: malformed `bridge` config shapes normalized at
  resolve time, never throw. A-09/B-08: junk task entries sanitized
  on load (no `createTask` crash, no silent history overwrite).
  F-02: bridge tools pass `bridgeServer.jobTimeoutMs` (measured
  60,030ms → configured value); sync keeps its 120s floor but honors
  a larger configured timeout. C-01: publish POST sends
  `redirect:"manual"`.
- **Suites:** CLI **374 pass / 1 skipped / 375 total** (+30 G tests),
  server **26/26** (+5 G tests), ProfileStore vendored spec
  untouched (35/35 standing). Probes A–F preserved; B and D reruns
  exit 0 and corroborate (D1.3's readback line is a probe-harness
  artifact of the atomic rename — semantics are covered by the
  phase5g server test).

### G.2 Per-finding dispositions (consolidated register of 40)

| ID | Sev | Disposition |
|---|---|---|
| A-01 (+B-01) | High | **Fixed** — `paths.js` realpath containment; phase5g A-01 ×3; B-probe 16/16 refuse |
| A-02 (+B-02) | High | **Fixed** — argv `execFile`; phase5g A-02 |
| A-03 | Medium | **Fixed** — `atomic.js` everywhere durable + quarantine/fail-closed; phase5g A-03 ×4 |
| A-04 (+B-03) | Medium | **Fixed** — streaming capped reads, CLI + server; phase5g A-04 (both suites) |
| A-06 | Medium | **Fixed with noted retention** — throttle, loopback bind, async scrypt; self-registration retained as documented MVP (mitigations above) |
| A-07 | Medium | **Fixed** — `alwaysConfirm` destructive-class + argv-slot guard; phase5g A-07 ×3 |
| A-10 | Medium | **Fixed** — range/mapped-form completion both impls; DNS-TOCTOU residual documented |
| A-16 | Medium | **Fixed** — six `safeJoin` copies replaced by `paths.js` |
| D-01 | Medium | **Fixed** — descriptor-time hash revalidation; phase5g D-01 ×2 |
| D-02 | Medium | **Fixed** — vault lockfile; phase5g D-02 ×2 (120/120) |
| E-01 | Medium | **Fixed** — path map + hoist + inverted mention scan; phase5g E-01 |
| F-01 | Medium | **Fixed** — prompt captured pre-push; phase5g F-01 |
| A-05 (+B-04) | Low | Open (accepted) — ≥3453-deep places overflow the stack catchably (parse precedes write, no data loss); iterative-walk rewrite judged too invasive for G's minimal-fix rule. Fix shape: depth caps with typed errors in parser and walks |
| A-08 | Low | **Fixed** — explicit too-large (result error / enqueue 413); phase5g A-08 ×2 |
| A-09 (+B-08/B-14/B-16) | Low | **Fixed (principal surfaces)** — tasks/config quarantine + junk sanitization, txn recovery guards; residual: sync-state shape passthrough degrades to first-sync (conflicts surfaced, no silent loss) |
| A-11 | Low | **Fixed** — limiter eviction sweep; server phase5g |
| A-12 | Low | Open — terminal ESC passthrough in rendering (approval prompt itself is ESC-safe). Fix shape: strip control sequences at the UI render layer |
| A-14 (+C-02) | Low | Open — approval prompt truncates args ~100 chars (decisive suffixes can hide); A-07 closed the auto-approve half. Fix shape: display full JSON-escaped args |
| B-05 | Low | **Fixed** — CDATA literal in `textOf`; phase5g B-05 |
| B-06 | Low | Open — truncated/unclosed XML accepted as partial place. Fix shape: EOF-with-open-stack error (or model warning) in `parsePlaceXml` |
| B-07 | Low | Open — agent throws on malformed provider results. Fix shape: shape-validate results inside `runAgent`'s try → `{ok:false}` |
| B-09 | Low | Open — aborted/timed-out shell children keep running. Fix shape: wire AbortSignal → `child.kill` in `runShell` (and plugin commands) |
| B-11 | Low | Open — provider error bodies can echo the caller's own API key to terminal/transcript. Fix shape: redact configured key material in `classifyHttpError`/adapters |
| D-03 | Low | **Fixed** — malformed-journal guards in recover/rollback; phase5g D-03, D-probe D3.2/D3.4 |
| D-04 | Low | **Fixed** — backup confinement to txn backup dir; phase5g D-03, D-probe D3.5 |
| D-05 | Low | **Fixed** — bridge shape normalization in `resolveConfig`; phase5g A-03/D-05 |
| D-06 | Low | **Fixed (post-G, 0.27.0)** — `packWorkdir` refuses to pack an emptied file over non-empty existing Source (new empty scaffolds for new nodes still allowed); phase5g D-06 |
| D-07 | Info | Open (accepted) — memory journal fails soft but silent, by design |
| E-02 | Low | **Fixed (post-G, 0.27.0)** — single-pass basename index for `buildRojoProject` (same first-match precedence); 1600-script place: 37,600 → ~41 directory scans; phase5g E-02 |
| E-03 | Low | **Fixed** — with E-01 change set |
| E-04 | Low | **Fixed (post-G, 0.27.0)** — sync journal batched (persist every 25 ops, flushed on failure exits + final save); 60-op sync: 62 → 4 state writes; phase5g E-04 |
| F-02 | Low | **Fixed** — timeout plumbing + sync floor; phase5g F-02 ×2 |
| A-13 | Info | Open (accepted) — unauthenticated `/health` counts, CORS `*` on a non-browser API, bridge 500 echo to authenticated loopback clients |
| A-15 | Info | Accepted by design — bridge token ≡ Studio execution is the documented loopback trust model (custody verified sound) |
| A-17 | Info | **Open — 4A live items remain unverified** (Studio sync/bridge plugin live, ProfileStore-live, publish-live, recovery drills). Requires user Studio + throwaway universe/place + scoped key. Nothing in Phase 5 claims these from mocks |
| B-10 | Info | Open (accepted) — binary parser tolerances documented |
| B-12 | Info | Open (accepted) — numeric/string fidelity edges (JS limits noted) |
| B-13 | Info | Open (accepted) — CLI leniency inconsistencies |
| B-15 | Info | Open (accepted) — direct-execute TypeErrors mitigated by toolrun validation in the agent path |
| C-01 | Info | **Fixed** — publish `redirect:"manual"`; phase5g C-01 |

**End-of-G register: 0 Critical · 0 High · 0 Medium open · 10 Low
open · 8 Info open** (22 of 40 fixed, incl. all High/Medium; A-09
fixed on principal surfaces with the sync-state residual noted).

**Post-G addendum (0.27.0, 2026-12-21):** the 10 open Lows above
(A-05+B-04, A-12, A-14+C-02, B-06, B-07, B-09, B-11, D-06, E-02,
E-04) were fixed on user instruction, each reproduced first with a
failing-before/passing-after regression test in
`cli/test/phase5g.test.js`. **Register now: 0 Critical · 0 High ·
0 Medium · 0 Low open · 8 Info open** (32 of 40 fixed; the 8 Info
(A-13, A-15, A-17, B-10, B-12, B-13, B-15, D-07) remain accepted/
documented — A-17 is the 4A live gate, still OPEN and unverified
by anything here). Suites at 0.27.0: CLI 387 pass / 1 skipped /
388 total; server 26/26.

### G.3 Verified-sound in G (do-not-regress)

- Symlinked **project roots** still work end-to-end (realpath both
  sides) — the A-01 fix does not break mklink/junction layouts.
- Interactive plugin decline ⇒ never executes (unchanged); core
  yolo semantics for ordinary write tools unchanged.
- Read-only (chmod-444) destination contract preserved under atomic
  rename (existing adversarial test); vault 0600 + tamper-generic
  behavior unchanged under the new lock.
- Server generic-401 / equal-cost scrypt properties retained;
  existing auth + server suites pass unmodified in behavior
  (awaited for the async signature only).
- Publish preflight/redaction guarantees unchanged; redirect change
  is additive. Bridge auth/claim/result protocol unchanged apart
  from error wording on overflow.

### G.4 Phase 5 wrap-up

Phase 5 (A–G, 0.20.0 → 0.26.0) is complete: architecture,
functional/adversarial, security/credential, data-integrity,
performance, integration, and final-fix milestones, each with a
preserved probe (`scripts/phase5a–phase5f-probes.mjs`), permanent
regression tests (B: `adversarial` 20, C: 14, D: 6, E: 5, F: 8,
G: 30 CLI + 5 server), and post-fix probe reruns. All evidence is
mock, static, or local-integration; **no live Studio, Roblox,
DataStore, or provider verification was performed at any point**
(4A gates stand). Remaining open items are the 10 Low + 8 Info in
§G.2 — each with a recorded fix shape — plus the 4A live gate,
which needs the user's Studio and scoped throwaway credentials.
There is no Milestone H.

---

## Milestones B–G

- **B — Deep Functional and Adversarial Testing:** complete (0.21.0) — see Milestone B section above.
- **C — Security and Credential Audit:** complete (0.22.0) — see Milestone C section above (final severities in §C.2).
- **D — Data Integrity, Concurrency and Recovery:** complete (0.23.0) — see Milestone D section above.
- **E — Performance, Stress and Resource Testing:** complete (0.24.0) — see Milestone E section above.
- **F — Integration and End-to-End Testing:** complete (0.25.0) — see Milestone F section above (live items remain 4A-OPEN).
- **G — Final Bug Fixes and Production Readiness:** complete (0.26.0) — see Milestone G section above (§G.2 dispositions; 4A live items remain OPEN).
