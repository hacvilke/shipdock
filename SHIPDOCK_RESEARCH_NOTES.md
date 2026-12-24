# ShipDock — Research Notes (research-first engineering directive)

Baseline: ShipDock `0.30.0` at local commit `475d4be` (CLI suite 423 pass / 0 fail / 1 skipped = 424; server 26/26).
Date checked for all web sources: **2026-12-21**.

## Evidence labels used throughout

- **[OFFICIAL]** — behavior stated in the provider's own documentation (link + date checked given).
- **[SOURCE]** — behavior read directly in this repository's code at `475d4be`.
- **[OBSERVED]** — behavior seen in a real user session (live run, not a mock).
- **[THIRD-PARTY]** — documented behavior of another open-source project or methodology page. Useful as design references; **not** provider API specifications.
- **[RECOMMENDATION]** — a proposed ShipDock decision justified by the evidence above. Nothing here authorizes a rewrite on its own.

---

## A. Official provider documentation

### A.1 OpenAI — rate limits and headers [OFFICIAL]

Source: https://developers.openai.com/api/docs/guides/rate-limits (checked 2026-12-21)

- Limits are exposed per metric: RPM, RPD, TPM, TPD, IPM. Any one of them can reject a request; they are independent buckets.
- **Rate-limit headers are returned on responses** (not only on errors):
  - `x-ratelimit-limit-tokens` — maximum tokens permitted in the window (the TPM ceiling).
  - `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-tokens`.
  - `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`.
- Retry guidance headers:
  - `retry-after-ms` (milliseconds) and `Retry-After` (seconds or HTTP date).
  - **`x-should-retry: false` — "If the value is `false`, stop retrying even if the response includes a delay."** This is an explicit provider stop signal that overrides any retry-after hint.
- **Hard spend limits** (organization/project monthly caps) reject affected requests with **HTTP 429**. Waiting does not clear a spend-limit rejection until the spend period resets or the cap is raised — it is not a transient rate bucket.
- Enterprise/usage-tier details (shared limits across model families, separate long-context limits) confirm that limits are **route/account properties**, not constants: a client must learn them per route, not hard-code them.

Implication for ShipDock: the TPM ceiling is knowable from response headers before any failure occurs; `x-should-retry: false` and spend-limit 429s must never be retried.

### A.2 Anthropic — errors, retries, token counting [OFFICIAL]

Sources:
- https://platform.claude.com/docs/en/api/errors (checked 2026-12-21)
- https://platform.claude.com/docs/en/build-with-claude/token-counting (checked 2026-12-21)

- Status taxonomy: 400 invalid request, 401 authentication, 402 billing, 403 permission, 404 not found, 409 conflict, **413 request too large**, 429 rate limit, 500 API error, 504 timeout, 529 overloaded.
- The API honors **`x-should-retry`**; Anthropic SDKs default to retrying connection errors, timeouts, 408, 409, 429 and 5xx up to 2 times — but a 429 caused by a **spend cap** carries no meaningful retry-after (the cap resets on its own schedule, not in seconds). Daily token buckets (TPM/TPD) likewise do not recover by waiting minutes.
- Rate limits are reported via `anthropic-ratelimit-*` headers (input-token limits count uncached input).
- **Token counting endpoint:** `POST /v1/messages/count_tokens` accepts the same structured input as creating a message (messages, system prompt, tools) and returns `input_tokens`. Anthropic's own guidance states the count is model-specific (newer Claude tokenizers produce ~30% more tokens for the same text) and warns that third-party tokenizers (e.g. tiktoken) undercount Claude tokens by ~15–20%. The returned count is **an estimate** (actual billed input may differ slightly).

Implication for ShipDock: chars/4 estimation is structurally wrong for Anthropic routes, but an official exact-count endpoint exists; 413 must be treated as "shrink the request", and spend-cap 429s must not be retried.

### A.3 Groq — rate limits [OFFICIAL]

Source: https://console.groq.com/docs/rate-limits (checked 2026-12-21)

- Counters: RPM, RPD, TPM, TPD (some organizations also ITPM/OTPM), enforced per organization, sliding minute window.
- **Response headers** mirror the OpenAI naming for the token/request windows: `x-ratelimit-limit-tokens` (= TPM ceiling), `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-tokens`, plus request-window headers (limit/remaining/reset requests, RPD-oriented), and `retry-after` is present on 429 responses.
- An oversized single request (bigger than the whole TPM allowance) is rejected with HTTP 413 naming the limit and the requested count.

Implication for ShipDock: [OBSERVED] the user's Groq free-tier session hit TPM 413s on short first messages because ShipDock's fixed overhead (system prompt + tool schemas ≈ 3.3k–3.7k tokens) counts against the per-minute cap. The cap itself is learnable from headers on the very first successful response.

### A.4 OpenRouter — errors [OFFICIAL]

Source: https://openrouter.ai/docs/api_reference/errors-and-debugging (checked 2026-12-21)

- Error body shape: `{ code, message, metadata }`. Errors before generation use the HTTP status; **mid-generation errors can arrive inside an HTTP 200 body / SSE stream**.
- Status meanings include: 402 insufficient credits, 429 rate limited, 502 model down/invalid provider response, 503 no provider available for the routing constraints.
- **402 splits by `error.metadata.limit_source`**: an in-flight-budget source is transient (honor `Retry-After`); credits/key-limit sources are account problems that waiting cannot fix.
- 429/503 guidance: honor `Retry-After`.

Implication for ShipDock: classifying a 402 by status alone is wrong; the metadata branch decides retryability. Mid-stream errors in 200 responses are a known shape this provider can produce.

### A.5 Gemini — rate limits and token counting [OFFICIAL]

Sources:
- https://ai.google.dev/gemini-api/docs/rate-limits (checked 2026-12-21)
- https://ai.google.dev/gemini-api/docs/tokens (checked 2026-12-21)

- Limits are **per project**: RPM, TPM (input), RPD; **RPD resets at midnight Pacific**. Any exceeded dimension rejects the request.
- Spend-based limits (rolling 10-minute windows, tier-dependent) also reject with `429 RESOURCE_EXHAUSTED`; Google's documented resolution is to wait briefly, reduce request cost (smaller contexts/outputs), or request a limit increase. Quota errors carry structured details (`QuotaFailure`/`ErrorInfo` with the quota metric and value).
- **Token counting is officially documented**: call `count_tokens` on the request input before sending to check request size; responses also report usage (`total_input_tokens`, `total_output_tokens`, cached/thinking/tool-use token fields).
- Google's own rule of thumb: "a token is equivalent to about 4 characters" — which is exactly ShipDock's current heuristic ([SOURCE] `estimateTokens = ceil(len/4)` in `cli/src/context.js`), i.e. the heuristic is a documented average, not a measurement, and is least accurate on code/JSON/tool schemas.

---

## B. Verified ShipDock source behavior (0.30.0 @ `475d4be`)

Read directly this session:

- **`cli/src/providers/errors.js`** — `classifyHttpError({label, providerId, model, status, bodyText, retryAfterSeconds, secrets})`:
  - 401/403 → `auth`, not retryable. 404 → `model_unavailable`. 5xx → `server`, retryable.
  - 429 → always `rate_limit`, **always retryable**, detail `{subkind:"rate_limit", retryAfterSeconds}`. No header parsing, no `x-should-retry`, no billing/spend distinctions. A spend-cap or credits 429 is therefore waited on and retried — the exact failure the directive forbids.
  - 402 is **not handled at all** → falls through to `unknown`, not retryable, no OpenRouter `limit_source` branch.
  - 413 → parses Groq-style "Limit N / Requested M" numbers → `too_large` with subkind `tpm` or `payload`. The friendly message is Groq-worded for every provider.
  - 400 context-overflow regex → `too_large/context`.
  - There is **no `billing` kind** in `ERROR_KINDS`, and `classifyHttpError` accepts no `headers` argument — although the Anthropic and Gemini adapters already hand-extract `retry-after` from `res.headers` at their call sites, and the OpenAI-core `listModels` path passes none.
- **`cli/src/session.js`** — `_recoverIfNeeded` recovery ladder (3 attempts): for `too_large` with deferred tools loaded → unload searched tools and retry; for rate limits → sleep (retry-after or 5s·2ⁿ, capped 60s) then retry; then compress history (digest kept), then truncate oversized tool results. TPM caps learned from 413 bodies are cached per session (`tokenBudgetTokens()` precedence: config > env > learned TPM > `cfg.tpmLimit` > 85% of window). Terminal notice explains refill/reset and offers manual `/model`. Notable gaps vs. §A:
  - It can only learn a TPM cap **after a failure** (413 body parsing); success-response headers are never read by any adapter.
  - A billing/spend/credits rejection (classified `rate_limit` or `unknown` today) either burns waits+retries or surfaces with no recovery guidance.
  - It waits **before** trying cheap reductions on TPM-shaped failures, even when unloading searched tools would fit under the cap immediately.
- **`cli/src/providers/anthropic.js`** — system prompt is sent as a plain string (`body.system = params.system`); **no `cache_control` breakpoint**, so the static system prefix is re-billed at full input price on every request despite Anthropic prompt caching being available.
- **`cli/src/providers/groq.js` / `openrouter.js`** — thin bindings over the shared OpenAI-compatible core in `openai.js`; all error classification funnels through `classifyHttpError`.
- **`cli/src/context.js`** — `estimateTokens` is `ceil(chars/4)` for text and tool-call JSON. No provider token-count endpoint is used anywhere.
- **Adapters use no rate-limit headers on success paths** (grep-verified: `headers.get` reads exist only for `retry-after` in `anthropic.js`/`gemini.js`).

## C. Agent-project research [THIRD-PARTY]

These informed design comparisons only. None are provider API specifications, and none justify adopting their architecture.

### C.1 OpenCode — compaction model

Source: https://opencode.ai/docs/compaction/ (checked 2026-12-21)

- Compaction replaces older conversation with a **summary checkpoint** and keeps the most recent ~15,000 tokens **verbatim** beside it; later compactions update the checkpoint.
- Automatic compaction triggers near the context limit (default buffer: keep 15% of the window free, minimum 16k), and **once on provider overflow rejection** — compact, retry once, a second rejection is returned as an error.
- The summary is written ahead of time in the background (default on) so compaction doesn't block; the summary request sends the full conversation to reuse prompt cache.
- Explicit limitation matching ShipDock's world: compaction **cannot create room when fixed instructions + tool schemas alone nearly fill the budget**.
- A second variant ("native"): some providers return an opaque encrypted checkpoint item (OpenAI Responses); not portable across provider/model.

ShipDock comparison: ShipDock's digest-preserving `compressHistory` plays the checkpoint role deterministically (no extra model call, no summary hallucination risk), and Stage 4 already implements overflow-recovery. The transferable ideas are (a) keep the recent tail verbatim — ShipDock already preserves ERROR lines and recent turns during truncation; (b) **refuse pointless retries when a single request exceeds the provider's per-request ceiling** (see C.2).

### C.2 OpenClaw — compaction and overflow behavior

Sources:
- https://docs.openclaw.ai/concepts/compaction (checked 2026-12-21)
- https://docs.openclaw.ai/reference/session-management-compaction/compaction (checked 2026-12-21)

- Compaction checkpoint (~6,000 tokens, fixed sections, user's own messages quoted verbatim) + recent tail kept word-for-word (`keepRecentTokens` default 20,000).
- Triggers: before a request reaches 85% of the window (or window minus reserve, whichever is smaller); on manual `/compact`; and **overflow recovery: compact once, retry once; a second rejection surfaces a clear error**.
- **Key boundary case, documented by OpenClaw itself:** when the provider refuses a single request larger than its entire per-request token limit (their example is exactly Groq's HTTP 413 naming TPM), "no bucket state can admit it" — OpenClaw shows the requested and allowed counts **instead of compacting or retrying**, because the compaction request itself would be refused by the same ceiling. "If instructions and tools alone nearly fill the window, compaction cannot help. Use fewer tools or a model with a larger window."
- Pre-compaction "memory flush": a silent turn writes durable notes to disk before the checkpoint replaces history, so compaction cannot erase critical context.

ShipDock comparison: the Groq-413 boundary is precisely the user's [OBSERVED] failure. ShipDock's ladder already unloads tools first, but its terminal path should state the numbers (request size vs. route cap) instead of implying a wait will fix an impossible request.

### C.3 mstack — skill-pack organization [THIRD-PARTY]

Source: https://github.com/MauroProto/mstack (checked 2026-12-21)

- Nine entry-point packs over 67 modules / 96 guides; **one entry per subject** (only pack indexes register with the host tool; copied third-party skills are renamed `GUIDE.md` so they don't register separately).
- Every copied/adapted module records provenance in a per-pack `THIRD_PARTY.md`: repository, commit, date, license, and what changed. Copies are rebuilt by a script, never hand-edited.
- House rules worth borrowing: routine edits need only a check of the result; questions/audits stay read-only; nothing publishes or spends by default.

ShipDock comparison: ShipDock ships 7 domain skills under `cli/src/skills/` (character-player, data-saves, monetization, obby-course, player-simulation, ui-hud-menus, visuals-presentation). No provenance file exists for them. Borrowing mstack's provenance discipline (a `THIRD_PARTY`/sources note per skill, or one consolidated file) is cheap and matches the directive's citation rules.

### C.4 pstack — workflow loop [THIRD-PARTY]

Source: https://github.com/no-session/pstack (checked 2026-12-21)

- Seven-step solo-founder loop: Validate → Plan → Build → Review → Ship → Monitor → Reflect, with named gates (`/investigate` "no fixes without root cause", `/review`, `/qa`, `/ship` = tests + changelog + version bump + deploy).
- Philosophy is explicitly anti-overbuilding ("ship the 80% that makes money"), which aligns with the directive's smallest-change rule.

ShipDock comparison: only the gate discipline transfers — a written checks-before-PR list (see `CONTRIBUTING.md`, created under this directive). No code or workflow machinery is adopted.

### C.5 Arena model-evaluation information — explicitly not an API spec [THIRD-PARTY]

Source: https://arena.ai/leaderboard/methodology (checked 2026-12-21)

- Arena's Agent Arena ranks orchestrator models from live session traces (randomized assignment; signals include task completion, praise/complaint, steerability, and six tool-use signals) using causal tracing / Bradley–Terry-style fitting.
- This measures **agent behavior outcomes**, not provider API capabilities. It contains no token limits, parameters, error semantics, or pricing. Per the directive, **no capability, limit, or parameter in this project may be derived from leaderboard position** — it is recorded here only because the directive named it as a reference to inspect, and to explicitly close that door.

### C.6 References named but not adopted

- **OpenTUI** (https://github.com/anomalyco/opentui): a terminal-UI framework. ShipDock's TUI is a deliberate zero-dependency ANSI renderer (`cli/src/tui/`); vendoring a framework would violate the zero-runtime-dependency constraint and the established TUI identity. Not adopted; no code inspected beyond confirming what it is.
- **Claude Code** (https://github.com/anthropics/claude-code): the linked repository is not the product's source (the product is closed-source; the repo carries plugins/docs). No internal implementation details are claimed from it.

## D. Observed behavior [OBSERVED]

From prior live sessions with ShipDock 0.29.x (user console): `openai/gpt-oss-120b` via Groq, `place_inspect` on a ~37k-instance place; Markdown tables wrapped mid-cell; features falsely declared absent from name absence; `.rbxl` (ZSTD) undecodable on machines without the zstd CLI; repeated TPM 413s on trivial messages. Stages 2–5 of the previous upgrade (`0163192`–`18334f1`) fixed the table, evidence-report, and ZSTD causes; the TPM 413s were mitigated by learned-cap fitting but the cap is still learned only **after** the first failure, and non-retryable rejections (billing/spend/credits) are still misclassified — those two are the evidence-backed targets of this directive.

---

## E. Architecture map & request trace (0.30.0 audit) [SOURCE]

```
bin/shipdock.js            CLI entry; one-shot commands (inspect, doctor, providers, login…)
└─ src/session.js          Session: turn loop, lazy tool loading (core 18 + ≤24 deferred),
    │                      pre-send budget fit, TPM learning, bounded recovery ladder,
    │                      /context dashboard, usage accounting
    ├─ src/agent.js        Agent loop (≤6 turns, 10k tool-char cap, 48k history cap)
    ├─ src/context.js      estimateTokens (chars/4), compressHistory (digest-preserving),
    │                      truncateToolResult (ERROR-preserving)
    ├─ src/providers/
    │   ├─ index.js        route resolution (provider:model)
    │   ├─ openai.js       OpenAI-compatible core (chat stream, listModels)
    │   │   ├─ groq.js     ┐ thin bindings over the core
    │   │   ├─ openrouter.js│
    │   │   └─ compatible.js┘ (custom OpenAI-compatible endpoints)
    │   ├─ anthropic.js    Messages API (own renderer; system as plain string today)
    │   ├─ gemini.js       generateContent (own renderer)
    │   ├─ local.js        local/self-hosted endpoints
    │   └─ errors.js       ProviderError taxonomy + classifyHttpError (single classifier)
    ├─ src/tools/          file/shell/web tools + place.js (place_inspect → report.js)
    │   └─ place/report.js 12-section evidence report (Verified/Inferred/Potential/Unknown)
    └─ src/tui/            custom ANSI TUI (tui.js, table.js, markdown.js) — zero-dep by design
```

Request trace (one turn): user message → session pre-send fit (estimate vs. budget; shed searched tools if over) → provider `chatStream` (SSE stream; usage footer) → tool calls executed in agent loop → results appended → on `ProviderError`, session recovery ladder (unload → wait/retry → compress → truncate, ≤3 attempts) → terminal notice with numbers instead of silent model switching.

---

## F. Engineering decisions (Stage 2) — evidence → decision

**D1. Learn route limits from response headers (success and error paths).**
Evidence: [OFFICIAL] OpenAI/Groq publish `x-ratelimit-limit-tokens` and Anthropic publishes `anthropic-ratelimit-*` on responses; [SOURCE] ShipDock reads no success headers and learns TPM only from 413 bodies; [OBSERVED] users pay for that first failure. Decision: a small provider-keyed hint registry in `errors.js` (`noteRateHints`/`rateHintsFor`); adapters record hints from `res.headers` on every response; `tokenBudgetTokens()` consults hints below the 413-learned cap in precedence. Rejected alternative: per-adapter session callbacks (wider API churn, same information).

**D2. Classify non-retryable billing/spend/credits rejections explicitly; never wait/retry them.**
Evidence: [OFFICIAL] OpenAI hard spend limits return 429; `x-should-retry: false` means stop even with a delay; Anthropic spend-cap 429s have no second-scale recovery; [SOURCE] current 429 handling is unconditionally retryable. Decision: new `billing` kind (non-retryable, fallback-eligible — a different route may have credit); `classifyHttpError` gains an optional `headers` input (derives `retry-after`/`retry-after-ms`/`x-should-retry`/limit hints), body-code checks (`insufficient_quota`, `credit_balance_exhausted`, `billing_not_active`, spend-limit wording), and session recovery terminates immediately on `billing` or `detail.shouldRetry === false` with top-up guidance. Rejected alternative: keep 429+retry — directly contradicts the directive's acceptance criteria.

**D3. Branch OpenRouter 402 on `error.metadata.limit_source`.**
Evidence: [OFFICIAL] §A.4. Decision: in-flight-budget → `rate_limit` (retryable, honors Retry-After); credits/key-limit → `billing`. Rejected alternative: status-only classification (misclassifies both ways).

**D4. Recovery: reductions before waits for size-shaped failures; never resend an unchanged impossible request.**
Evidence: [THIRD-PARTY] OpenClaw's documented Groq-413 boundary (§C.2); [SOURCE] current ladder waits before shrinking on TPM. Decision: for `too_large`/TPM-shaped errors, unload searched tools first (already true for `too_large`; extend to TPM), then compress-to-budget, and only then wait-for-refill + retry; if after all rungs the estimated request still exceeds the learned cap, terminate with both numbers shown (OpenClaw pattern) rather than another identical send. Existing Stage-4 tests pin parts of the current order (wait-then-retry for a bare TPM with nothing to shrink) — the new order only inserts reduction rungs that are no-ops when nothing can shrink, preserving those tests. Rejected alternative: LLM-summarized compaction (OpenCode-style) — ShipDock's deterministic digest compression is cheaper, offline-capable, and already tested; no evidence it is insufficient.

**D5. Anthropic prompt caching for the static system prefix.**
Evidence: [OFFICIAL] Messages API supports `cache_control` breakpoints; [SOURCE] ShipDock sends `system` as a plain string, re-billed every request. Decision: send system as a single text block with `cache_control: {type:"ephemeral"}`. Smallest possible change (one adapter site); tools breakpoint deferred (tool set changes as skills load, so invalidation churn outweighs benefit today).

**D6. Use official token-count endpoints to calibrate estimates (bounded, once per session).**
Evidence: [OFFICIAL] Anthropic `count_tokens` and Gemini `count_tokens` both documented (§A.2, §A.5); [SOURCE] ShipDock's chars/4 is a heuristic Google itself calls approximate and Anthropic warns third-party estimators undercount by ~15–20%. Decision: adapters expose optional `countTokens`; session calls it **once per session** when the estimate first reaches ≥80% of budget (the decision boundary where accuracy matters), derives a clamped calibration factor (0.5×–2×), and applies it to later estimates. Failure of the count call silently keeps the heuristic (estimates stay labeled estimates). Rejected alternative: count on every request (extra RPM spend + latency to save nothing once calibrated).

**D7. Contributor discipline documents.**
Evidence: user instruction ("a rule on how to contribute checks on before pr and make a md for explaining stuff"); [THIRD-PARTY] pstack's gate list and mstack's provenance rule (§C.3–C.4) as models. Decision: root `CONTRIBUTING.md` (pre-PR checks checklist + rules) and `SHIPDOCK_EXPLAINED.md` (how ShipDock works: architecture, request trace, provider recovery, place engine, adding a provider/skill). Skill provenance note added under `cli/src/skills/SOURCES.md`.

## G. Explicit non-goals (evidence rejected these)

- No runtime dependencies, no framework adoption (incl. OpenTUI), no TUI replacement.
- No LLM-summary compaction rewrite; deterministic digest compression stays.
- No silent model switching/fallback; `/model` stays a manual user choice.
- No capability/limit claims sourced from leaderboards or third-party blogs.
- No live-Studio validation claims from mocks (gate A-17 remains open).
- No published/pushed release until the user supplies a fresh PAT at the end, per instruction.
