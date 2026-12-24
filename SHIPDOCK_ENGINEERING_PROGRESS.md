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

## Addendum 2026-12-21 — Terminal rendering regression fix (post-0.31.0)

Reported from live terminal output: raw `|---|` Markdown tables at
uncontrolled widths, raw `###` headings, lines overflowing the terminal.
Reproduced with the reported content shape through each output pipeline
before fixing.

Root causes found:

1. One-shot `shipdock chat` wrote model text raw (no MarkdownStream) —
   every table/heading leaked verbatim. (The interactive TUI path's core
   table buffering was verified correct under whole/char-by-char/
   every-split-position streaming.)
2. Headings intentionally printed their raw `#` markers.
3. Italic `*text*` had no renderer (literal asterisks).
4. LiveRegion `wrapSegments` measured string length (UTF-16 units), so
   CJK/emoji/wide chars could overflow the terminal width.
5. Non-live TUI segment reset discarded the MarkdownStream buffer,
   losing tables interrupted by tool calls (continuation rows went raw).

Fixes (no new deps, no framework change, existing renderer reused):

- `bin/shipdock.js`: one-shot chat streams through MarkdownStream
  (push/finish + onAssistantDone flush, post-send safety flush).
- `markdown.js`: headings render bold without `#`; italic segments
  (new `ATTR.ITALIC` = SGR 3); optional fixed table width (tests);
  `_plainCell` strips italic markers.
- `frame.js`: visible-width math moved here (`cpWidth`, `visibleWidth`,
  `takeVisible`, `sliceVisible`); `wrapSegments` measures visible width
  and slices by visible columns. `table.js` imports + re-exports these,
  so existing import paths (report.js, tests) are unchanged.
- `tui.js`: `_resetSegment` flushes buffered lines in non-live mode
  instead of discarding them.
- `session.js`: researched-facts prompt rule (confident attributions
  only, the rest marked Unverified, web sources cited, no invented
  achievements/ownership/dates/quotes), fitted to the existing
  7,800-char prompt budget by trimming 416 chars of prompt verbosity
  elsewhere — the budget guard test is unchanged and passing.
- `demo/e2e-demo.mjs`: pre-existing stale `bin/roforge.js` path fixed to
  `bin/shipdock.js`; demo now passes and exercises the chat renderer.
- `test/tui.test.js`: heading assertion updated to the new
  no-raw-markers spec (tightened, not weakened).

Verification (actual results):

- New `cli/test/rendering_regression.test.js`: 11/11 — widths
  60/80/100/120, long cells, 8-column tables, Unicode/emoji, ANSI cells,
  stream splits at every position, interrupted stream, headings/lists/
  italic/code/rules, wrapSegments CJK/emoji, TUI non-live integration,
  segment-reset flush, prompt rule.
- Full CLI suite: **448 pass / 0 fail / 1 skipped (449)**. Server:
  **26/26**. E2E demo: OK.
- Release 0.31.1 prepared from this tree (see CHANGELOG); pushed to
  origin `main` and published to npm (`shipdock-cli@0.31.1`,
  dist-tag `latest` verified) on 2026-12-21, credentials via temp
  helpers deleted after use.

---

## Addendum 2026-12-21 — Critical AI Request Pipeline & Tool Discovery Reliability Audit (0.31.2)

Trigger: a live terminal log on 0.31.1 in which a successful "hello"
retry's greeting was redisplayed as the answer to the next request
("show me a table of well known roblox devs from the web"), after a
cascade of `tool_search` → token-limit failures. Targeted reliability
fix, no architecture rewrite, no new dependencies.

### Root causes (traced end-to-end, reproduced with mocks before fixing)

1. **Stale answer = TUI segment lifecycle, not history.** Session
   history was verified clean by reproduction (user/assistant/tool
   pairing intact across failed and retried turns; `runAgent` appends
   an assistant message only on a no-tool-call success). Two display
   bugs combined: (a) `_runTurn` called `_startSpinner()` — which
   refreshes the live region immediately — *before* `_resetSegment()`,
   painting the previous turn's still-buffered segment into the new
   turn's live region; (b) `_liveCommit()` rendered `_segLines` but
   never cleared them, so a recovery retry re-rendered the failed
   attempt's partial segment above the real answer (reproduced:
   partial text appeared twice), and a fast-failing next turn
   committed the stale paint permanently.
2. **False 413s: blind `maxTokens`.** `cfg.maxTokens` defaulted to
   8000 and was sent verbatim. On an 8K-TPM Groq route the provider
   counts input + `max_completion_tokens` against the cap, so any
   real input (system prompt + core tools + history ≈ 3.7K in the
   incident) 413'd before generating a token — then unloading tools
   could never fix it, because the 8000 allowance alone consumed the
   whole bucket. Pre-send budget fit already estimated
   system+tools+history correctly; the outbound allowance simply
   never used that headroom.
3. **Blunt recovery rung.** The first shrink rung unloaded *every*
   searched tool after one failure, including tools loaded in earlier
   turns, and the wait warning claimed "Nothing was discarded" even
   after rungs had modified the request.
4. **Discovery bloat.** `tool_search` loaded up to 5 (max 8) deferred
   schemas by loose keyword score (a web-list question loaded five
   Roblox Studio tools) and returned each full JSON schema in the
   tool result — billed twice, since the same schemas ride in the
   next request's tool definitions. `web_search` is a *deferred*
   tool, so the fix is relevance ordering/capping, not core-constant
   changes.

Also: Groq TPM was labelled "output tokens/minute" in the
OpenAI-compatible 429 path. Per Groq's official rate-limit docs TPM
is a combined input+output cap (cached tokens excluded); the label
sent users looking for an output problem that doesn't exist.

### Research consulted (official docs; engineering references only)

- Groq rate limits (console.groq.com/docs/rate-limits, fetched this
  audit): RPM/RPD/TPM/TPD (+ITPM/OTPM for some orgs), org-level;
  headers `x-ratelimit-limit-tokens` = TPM ceiling,
  `x-ratelimit-reset-tokens`, `retry-after` on 429 only; cached
  tokens do not count toward Groq limits (provider-specific — Gemini
  counts them; budget estimates here stay gross/conservative and
  never assume cached tokens are free). Oversized single request →
  413 naming limit/requested; no bucket waiting admits a request
  larger than the cap itself.
- OpenAI rate-limit/error docs, Anthropic error docs, OpenRouter
  error docs (fetched in the 0.31.0 research pass, recorded in
  SHIPDOCK_RESEARCH_NOTES.md): independent RPM/TPM buckets,
  `x-should-retry: false` terminal signal, billing-class 429s,
  mid-stream errors — already handled by the 0.31.0 classifier;
  this audit reuses those mechanisms unchanged.
- OpenCode compaction docs and OpenClaw compaction docs [third-party
  engineering references]: checkpoint + recent-verbatim compaction,
  overflow compact-once/retry-once, and OpenClaw's documented Groq
  413 boundary (single request over the per-request ceiling cannot
  be admitted — explain instead of retrying). ShipDock's existing
  digest-preserving compression + bounded rung ladder already
  follows this shape; no new token subsystem was added.

### Fixes (files changed)

- `cli/src/tui/tui.js`: `_runTurn` resets the segment *before*
  starting the spinner; `_liveCommit` clears `_segLines` once the
  segment is rendered (both live and early-return paths), so retries
  and later turns start from an empty segment. No renderer changes.
- `cli/src/agent.js`: new `effectiveMaxTokens()` — caps the outbound
  allowance to the resolved basis (`contextWindowFor`: session
  budget incl. learned TPM cap, explicit tokenBudget, rate hints, or
  context window) minus calibrated input estimate (system + history
  + tool definitions), floored at 256; synthesizes the 8000 default
  when `maxTokens` is unset but a basis is known; unchanged when no
  basis is known. Tools resolver is now evaluated once per iteration
  and reused for the estimate and the request.
- `cli/src/session.js`: recovery's first shrink rung unloads only
  tools loaded during the failing turn (announced by name, earlier
  tools explicitly kept); the unload-all rung remains as the next
  rung when nothing was loaded this turn (preserves the 0.31.0
  payload-413 recovery contract). Wait warning no longer claims
  "Nothing was discarded" after reductions; the still-failing
  explanation distinguishes TPM (input + output combined) and says a
  request larger than the cap cannot be admitted by waiting.
  Identical provider errors are printed once per turn (later attempts
  are narrated by the recovery warnings). A rate-limit wait now always
  earns its retry while attempts remain (`rateWaits <= 2 && attempt < 2`):
  live Groq runs showed the previous `attempt === 0` condition giving up
  exactly when the unload rung had run first and waiting was the only
  remaining remedy — per-minute buckets refill continuously and a single
  retry-after can undershoot while earlier tokens age out. `searchTools` now:
  segment-exact name matches (e.g. "web"→`web_search`,
  "roblox"→`roblox_*`) sort first and cap the load at 3; results
  carry compact `name(arg?: type, …)` signatures instead of full
  JSON schemas. `_fitToBudget` (pre-send, announced) is unchanged
  except calibration is now also handed to the agent loop via
  `cfg._tokenCalibration`.
- `cli/src/providers/openai.js`: 429 TPM wording corrected to
  "tokens/minute (input + output combined)" with accurate guidance;
  subkind mapping updated to match. No classification changes.
- `cli/test/providers.test.js`: the 429 wording assertion updated to
  the corrected label (+ subkind assert). Diagnosis worth recording:
  the old assertion's failure initially looked like a process hang —
  the test's `server.close()` sits after the assertion, so a throw
  leaves the mock server listening and the suite never exits. Bisect
  by file isolated it to openai.js; all other suites/files unaffected.

### Regression tests (actual results)

- New `cli/test/pipeline_reliability.test.js`: **11/11** — TUI retry
  replay gone (partial renders once); cross-turn stale greeting gone
  (previous answer count stays 1 through a fast-failing next turn);
  `maxTokens` fitted to budget headroom (with floor, no-basis
  passthrough, unset-default synthesis); recovery unloads only
  turn-loaded tools while an earlier-turn tool survives; web query
  loads `web_search` (≤3 tools, compact signatures, no
  `"properties"` schema blob); roblox lookup loads
  `roblox_user_lookup`; incident-style query capped at 3;
  consecutive-turn response integrity (no substitution/duplication);
  identical provider errors printed once across attempts; Groq TPM
  429 wording/subkind via mock fetch. All mocked — no live-provider
  claims.
- Existing suites: context_budget, payload_budget,
  provider_headers, tui, tui-live, agent, adversarial — all pass
  (the pre-existing payload-413 unload test still passes via the
  blunter rung; pre-send fit test unchanged).
- Full CLI suite: **458 pass / 0 fail / 1 skipped (459)**. Server:
  **26/26**. Offline e2e demo: OK.

### Remaining limitations (honest)

- **Live Groq smoke test run 2026-12-21** (key via env only; route
  `groq:openai/gpt-oss-120b`, free-tier 8K TPM): greeting turn PASS;
  unrelated follow-up PASS ("capital of France is Paris", no stale
  content, itself recovered through a TPM wait). The web-table turn
  demonstrated every mechanism live — relevant deferred discovery
  (`web_search`/`project_search`, and on another run the three
  `roblox_*` lookups, ≤3 loaded), searched tools executed, TPM cap
  learned from headers, surgical unload announced by name, waits
  honoring provider retry-after, intact history — but did not produce
  final table text within bounded recovery on this route: baseline
  input (system + core tools) is ~4.8K tokens, so a two-iteration
  tool turn needs ~9–10K tokens inside one TPM minute against an 8K
  cap (and on runs that completed, the reasoning model spent the
  fitted allowance without emitting content). That is route capacity,
  not pipeline behavior — the table flow itself is verified by the
  mocked regression suite. A higher-TPM route (or leaner input) is
  required to complete such a turn live in one minute.
- Observation (pre-existing, not changed here): with an empty config,
  Groq routing falls back to `llama-3.3-70b-versatile`, which returned
  HTTP 404 model_not_found for the smoke key. Fresh-install default
  model freshness is a separate follow-up.
- (Superseded note: an earlier draft of this section said no live smoke
  was run because no key was present; the key was supplied later in the
  same session and the runs above are its results.)
- First-ever request on a route has no learned TPM cap until the
  first response headers (`noteRateHints` on success) or first
  TPM-shaped error; the agent-loop cap therefore applies from the
  second request onward in the worst case. Recovery still bounds
  the first failure.
- Token estimates are the existing chars/4 heuristic (calibrated
  once per session when the provider supports exact counting);
  the 256-token `maxTokens` floor means an input that alone exceeds
  the cap still fails — with an accurate provider-reported
  explanation rather than a blind retry loop.
- Publication: 0.31.2 pushed to origin `main` and published to npm
  (`shipdock-cli@0.31.2`, dist-tag `latest` verified after registry
  lag) on 2026-12-21. Credentials were supplied in-chat for this
  session and used only via env/temp helpers (askpass + npmrc),
  deleted immediately after use; nothing secret is stored in this
  repo. The supplied GitHub/npm/Groq credentials should be revoked
  and rotated by the owner.
