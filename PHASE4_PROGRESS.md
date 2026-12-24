# ShipDock Phase 4 — Progress / Resume File

Last updated: 2026-12-21 (end of Phase 4 Milestone G session)
Version: **0.19.0** (`cli/package.json`; `shipdock --version` → `shipdock 0.19.0`)
Repository: `/home/user/roforge` — **all Phase 1–4 work still UNCOMMITTED** (68 paths in `git status --porcelain`: 31 modified tracked + untracked new files/dirs; no commit without explicit instruction). Phase 3 record: `PHASE3_PROGRESS.md`.

## Milestone status — PHASE 4 COMPLETE (except A's live items)

| Milestone | Status |
|---|---|
| A — Phase 3 Live Integration Verification | ⚠️ EXECUTED TO ENVIRONMENT LIMITS — live items **BLOCKED/OPEN**, not passed |
| B — Universal AI Provider Architecture | ✅ complete (0.14.0) |
| C — Intelligent Context & Token Management | ✅ complete (0.15.0) |
| D — Advanced AI Tool Execution Engine | ✅ complete (0.16.0) |
| E — Secure Credential & Account Management | ✅ complete (0.17.0) |
| F — Roblox Open Cloud & Automated Publishing | ✅ complete (0.18.0) |
| G — Developer Experience, Code Quality & Production Integration | ✅ complete (0.19.0) — this session |

**The Phase 4 series (A–G) is complete.** The only open items in the entire series are Milestone A's live-environment checks, which require user-supplied Roblox Studio + scoped throwaway credentials (checklist below). There is no Milestone H queued — the next direction is the user's call; do not invent one.

## Verified state at end of G (actual outputs, this session)

- `cd cli && npm test` → **291 pass / 1 skipped / 0 fail (292 total)**, identical across four consecutive runs (two at 0.18.0 pre-bump, two at 0.19.0). Deterministic since the scaffold phantom-skip fix (below). The 1 skip is the scaffold `luau-compile` test (`t.skip()` — binary absent in this env), now counted stably.
- `cd server && npm test` → **21 pass / 0 fail**.
- `node cli/bin/roforge.js --version` → `shipdock 0.19.0`.
- Startup profile (3 runs each, medians, this sandbox): `--version` ~115ms, `--help` ~125ms, `tools` ~210ms, `doctor` ~170ms — Node process startup dominates; no pathology found, no restructure made.
- `npm pack --dry-run` (cli/): 81 files, includes `bin/roforge.js` + all Phase 4 modules, no warnings. `--help` verified to name all 25 switch commands. Zero TODO/FIXME/HACK markers in `src/` + `bin/`.
- **No live calls of any kind in G** (no provider, Roblox, or network calls; audits were local reads + mocked suites).

## Milestone G — what was delivered (audit sweep, no behaviour changes)

### Test hygiene: deterministic counts
- `cli/test/scaffold.test.js`: the luau-compile test used `test.skip?.call?.(null)` when the binary was absent, which registered a phantom extra test nondeterministically (suite totals flapped ±1 between runs — diagnosed in F, fixed in G). Now uses the proper context API: `test(..., (t) => { ... t.skip("luau-compile not found — syntax check skipped") ... })`. Scaffold reports a stable 3 tests (2 pass, 1 skip); full-suite totals are identical run-to-run.

### Packaging bug: .gitignore
- The bare `bin/` pattern also ignored NEW files under `cli/bin/` (the shipped entry point's directory) — verified with `git check-ignore`. Intent was the repo-root `bin/` (luau-compile candidate dir): changed to `/bin/` (verified: `cli/bin/newfile.js` no longer ignored, `bin/foo` still is). Added `.shipdock/` (project-local memory/tasks/backups/sync state should never be committed).

### Dead code (evidence-based removal)
- Two-pass reference scan (own-file + cross-file + tests): 52 exported names had zero external references; refined scan found **13 truly dead** (only their own declaration mentions them): `CONFIG_DIR`, `listTaskSummaries`, `fetchJson`+`HttpError` (providers use `errors.js` taxonomy instead), `detectPlaceFormat`, `deleteProp`, `getProp`, `findAll`, `diffForests` (plus its now-orphaned cascade `fingerprint`/`stableValue`/`ancestorChanged`), `listToolNames`, `MOVE_UP`. All removed; full suites green after. The other 42 internal-only exports were KEPT — they are used in-file as module API, not dead code; unexporting would be churn without benefit.

### Docs accuracy (against the actual CLI surface)
- `docs/CLI.md`: login row now describes the credential vault (was: plaintext `~/.roforge/config.json`, pre-4E and missing local/compatible); added `credentials`, `demo`, `scaffold` command rows (were undocumented); provider table gained `local` + `compatible` rows and the current OpenRouter free model (`nvidia/nemotron-3-super-120b-a12b:free`, matching `config.js`); build row gained `[--compress …]`; dropped the stale "(0.4.0)" heading pin.
- `README.md`: publish quick-start now notes vault/env key + LIVE confirmation/`--yes`; command list gained `credentials`/`doctor`; providers-dir and test-suite lines corrected (7 providers; suite described without a rotting hard-coded count); Status section's "94 tests"/"5 providers" claims updated to current reality.
- `docs/SECURITY.md`: new "Key custody details (CLI)" section (vault modes, precedence, migrate, redaction) alongside the existing plugin/server model; the server roadmap's separate per-user DEK vault item is unchanged.
- Spot-verified clean: no stale numeric tool-count claims in docs; `docs/SHIPDOCK.md` Phase 4 paragraphs current through F (+G added at close-out); `ARCHITECTURE.md` has no stale numeric claims.

### Files modified (G)
- `cli/test/scaffold.test.js` — `t.skip()` fix. `.gitignore` — `/bin/` + `.shipdock/`.
- `cli/src/config.js` (CONFIG_DIR), `cli/src/tasks.js` (listTaskSummaries), `cli/src/util.js` (fetchJson/HttpError), `cli/src/place/build.js` (detectPlaceFormat), `cli/src/place/model.js` (deleteProp/getProp/findAll/diffForests+fingerprint/stableValue/ancestorChanged), `cli/src/tools/index.js` (listToolNames), `cli/src/tui/ansi.js` (MOVE_UP) — dead-code removals.
- `docs/CLI.md`, `README.md`, `docs/SECURITY.md`, `docs/SHIPDOCK.md` (G paragraph), `CHANGELOG.md` (0.19.0), `cli/package.json` (0.18.0 → 0.19.0), `PHASE4_PROGRESS.md` (this file). **No files created in G.**

## Milestones B–F — carried summaries (unchanged by G)

- **B (0.14.0)** Universal provider architecture: `cli/src/providers/` — `errors.js` taxonomy (abort/bad_request never fall back), routing (explicit ref > taskModels > auto free-first > fallbacks; local/compatible explicit-only, never auto-picked), compat core for openai/groq/openrouter/local/compatible, anthropic/gemini adapters, discovery persisting provider-reported context windows. Session no-key contracts preserved (explicit provider w/o key → adapter + friendly error; auto + no keys → null).
- **C (0.15.0)** Context & token management: `context.js` (labelled chars/4 estimation, image placeholder, evidence-preserving whole-turn compression — window-aware 60% else legacy 6-turn/48k, digest preserves ERRORs/objectives/tools/notes, error-aware truncation keeping ≤5 tail ERROR lines, usage report separating actuals from estimates), `memory.js` bounded journal (fresh sessions only), `context_dashboard` + `memory_recall` tools, `intel_context budgetTokens`.
- **D (0.16.0)** Tool execution engine: `toolrun.js` — schema validation, read/write/destructive risk (destructive always confirms even under yolo; headless fails closed), 120s timeouts, read-only transient retries, safe parallel read batches (forge_* never parallel by default), per-turn caps, cancellation. Conversation semantics (decline strings, repeat guard) preserved.
- **E (0.17.0)** Secure credential vault: `credentials.js` — namespaces ai/roblox/generic; plain 0600 (labelled PLAINTEXT) or scrypt+AES-256-GCM encrypted (passphrase via `SHIPDOCK_VAULT_PASSPHRASE`/prompt, no fallback secret); env > vault > legacy resolution with `key: env|vault|config` provenance; `credentials` CLI (list/set/remove/encrypt/decrypt/migrate with config scrubbing); login→vault. Agent tools have no vault access.
- **F (0.18.0)** Open Cloud publishing: `publish.js` rework — local validation (extension/existence/empty/**10 MiB documented limit**/full parse; ZSTD uploads as-is with warning; unsupported-class warnings), typed credential-free HTTP errors (400/401/403/404/409/500; key redacted even from server echoes), success only on numeric `versionNumber`, 300s timeout; CLI requires typed confirmation or `--yes` for LIVE, `--saved` stages privately.

## Milestone A — carried state (the ONLY open Phase 4 items)

A remains **OPEN** on live items. Closing checklist (execute only with user-supplied Studio + throwaway universe/place + scoped `universe-places:write` key; record evidence honestly; Mock results are never live passes):
1. ProfileStore live load/save/steal/outage on throwaway DataStore keys (`MockInStudio=false` config on real servers), Mock results kept separate.
2. Studio sync round-trip in running Studio + conflict-refusal + `studio_sync_recover`; bridge `forge_run/read/write` incl. the >20000-char read guard.
3. Open Cloud publish Saved→Published against the real API + negatives (401 bad scope, 404 wrong ids, 409 wrong universe).
4. Live recovery drills: kill Studio mid-sync, revoke key mid-publish, DataStore throttling behaviour.
Docs-verified contracts standing behind these: publish endpoint/errors/size-limit/content exclusions (re-verified in F), ProfileStore API (3F), sync/transaction journals (3C/3D, mock-verified).

## Security decisions (Phase 4, cumulative — final)

- Credentials: env > vault (plain 0600 labelled PLAINTEXT, or scrypt+AES-256-GCM; no default passphrase, no silent downgrade) > legacy config; values never in prompts/logs/listings/errors/tool results; agent tools have no vault access; publish errors redact the key by construction.
- Publishing: explicit authorization always (tool destructive prompt even under yolo, CLI typed confirmation or `--yes` for LIVE, `--saved` never live); success only on Roblox-confirmed `versionNumber`; timeouts reported as possibly-landed, never auto-retried.
- Destructive execution: always confirms; headless fails closed; mutations never auto-retry. Estimates never masquerade as actuals. Mock only in tests. Session locking ≠ encryption/anti-cheat.

## Provider compatibility (final Phase 4 notes)

- 7 providers via the B contract (`chatStream/listModels/CAPABILITIES/renderHistory/renderTools`); routing explicit ref > taskModels > auto (free-first) > fallbacks, switches announced; local/compatible explicit-only; context windows only from config/env/discovery cache (never invented); `describeProvider.keySource` (E) surfaces credential provenance without values. No live calls were made in any Phase 4 milestone's verification (no credentials/local servers in env).

## Known limitations / decisions to remember (final, cumulative highlights)

- A's live items are the only unfinished Phase 4 work (above). Everything else is mock/suite-verified.
- **Git state:** 68 porcelain paths, ALL uncommitted across Phases 1–4 (31 modified tracked files + untracked Phase 1–4 additions). Nothing may be committed without explicit user instruction. Note `cli/dist/*.rbxm` + `studio-bridge/dist/*.rbxm` are modified tracked binaries from earlier phases.
- Vault: no OS keychain (env/prompt unlock only; chat doesn't prompt-unlock at startup); plain mode is plaintext until encrypted; passphrase loss = vault loss (by design). `login` scrubs only the top-level legacy field — `credentials migrate` handles nested copies.
- Publishing: 409 ambiguity handled by stating both causes; 10 MiB limit is a single constant (`PUBLISH_SIZE_LIMIT_BYTES`) from the official OpenAPI extension — re-check if Roblox changes it; ZSTD binaries publish unvalidated by design.
- Context (C): chars/4 estimation (labelled), task-kind routing still session-level, memory classification heuristic, dashboard actuals in-session only, tasks.json remains plan system of record.
- Tool engine (D): shallow schema validation, pattern-based risk/readOnly trust boundaries, timeouts are races not kills (zombie tools), parallel-batch cap counting semantics documented in `toolrun.js` header.
- Binaries/fixtures carry-overs from Phase 3 stand (see `PHASE3_PROGRESS.md`): LZ4 native ± zstd-CLI decode, fixture set, vendored ProfileStore (SHA-pinned, DO NOT EDIT), Rojo dropping certain `$properties` (documented traps).
- Environment: `/tmp` ephemeral between sessions; Luau 0.751 + Rojo 7.8.1 at `~/.local/bin/` (snapshot-excluded); system `zstd`.

## Next-session instructions

1. **Phase 4 is complete.** Read this file and `PHASE3_PROGRESS.md`. Verify baseline: `cd cli && npm test` expecting **291 pass / 1 skipped / 0 fail (292 total)**; `cd server && npm test` expecting **21 pass**; `node cli/bin/roforge.js --version` expecting `shipdock 0.19.0`. Investigate deviations before proceeding. Confirm all work uncommitted; **do not commit without explicit instruction**.
2. **Do not invent a Milestone H.** The next direction is the user's call. If the user supplies Studio + scoped throwaway credentials, Milestone A's live checklist (above) is the highest-value queued work.
3. Standing rules for any future work: one milestone-sized slice per session unless the user says otherwise; preserve Phase 1–4G functionality and CLI compatibility (`roforge` alias, legacy config/env, vault precedence, publish authorization); readability (§10/§11) on every line; mock/fake only in tests; never expose credentials; never invent counts/pricing/capabilities/endpoints; never report unexecuted tests as passing; small tested changes over rewrites; no unnecessary dependencies.
4. End of any future session: run actual tests, update this file (or its successor) with actual results + remaining work, bump version appropriately, report, and **STOP** for the user's CONTINUE.
