# ShipDock Phase 3 — Progress / Resume File

Last updated: 2026-12-21 (end of Phase 3 Milestone G session)
Version: **0.12.0** (`cli/package.json`; `shipdock --version` → `shipdock 0.12.0`)
Repository: `/home/user/roforge` — **all Phase 1–3 work still UNCOMMITTED** (42 files in `git status`, 39 commits; no commit without explicit instruction).

## Milestone status — PHASE 3 COMPLETE

| Milestone | Status |
|---|---|
| A — Native Binary Serializer Foundation | ✅ complete (0.6.0) |
| B — Serializer Completeness | ✅ complete (0.7.0) |
| C — Autonomous Multi-File AI Agent | ✅ complete (0.8.0) |
| D — Studio Synchronization | ✅ complete (0.9.0) |
| E — Advanced Project Intelligence | ✅ complete (0.10.0) |
| F — ProfileStore Integration | ✅ complete (0.11.0) |
| G — Production Verification | ✅ complete (0.12.0) — this session |

**Phase 3 (A–G) is COMPLETE. There is no queued milestone.** Do not start new work without explicit user direction; then verify G (below) first.

## Verified state at end of G (actual outputs, this session)

- `cd cli && npm test` → **235 pass / 1 skipped / 0 fail** (236 total; F-end was 234/1/235; +1 G regression test). Phase 2 baseline (0.5.0) was 185/1 — Phase 3 net **+50 executed passes**.
- `cd server && npm test` → **21 pass / 0 fail**.
- `node cli/bin/roforge.js --version` → `shipdock 0.12.0`.
- The 1 skipped test is isolated and understood: `test/scaffold.test.js` obby `luau-compile` syntax check (`test.skip?.call?.(null)` when no `luau-compile` binary exists in repo `bin/`). Every tool-guarded oracle/spec test (Rojo, zstd, Luau) EXECUTED this session — per-file skip counts: scaffold.test.js 1, all other 23 test files 0.
- Perf probe `node scripts/phase3-perf.mjs` → all 7 fixtures parse/build/reparse with instance counts preserved; worst parse 4.7ms (rich.rbxl), worst lz4 build 6.4ms, `buildPlaceIndex(game2)` 6.8ms, `buildIntelGraph(game2)` 8.4ms (Node v20.20.2, linux/x64, 2 cores). Fixtures are small — regression baselines, not scale claims.
- CLI E2E smoke (scratch project, game2.rbxl): inspect (23 inst · 8 scripts · 4 remotes) → extract (8 script files) → build native `.rbxlx` + Rojo `.rbxl` → diff clean (`instances 23→23 · remotes 4→4 · warnings 7→7 · no script changes`); `txn list` / `sync status` empty-state messages correct; `doctor` honest (no AI provider, Studio MCP unreachable, publish not configured).

## Milestone G — what was delivered

Theme: production verification of A–F as one system — full suites vs the Phase 2 baseline, recovery drills, performance baselines, CLI end-to-end smoke — plus fixing the one real defect the smoke caught. No new features.

### Defect found by smoke + fixed (real bug, regression-tested)
**Packed script sources silently dropped on binary→XML builds.** `packWorkdir` stamps `Source` recs with tag `ProtectedString` (correct for binary writer, which maps it to 0x01, and for XML models), but `binaryValueToXml` (`cli/src/place/build.js`) only handled `String`/`SharedString` — so `xmlShapedCopy` dropped every packed Source when building `.rbxlx` from a binary base (sources written empty; file 3,861B vs 6,721B fixture). The Rojo `.rbxl` path masked it (Rojo reads files itself); the XML-fixture extract→pack test also masked it (XML models skip `xmlShapedCopy`). The build's round-trip verify DID flag differing sources — safety net worked, conversion didn't.
**Fix:** added `case "ProtectedString"` to `binaryValueToXml` (conversion-boundary fix; protects any ProtectedString-tagged rec, incl. extract meta fallback). **Verified after fix:** dir→`.rbxlx` native build ✓ verified + diff clean; packed model→native `.rbxl` (shipdock-binary-lz4) ✓ 0 empty sources; place→place and model-level paths unchanged ✓. **Regression test** in `cli/test/place.test.js`: binary-base (game2.rbxl) extract→pack→native `.rbxlx` preserves all 8 script sources byte-for-byte.

### Verification performed (actual results)
- Full CLI suite 235/1/236, server 21/0, `test/profilestore.test.js` 7/7 (Luau spec 26/26 executed under Luau 0.751, not skipped).
- Per-file skip audit (above): the only skip in 236 tests is the scaffold `luau-compile` check.
- Recovery drills all green in-suite: transaction rollback + crash recovery (C), sync roll-forward (D), ProfileStore outage fail-closed + two-server takeover (F), task verify gates.
- Perf baselines via new `scripts/phase3-perf.mjs` (report-only, re-runnable; numbers above).
- CLI E2E smoke incl. alias check (`roforge`/`shipdock` same binary, 0.12.0), empty-project journal messages, honest `doctor`.

### Files created (G)
- `scripts/phase3-perf.mjs` — re-runnable perf sanity probe.

### Files modified (G)
- `cli/src/place/build.js` — `binaryValueToXml`: `ProtectedString` case (+ comment).
- `cli/test/place.test.js` — +1 regression test (binary-base pack→XML).
- `cli/package.json` — 0.11.0 → 0.12.0. `CHANGELOG.md` — 0.12.0 entry. `docs/SHIPDOCK.md` — Phase 3G paragraph.
- `PHASE3_PROGRESS.md` — this file.

## Still unverified live (explicit — needs real Studio + credentials)

No live pass was possible in this environment (no Studio binary; `shipdock doctor`: Studio MCP unreachable, Open Cloud publish not configured, no credentials present). The following remain **Mock/fake/harness-verified only** and are NOT claimed live:
- ProfileStore against real DataStores (live load/save, cross-server steal, throttling, `DataStoreState` behaviour under real outages).
- Studio sync (D) round-trip + bridge plugin `forge_*` tools against a running Studio.
- Open Cloud publish.
Known minor gap (documented, not hidden): scaffold obby syntax-check test skips without a `luau-compile` binary; converting it needs luau-analyze-class tooling.

## Earlier milestones (condensed — detail in CHANGELOG.md)

- **A (0.6.0)** native binary writer (LZ4/none/zstd, deep-equal round-trips). **B (0.7.0)** CFrame/Content/ACM/Bytecode/UniqueId fidelity. **C (0.8.0)** transactional multi-file ops (journal/backups/rollback). **D (0.9.0)** Studio script-source sync (three-way, journaled, roll-forward). **E (0.10.0)** project intelligence (`intel_*`; static evidence+confidence only). **F (0.11.0)** ProfileStore integration (vendored pin `45c9847…`/SHA-256 `ad437372…c95f`, fail-closed glue, 26-check spec, scaffold/audit tools). Baselines: P2-end CLI 185/1/186; A 193/1/194; B 201/1/202; C 210/1/211; D 218/1/219; E 227/1/228; F 234/1/235; **G 235/1/236**. Server 21/0 throughout.
- Standing facts: Luau 0.751 + Rojo 7.8.1 at `~/.local/bin/` (snapshot-excluded — reinstall if missing; tests skip-guard honestly without them); system `zstd` CLI; `/tmp` ephemeral — keep artifacts in-repo (`scripts/phase3-perf.mjs` is the G example).

## Next-session instructions

**Phase 3 is complete; there is no queued milestone.** If the user directs new work:
1. Read this file fully. Verify actual state first: `cd cli && npm test` expecting **235 pass / 1 skipped / 0 fail** (236 total; the 1 skip is the scaffold `luau-compile` check — see above); `cd server && npm test` expecting **21 pass**; `node cli/bin/roforge.js --version` expecting `shipdock 0.12.0`. Investigate any deviation before proceeding.
2. Confirm `git status` shows all work uncommitted (expect ~42 paths). **Do not commit unless explicitly instructed.**
3. Likely first directions a user might give: (a) commit Phase 1–3; (b) the live-verification pass (ProfileStore real DataStores, Studio sync round-trip, publish) — requires a real Studio + Roblox credentials, do it with throwaway keys only and report honestly; (c) Phase 4 scoping. Whatever the direction, preserve backward compatibility (`roforge` alias, legacy config/env), never fake implementations or report unexecuted tests as passing, and keep standing data-protection constraints: Mock only in automated tests (never live keys), never trust client-submitted currency/inventory/purchase data, never expose DataStore credentials to clients, session locking ≠ encryption/anti-exploit.
4. End of any session: update this file (version, status, files, actual test results, known issues, next instructions), bump version appropriately, Session Report + Next Session Instructions, then STOP.
