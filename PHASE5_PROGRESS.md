# ShipDock Phase 5 — Progress / Resume File (Deep Security Audit, Adversarial Testing & Reliability Hardening)

Last updated: 2026-12-21 (end of Phase 5 Milestone G session — Phase 5 COMPLETE)
Version: **0.26.0** (`cli/package.json`; `shipdock --version` → `shipdock 0.26.0`)
Repository: `/home/user/roforge` — all Phase 1–5 work **committed and pushed at explicit user instruction** this session. Phase 4 record: `PHASE4_PROGRESS.md`. Phase 3 record: `PHASE3_PROGRESS.md`.
Companion record: **`PHASE5_TEST_REPORT.md`** (findings register A-01…, evidence, testing matrix, per-milestone results).

## Milestone status

| Milestone | Status |
|---|---|
| A — Complete Architecture and Attack-Surface Audit | ✅ complete (0.20.0) — this session |
| B — Deep Functional and Adversarial Testing | ✅ complete (0.21.0) — this session |
| C — Security and Credential Audit | ✅ complete (0.22.0) — this session |
| D — Data Integrity, Concurrency and Recovery Testing | ✅ complete (0.23.0) — this session |
| E — Performance, Stress and Resource Testing | ✅ complete (0.24.0) — this session |
| F — Integration and End-to-End Testing | ✅ complete (0.25.0) — this session (live items remain 4A-OPEN) |
| G — Final Bug Fixes and Production Readiness Audit | ✅ complete (0.26.0) — this session (live items remain 4A-OPEN) |

**Phase 5 COMPLETE (A–G, 0.20.0 → 0.26.0).** There is no Milestone H. Remaining open: 10 Low + 8 Info (`PHASE5_TEST_REPORT.md` §G.2, each with a recorded fix shape) and the 4A live gate.

## Verified state at end of A (actual outputs, this session)

- Baseline verified at session start (not trusted from reports): `shipdock 0.19.0`, 68 git paths, CLI **291 pass / 1 skipped / 0 fail (292)**, server **21 pass / 0 fail** — exact Phase 4 G close.
- End of A (after version bump only; no src/test behaviour changes in A): re-run recorded in `PHASE5_TEST_REPORT.md` §A.5.
- End of B (probe + 20 new tests only; no `src/` behaviour changes in B): CLI **311 pass / 1 skipped / 312 total** (292 + 20 in `cli/test/adversarial.test.js`), server **21 pass / 0 fail**; `git status --porcelain` = **73 paths**; preserved probe `scripts/phase5b-probes.mjs` re-runs green (evidence collector, exit 0). Full B record: `PHASE5_TEST_REPORT.md` Milestone B section (B-01…B-16).
- End of C (probe + 14 new tests only; no `src/` behaviour changes in C): CLI **325 pass / 1 skipped / 326 total** (+14 in `cli/test/phase5c.test.js`), server **21 pass / 0 fail**; `git status --porcelain` = **75 paths**; preserved probe `scripts/phase5c-probes.mjs` re-runs green. **Final severities assigned** (`PHASE5_TEST_REPORT.md` §C.2): 0 Critical · 2 High · 6 Medium · 11 Low · 8 Info across 27 consolidated findings.
- End of D (probe + 6 new tests + 9 spec checks only; no `src/` behaviour changes in D): CLI **331 pass / 1 skipped / 332 total** (+6 in `cli/test/phase5d.test.js`; ProfileService spec now 35/35), server **21 pass / 0 fail**; preserved probe `scripts/phase5d-probes.mjs` re-runs green (exit 0). New findings D-01…D-07 (2 Medium: txn apply no-revalidation, vault lost updates; 4 Low; 1 Info); A-03/A-09/B-08/B-14/B-16 extended. Consolidated register: 0 Critical · 2 High · 8 Medium · 15 Low · 9 Info (34 findings). Full D record: `PHASE5_TEST_REPORT.md` Milestone D section.
- End of E (probe + 5 new tests only; no `src/` behaviour changes in E): CLI **336 pass / 1 skipped / 337 total** (+5 in `cli/test/phase5e.test.js`), server **21 pass / 0 fail**; preserved probe `scripts/phase5e-probes.mjs` re-runs green (exit 0). New findings E-01 Medium (buildIntelGraph quadratic, 48.8s @10k scripts), E-02/E-03 Low (extractPlace/index quadratic), E-04 Low (sync O(n²) state writes, 165MiB @1314 pushes); B-03/A-04, A-11, A-06 quantified; B-04 sharpened (binary→XML conversion RangeError @depth2400). Phase 3 baselines: no regression. Consolidated register: 0 Critical · 2 High · 9 Medium · 18 Low · 9 Info (38 findings). Full E record: `PHASE5_TEST_REPORT.md` Milestone E section.
- End of F (probe + 8 new tests only; no `src/` behaviour changes in F): CLI **344 pass / 1 skipped / 345 total** (+8 in `cli/test/phase5f.test.js`), server **21 pass / 0 fail**; preserved probe `scripts/phase5f-probes.mjs` re-runs green (exit 0). New findings F-01 Medium (memory prompt injection dead in send path), F-02 Low (bridge timeout hardcoded 60s). E2E verified: Session turn lifecycle (mock transport), 429 fallback switch, bridge protocol vs fake Studio, publish mock (redaction/preflight), spawned doctor, Rojo roundtrip. **No live calls; 4A live items still OPEN.** Consolidated register: 0 Critical · 2 High · 10 Medium · 19 Low · 9 Info (40 findings). Full F record: `PHASE5_TEST_REPORT.md` Milestone F section.
- End of G (fixes + 30 CLI tests + 5 server tests; **22 of 40 findings fixed — all High/Medium**): CLI **374 pass / 1 skipped / 375 total**, server **26 pass / 0 fail**; B-probe rerun exit 0 (16/16 symlink paths refuse), D-probe rerun exit 0 (torn writes preserve originals; journal guards refuse cleanly). Headline fixes: `paths.js` realpath confinement (A-01/A-16), argv `luau_analyze` (A-02), atomic writes + store quarantine (A-03), streaming `url_fetch` caps + SSRF completion both impls (A-04/A-10), login throttle/loopback/async scrypt (A-06), plugin always-confirm + argv guard (A-07), txn descriptor-time revalidation (D-01), vault lockfile (D-02), memory ordering (F-01), intel/index de-quadraticization — 15.9s→0.33s @6k scripts (E-01/E-03). **End-of-G register: 0 Critical · 0 High · 0 Medium · 10 Low · 8 Info open; 4A live items still OPEN.** Full G record + dispositions: `PHASE5_TEST_REPORT.md` §G.
- Environment: no Roblox Studio, no live credentials (as in Phase 4). Luau/Rojo at `~/.local/bin/` (snapshot-excluded). `/tmp` ephemeral — the A probe script is preserved in-repo at `scripts/phase5a-probes.mjs`.

## Milestone A — what was done

Full-codebase audit of ~24,209 lines (CLI ~17.2k incl. `bin/roforge.js` 1310 lines, server, studio-bridge Luau, client Luau, hq, scripts/templates). Method: trust-boundary inventory, targeted greps (exec/spawn, writes, JSON.parse sites, listen/bind, randomness, eval), close reads of the highest-risk files (bridge server, project tools, server auth/ratelimit/config, plugins, web tools, XML/binary parsers, util), and **live evidence probes** (`scripts/phase5a-probes.mjs`, fake secrets only) for symlink escape, bridge auth, SSRF guard, corrupt journals, and parser recursion. No source fixes in A (fixes consolidate in G per the Phase 5 structure; reproductions deepen in B/C/D/E).

Headline results (full register with evidence in `PHASE5_TEST_REPORT.md`):
- **A-01 (candidate High): symlink path escape** — all six lexical `safeJoin` copies lack `realpath` resolution; probe proved `project_read` returns outside-project content and `project_write` creates files outside the root via planted symlinks. Plugins' `read-file` action already uses the correct realpath pattern — hardening is inconsistent, not absent.
- **A-02 (candidate Medium): shell injection via crafted filename** in `luau_analyze` (path interpolated into `/bin/sh -c` string; `$(...)` in a filename executes).
- **A-03 (candidate Medium): non-atomic direct writes** to `config.json`, `tasks.json` (corrupt → silently empty, probe-verified), server `users.json`, project source files, in-place build outputs — vs tmp+rename used by credentials/memory/sync/transactions.
- **A-04 (candidate Medium): `url_fetch` buffers entire bodies before size checks** (CLI + server mirror) — memory exhaustion via hostile URL; plugin HTTP action streams correctly by contrast.
- **A-05 (candidate Medium): parser stack overflow** — 20k-deep nested `.rbxlx` throws RangeError (probe-verified); recursive walks share the exposure.
- **A-06/A-07 (candidate Medium): server login un-rate-limited** (+ open registration, 0.0.0.0 default bind — documented MVP tradeoffs, risky combo); plugin `command` tools approval-gated only when the manifest declares destructive, on project-local auto-loaded specs.
- Verified-sound areas (probe/code evidence): bridge Bearer auth (401/401/200 as designed), SSRF guard core (loopback/0.0.0.0/::1 blocked, redirect revalidation), credential vault crypto + publish redaction (Phase 4 E/F, re-read consistent), prototype-pollution guard, scrypt password hashing, bundled-only skills loading, no `Math.random` token generation.
- 17 findings registered (A-01…A-17) with candidate severities; C assigns final security severities.
- Testing matrix built (28 subsystems × failure classes → Milestones B–G with priorities) in `PHASE5_TEST_REPORT.md` §A.4.

## Milestone C — what was done

Security/credential audit with live probes (`scripts/phase5c-probes.mjs`): spawned loopback server instance (auth lifecycle, login flooding, CORS/health), rate-limiter growth, 23-spelling SSRF matrix against both implementations with stubbed fetch, terminal-escape rendering through MarkdownStream/TUI/approval prompt, redaction traces (classifyHttpError → Anthropic/OpenAI adapters → runAgent; doctor CLI; publish), vault adversarial (umask 0, tamper, symlink file/dir, malformed shapes), plugin gating end-to-end through loadPlugins+executeToolCalls in a cloned-repo layout, bridge 17MiB-result handling, publish input validation with injectable fetch, skills static confirmation. 14 permanent tests in `cli/test/phase5c.test.js`. No `src/` changes; no live-external tests; fake secrets only.

Headline results (FINAL register in `PHASE5_TEST_REPORT.md` §C.2):
- **New: IPv4-mapped IPv6 SSRF bypass** — `[::ffff:7f00:1]` / `[::ffff:127.0.0.1]` are FETCHED by both CLI and server guards (hostname normalization defeats the dotted-quad slice check); CGNAT/benchmark/reserved/document ranges also pass; DNS TOCTOU by construction. A-10 upgraded Low→**Medium**.
- **A-02 upgraded Medium→High**: `luau_analyze` injection needs no approval (read-classified) — full shell from a crafted filename.
- **Server (A-06 Medium, measured)**: 27 wrong-password attempts, zero 429s/lockout; open registration issues tokens to anyone; ~50ms sync-scrypt per unauthenticated attempt blocks the event loop; default bind 0.0.0.0. Positives: tamper/expiry/deleted-user tokens all 401; equal-cost register/verify (no enumeration oracle).
- **Redaction gap (B-11 Low)**: provider error bodies echo keys verbatim through classifyHttpError→adapters→onError (OpenAI-style errors echo keys by design). Doctor, publish, and vault layers verified clean.
- **Terminal escapes (A-12 Low, confirmed)**: raw ESC[2J/OSC-8 pass through markdown + tool-result rendering. Approval prompt itself is ESC-safe (JSON escaping) but **truncates args at ~100 chars, hiding decisive suffixes (new C-02, folded into A-14 Low)**.
- **Plugin gating (A-07 Medium, refined)**: interactive decline⇒never-executes is sound (kind-derived approval flags); residual risk is auto-load from cloned repos + `write`-not-`destructive` classification ⇒ yolo/headless auto-approve, with model args able to occupy argv slots.
- **Verified sound**: vault (perms under umask 0, tamper/wrong-pass generic errors, symlink target never overwritten, fail-closed malformed shapes), publish (pre-fetch validation, key redaction; C-01 Info: no `redirect:"manual"`), bridge auth/caps, skills bundled-only, doctor hygiene.
- **Final counts: 0 Critical · 2 High (A-01 symlink, A-02 injection) · 6 Medium · 11 Low · 8 Info.**

### Files created (C)
- `cli/test/phase5c.test.js` — 14 regression tests.
- `scripts/phase5c-probes.mjs` — preserved C evidence probe.

### Files modified (C)
- `cli/package.json` — 0.21.0 → 0.22.0. `CHANGELOG.md` — 0.22.0 entry. `PHASE5_TEST_REPORT.md`, this file. (No `src/` changes in C.)

## Milestone D — what was done

Data Integrity, Concurrency & Recovery (0.23.0). `.rbxlx` XML sources used wherever format allowed (user direction). Baseline verified exact at start (0.22.0 / 75 paths / CLI 325-1-326 / server 21).

- **Probes (preserved, `scripts/phase5d-probes.mjs`, exit 0):** D1 torn writes via patched `fs` — tasks/config/users silently reset, `project_write` partial prefix, torn `.rbxlx` parses as partial place (6/12 instances), torn binary fails loud. D2 loader matrix — `resolveConfig` TypeErrors on `bridge:null/string`, all corrupt sync shapes silently accepted, memory fail-soft null. D3 journal tamper — torn journal skipped gracefully, missing backup reported, `../` target refused, `../` backup reads outside file. D4 — concurrent applies both commit, external edit between plan/apply silently overwritten, double rollback idempotent. D5/D6 real SIGKILL — sync roll-forward recovered (7 remaining pushes); txn recovery restored 24/24 originals. D7 races — no loss at probed load. D8 ProfileStore Mock outages (fake DS only). D9 rbxlx integrity — equivalence/conversion clean, zero-byte pack silent, stale-read write loses external edit.
- **Follow-ups F1–F4:** memory heals by overwrite (probe schema misread corrected); `recoverTransactions` loop-abort on files-less journal confirmed with real `x<N>` ids; **vault tight race 87/120 keys persisted**; tasks tight race 60/60.
- **New findings D-01 Medium** (txn apply no revalidation/locking), **D-02 Medium** (vault cross-process lost updates), **D-03 Low** (recover loop-abort), **D-04 Low** (backup path unconfined), **D-05 Low** (resolveConfig TypeError crash), **D-06 Low** (zero-byte pack silent), **D-07 Info** (memory silent-null). A-03 confirmed on every leg (incl. server users.json reset → first-login re-creation window); A-09/B-08/B-14/B-16 extended.
- **Verified sound:** txn SIGKILL atomicity, sync SIGKILL roll-forward, rollback gating/reporting, torn-journal graceful skip, ProfileStore Mock outage behaviour incl. fail-closed steal (probe's initial D3 expectation was wrong — corrected, now locked in spec), rbxlx↔rbxl equivalence.
- **Tests:** `cli/test/phase5d.test.js` (6 safe-contract tests) + 9 checks in `ProfileService.spec.luau` (D1–D4 outage scenarios, spec 35/35; `profilestore.test.js` count updated). No `src/` behaviour changes in D.

### Files created (D)
- `cli/test/phase5d.test.js` — 6 regression tests.
- `scripts/phase5d-probes.mjs` — preserved D evidence probe.

### Files modified (D)
- `cli/templates/profilestore/ProfileService.spec.luau` — +9 D-outage checks (glue-side spec only; vendored `ProfileStore.luau` untouched). `cli/test/profilestore.test.js` — spec count 26/26 → 35/35.
- `cli/package.json` — 0.22.0 → 0.23.0. `CHANGELOG.md` — 0.23.0 entry. `PHASE5_TEST_REPORT.md`, this file. (No `src/` changes in D.)

## Milestone E — what was done

Performance, Stress & Resource Testing (0.24.0). Baseline verified exact at start (0.23.0 / 77 paths / CLI 331-1-332 / server 21). Context: Node v20.20.2, 2 cores — identical to Phase 3 baseline context. All sizes capped, tmp fixtures, deterministic synthetic `.rbxlx` places.

- **Probes (preserved, `scripts/phase5e-probes.mjs`, exit 0):** E1 Phase-3 perf re-run — no regression (rich parse 3.4ms vs 4.7 baseline). E2 XML scaling to 19,702 instances/11.57MB — ~linear (parse 241ms, build 453ms). E3 binary @6,573 — build 166ms, parse 22ms. E4/F3/F7 depth — chains ≥4000 OK parse/walk/XML/binary-build; binary→XML conversion RangeError @2400. E5 300-file txn apply 84ms/rollback 7ms. E6 sync — snapshot 24.7ms, but 1,316 state writes/165.6MiB for 1,314 pushes. E7 vault — plain 0.10ms/set, passphrase 65ms/set. E8 server — login ~40ms, /health 4.2→24–34ms during burst. E9/F2 ratelimit — 271B/key retained forever (GC-verified). E10 fetch — full 1/8/32MiB materialized pre-throw. E11/F1/F4/F6 — extract/index/intel quadratic (37.8s/8.6s/48.8s @10k scripts; raw-fs 67ms baseline excludes fs). E12 findByPath ~0ms (descent). E13 tasks/memory trivial at scale.
- **Root causes named:** extractPlace quadratic = `buildRojoProject`→`findScriptFile` full-tree `readdirSync` per script (`cli/src/place/extract.js`); intel/index = per-script resolution walks; sync amplification = per-path whole-state rewrite (`saveSyncState`).
- **New findings E-01 Medium** (buildIntelGraph quadratic hang), **E-02 Low** (extractPlace quadratic), **E-03 Low** (buildPlaceIndex quadratic), **E-04 Low** (sync O(n²) state-write bytes). Disposition updates: B-03/A-04 quantified (materialized bytes), A-11 quantified (271B/key), A-06 quantified (stall), B-04 sharpened (path-dependent depth cliffs).
- **Tests:** `cli/test/phase5e.test.js` (5 correctness-at-scale tests, no timing assertions). No `src/` behaviour changes in E. Probe-correction recorded: E11 initially passed a path where index/intel APIs take a model; follow-ups re-measured correctly.

### Files created (E)
- `cli/test/phase5e.test.js` — 5 regression tests.
- `scripts/phase5e-probes.mjs` — preserved E evidence probe.

### Files modified (E)
- `cli/package.json` — 0.23.0 → 0.24.0. `CHANGELOG.md` — 0.24.0 entry. `PHASE5_TEST_REPORT.md`, this file. (No `src/` changes in E.)

## Milestone F — what was done

Integration & End-to-End Testing (0.25.0). Baseline verified exact at start (0.24.0 / 79 paths / CLI 336-1-337 / server 21). Mock/local-integration only — live items remain 4A-OPEN (Supabase/Vercel connectors have no ShipDock surface; nothing live invoked).

- **Probes (preserved, `scripts/phase5f-probes.mjs`, exit 0):** F1 full Session turn over stubbed OpenAI SSE — real tools executed, approval granted, memory journal persisted. F1b approval declined — no file, clean finish. F2/G1 memory continuity — **broken (F-01)**: seeded objective in pre-send prompt, absent from during-send payload (`_memorySection` history guard vs push ordering, `session.js`). F3/G2–G2d provider fallback — genuine after cfg correction: OpenAI dispatched → 429 → announced `(rate_limit)` switch → Gemini completes (earlier zeros = probe cfg missing `openaiBaseUrl`, documented). F4 bridge vs fake-Studio HTTP client — claim/result roundtrip, 401s, 17MiB→`"ERROR: bad json"`. F4b/G3 timeouts — not-connected fast-fail ✓; unclaimed job waits hardcoded 60s ignoring server config (**F-02**, `tools/studio.js:301`). F5 publish vs mock fetchImpl — exact request capture, typed errors, key redaction (incl. echoing upstream), zero-fetch preflights. F6 spawned doctor — exit 0, no leakage; unknown command exit 1. F7/G4 Rojo — extract→rojo build→parse 23→23 instances, source byte-equal.
- **New findings F-01 Medium** (memory injection dead path), **F-02 Low** (bridge timeout hardcoded). Consolidated register: 0 Critical · 2 High · 10 Medium · 19 Low · 9 Info (40 findings).
- **Tests:** `cli/test/phase5f.test.js` (8 tests; F-01/F-02 deliberately not locked in — component-level `_memorySection` guard included). No `src/` behaviour changes in F.

### Files created (F)
- `cli/test/phase5f.test.js` — 8 regression tests.
- `scripts/phase5f-probes.mjs` — preserved F evidence probe.

### Files modified (F)
- `cli/package.json` — 0.24.0 → 0.25.0. `CHANGELOG.md` — 0.25.0 entry. `PHASE5_TEST_REPORT.md`, this file. (No `src/` changes in F.)

## Milestone B — what was done (historical)

Executed the A.4 matrix's B column. Evidence probe `scripts/phase5b-probes.mjs` (B1 symlink sweep across 16 tool paths, B2 shell-injection vectors, B3 parser depth/fuzz, B4 buffering counters, B5 serializer batteries, B6 CLI fuzzing, B7 agent adversarial, B8 corrupt stores/permissions/abort) plus 20 permanent regression tests in `cli/test/adversarial.test.js` pinning safe contracts. No `src/` behaviour changes (fixes consolidate in G); vulnerable behaviours are probe/suite-documented for C/G, not pinned as passing tests. No live tests (mock + local integration only).

Headline results (full register B-01…B-16 in `PHASE5_TEST_REPORT.md` §B.2):
- **A-01 confirmed-expanded**: symlink escape reproduced through project read/write/edit/tree/search, place inspect/read/write/merge, intel, ProfileStore scaffold/audit, sync snapshot, and transactions (write + source-preserving place_script). Lexical `../`/absolute controls hold.
- **A-02 confirmed** with two independent filename vectors (`$(...)` and quote-breakout) against a stub analyzer.
- **A-04 confirmed-measured**: both `url_fetch` implementations generated a full 8 MiB counting-stub body before the 512 KiB cap fired.
- **A-05 confirmed-thresholded**: XML parse RangeError at depth ≥3453 (3452 ok); model walks and both serializers overflow on deep chains.
- **New Medium (B-05)**: XML round-trip silently entity-decodes CDATA script text (`&amp;` in a Luau string becomes `&`); binary exact. Root cause in `textOf()` (`place/xml.js`).
- **New findings**: XML parser accepts truncated/unclosed documents as partial places (B-06); agent loop throws uncaught TypeErrors on malformed provider results (B-07); junk entries in `tasks.json` crash `createTask` while other corrupt shapes silently overwrite (B-08); aborted `project_run` children keep executing side effects after abort (B-09); binary header-count lies parse, inflated chunk lengths throw raw RangeError (B-10); final text unverified + onError passthrough at the agent layer (B-11 → C redaction trace); corrupt txn journals invisible to `listTransactions` (B-14).
- Positives: validation sweep 93/93 typed props enforced (0 leaks); 20 CLI fuzz cases with zero stack traces; 9/9 fixtures second-generation idempotent + script-preserving in both formats; 120-model seeded battery 0/240 failures; binary truncations throw cleanly; NaN explicitly refused by the binary writer.

### Files created (B)
- `cli/test/adversarial.test.js` — 20 regression tests (safe contracts only).
- `scripts/phase5b-probes.mjs` — preserved B evidence probe.

### Files modified (B)
- `cli/package.json` — 0.20.0 → 0.21.0. `CHANGELOG.md` — 0.21.0 entry. `PHASE5_TEST_REPORT.md`, this file. (No `src/` changes in B.)

## Milestone A — what was done (historical)

### Files created (A)
- `PHASE5_PROGRESS.md` (this file), `PHASE5_TEST_REPORT.md` — audit record, findings register, matrix.
- `scripts/phase5a-probes.mjs` — preserved evidence probe (P1–P6; disposable fixtures, fake secrets).

### Files modified (A)
- `cli/package.json` — 0.19.0 → 0.20.0. `CHANGELOG.md` — 0.20.0 entry. (No `src/` or `test/` changes in A.)

## Carried state (unchanged by A)

- Phase 4 complete (B–G shipped 0.14.0–0.19.0); Milestone 4A live items remain OPEN (Studio/bridge/MCP/ProfileStore-live/Open-Cloud-live/local-provider-live/Pro-live) — now tracked as Phase 5 F prerequisites (§F in test report). Phase 5 B is next and needs no external dependencies.
- Known Phase 4 limitations stand (vault has no OS keychain; publish 409 ambiguity; shallow tool-arg validation; naming/trust patterns) — the Phase 5 test report cross-references them where the matrix picks them up.

## Post-G fix round (0.27.0) — the last 10 Lows closed

On user instruction (2026-12-21), the 10 Low findings left open at
0.26.0 were fixed, each reproduced first (failing test) then fixed
minimally with the test passing after; details + measurements in
`PHASE5_TEST_REPORT.md` §G.2 addendum. In short: A-05/B-04 typed
2000-level depth cap + iterative walks; B-06 truncated-XML refusal;
B-07 `runAgent` provider-result shape validation; A-12
`stripTerminalEscapes` at all terminal sinks; A-14 full-command
approval display; B-09 AbortSignal → process-group kill for shell
tools; B-11 provider-error key redaction (adapters + agent path);
D-06 empty-script pack refusal; E-02 one-pass extract file index
(37,600 → ~41 scans at 1600 scripts); E-04 batched sync journal
(62 → 4 writes per 60-op sync). **Register: 0 Critical · 0 High ·
0 Medium · 0 Low · 8 Info open** (accepted/documented). Suites:
CLI 387 pass / 1 skipped / 388; server 26/26. Version 0.27.0;
published to npm as `shipdock-cli` (the old `roforge-cli` name is owned by an unrelated npm account, `mrciv`, and could not be updated past its stale 0.3.25).
4A live gates remain OPEN — nothing here claims them.

## Next-session instructions

1. Read this file, `PHASE5_TEST_REPORT.md` (esp. §G.2 dispositions + post-G addendum + §C.2/§D.2/§E.2/§F.2 registers), `PHASE4_PROGRESS.md`, skim `PHASE3_PROGRESS.md`. Verify baseline: `--version` = `shipdock 0.27.0`; `cd cli && npm test` expecting **387 pass / 1 skipped / 388 total**; `cd server && npm test` expecting **26 pass**. Investigate deviations first. Work through 0.27.0 is committed/pushed per user instruction (2026-12-21); still do not commit further work without explicit instruction.
2. **Phase 5 is complete — there is no Milestone H.** All Critical/High/Medium/Low findings are closed; the only open items are the 8 Info (accepted/documented in §G.2) and the **4A live gate** — Studio sync/bridge-plugin live, ProfileStore-live, publish-live (401/404 + scoped `universe-places:write` key), recovery drills — which needs the user's Studio + throwaway universe/place + scoped credentials; never claim these from mocks. Same rules as always: reproduce → minimal fix → regression test (failing before/passing after) → suites green; never weaken a failing test; mock/local/live labelled honestly.
3. Testing rules (§10): deterministic seeds; minimal failing inputs as fixtures; mock vs local-integration vs live labelled everywhere; never weaken a failing test to go green; ProfileStore Mock never reported as live verification; no production player keys ever.
4. Fixes during D: targeted, minimal, regression-tested only (consolidation in G); no rewrites. Readability (§11) on every line.
5. End of session: update both Phase 5 files (per-finding dispositions: fixed/open + regression-test refs; final register tally), bump version to the final Phase 5 version, Milestone Report + Next Session (Phase 5 complete; 4A live items + any unfixed findings carried explicitly), then **STOP**. There is no Milestone H — do not invent one.
