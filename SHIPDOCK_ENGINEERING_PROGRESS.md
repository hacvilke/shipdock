# ShipDock — Engineering Progress (research-first directive, Roblox contribution track)

Baseline: `0.30.0` @ local `475d4be` (unpushed/unpublished; origin `main` = `7994b58` / 0.29.3).
Baseline rerun this directive: CLI **423 pass / 0 fail / 1 skipped (424)**; working tree clean.
All web sources checked 2026-12-21. Full evidence: `SHIPDOCK_RESEARCH_NOTES.md`.

## Stage tracker

- [x] **Stage 1 — Research + repository audit.** Official provider docs read (OpenAI, Anthropic, Groq, OpenRouter, Gemini); ShipDock adapters/classifier/recovery audited at source; OpenCode/OpenClaw compaction, mstack, pstack, Arena methodology inspected as third-party references. Architecture map + request trace recorded in research notes §E.
- [x] **Stage 2 — Evidence-backed decisions/plan.** Decisions D1–D7 in research notes §F. Smallest-change scope only; non-goals in §G.
- [x] **Stage 3 — Implementation.** Commits `23d825a` (research) + `de04467` (provider correctness). Files: `errors.js` (billing kind, headers input, 402 `limit_source` branch, hint registry, `isBillingLikeBody`), `openai.js` (billing-aware 429 fast path, hints, fixed latent `fetchWithRetry` fetchImpl wiring), `anthropic.js` (system `cache_control`, `countTokens`), `gemini.js` (`countTokens`, hints), `session.js` (hint budgets, one-shot calibration, shrink-before-wait recovery, billing terminal guard, terminal-notice numbers). Also found+fixed during implementation: core passed `fetchImpl` inside request opts where `fetchWithRetry` reads 3rd-arg options — test injection had never worked; production behavior unchanged (both defaults are global fetch).
- [x] **Stage 4 — Integration.** No command/config/data changes; adapter contract extended only with optional `countTokens` (feature-detected via `getAdapter`).
- [x] **Stage 5 — Verification.** New `cli/test/provider_headers.test.js` **14/14**; full CLI suite **437 pass / 0 fail / 1 skipped (438)** vs baseline 424 (no regressions, no weakened tests); server **26/26**; `node --check` clean on all touched files. All provider traffic in tests is mocked from official-doc shapes — no live-provider or live-Studio claims.
- [x] **Stage 6 — Cleanup.** Dead-end check: no duplicated classifier logic (shared `isBillingLikeBody`/`shouldRetryFromHeaders`/`tpmLimitFromHeaders`); recovery compress/truncate rung extracted to `_shrinkHistoryOnce` (single implementation, two callers). Temp patch scripts live in `/tmp`, not the repo.
- [x] **Stage 7 — Final review / limitations.** Local release `0.31.0` prepared (version + CHANGELOG). Pushed to origin `main` and published to npm (`shipdock-cli@0.31.0`, dist-tag `latest`) on 2026-12-21 using user-supplied fresh credentials via temp helpers deleted after use (revocation of the pasted tokens advised). Limitations carried forward unchanged: built-in ZSTD path unexecuted on Node 20 sandbox (feature-gated, verify via `shipdock doctor` on Node ≥22.15); A-17 live-Studio gate still open — nothing live was validated under this directive.

## Findings that drive the work (one line each; details in research notes)

1. [OFFICIAL] OpenAI/Groq expose TPM ceilings via response headers; ShipDock learns them only after a 413 failure. → D1
2. [OFFICIAL] `x-should-retry: false` = stop retrying even with a delay; hard spend limits return 429. ShipDock retries all 429s today. → D2
3. [OFFICIAL] OpenRouter 402 must branch on `error.metadata.limit_source`. ShipDock doesn't handle 402. → D3
4. [THIRD-PARTY] OpenClaw documents the exact Groq-413 "impossible request" boundary ShipDock users hit; show numbers, don't resend unchanged. → D4
5. [SOURCE] Anthropic adapter sends system as plain string — no prompt-cache breakpoint. → D5
6. [OFFICIAL] Anthropic + Gemini publish token-count endpoints; ShipDock's chars/4 is the documented approximation. Calibrate once per session at the decision boundary. → D6
7. User-required docs: CONTRIBUTING.md (checks before PR) + SHIPDOCK_EXPLAINED.md. → D7

## Planned changes (Stage 3)

| File | Change |
|---|---|
| `cli/src/providers/errors.js` | `billing` kind; `classifyHttpError` gains `headers` input (retry-after-ms, x-should-retry, limit hints); billing/spend body-code detection; OpenRouter 402 `limit_source` branch; hint registry (`noteRateHints`/`rateHintsFor`) |
| `cli/src/providers/openai.js` | Pass `headers` to classifier at all sites; record hints on success responses |
| `cli/src/providers/anthropic.js` | Pass `headers`; record hints; `cache_control` on system block; `countTokens` |
| `cli/src/providers/gemini.js` | Pass `headers`; record hints; `countTokens` |
| `cli/src/session.js` | Budget precedence incl. header hints; calibration call (once/session, ≥80% boundary); recovery: reductions before waits for TPM/too_large, immediate terminal on billing/`shouldRetry:false`, numbers in terminal notice |
| `cli/test/provider_headers.test.js` | New targeted tests for the above (mock fetch/headers only — no live claims) |
| `CONTRIBUTING.md`, `SHIPDOCK_EXPLAINED.md`, `cli/src/skills/SOURCES.md` | D7 documentation deliverables |

## Tests

- Baseline (pre-change): CLI 423/0/1 (424) — recorded above.
- Stage 4 tests already cover: TPM 413 learning, wait-then-retry when nothing can shrink, compress-then-succeed, unload-then-retry, bounded persistence, pre-send fit. New tests must not weaken these; D4 inserts only no-op-when-empty rungs ahead of the wait.
- Post-change: targeted suites + full CLI suite + server suite (26) + `node --check` on touched files.

## Known limitations carried in (not caused by this directive)

- Built-in ZSTD path (Node ≥22.15) is feature-gated and unexecuted on this sandbox's Node 20; CLI fallback fully tested. Verify via `shipdock doctor` on a modern Node at first opportunity.
- A-17 live-Studio gate remains **open**: no live Studio sync/bridge/ProfileStore validation has been performed; mocks are never presented as live verification.
- 0.30.0 is committed locally only; push/publish waits for the user's fresh PAT.
