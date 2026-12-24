# ShipDock, explained

How ShipDock works under the hood: the request lifecycle, providers and
their error rules, context budgeting, the Roblox place engine, the Studio
bridge, and the rules that keep all of it trustworthy. For evidence and
sources behind the provider behavior described here, see
`SHIPDOCK_RESEARCH_NOTES.md`. For the checks required before opening a PR,
see `CONTRIBUTING.md`.

## What ShipDock is

ShipDock is a local-first coding agent for Roblox development, run from
your terminal (`shipdock-cli` on npm). It reads and edits Roblox place
files (`.rbxl`, `.rbxm`, `.rbxlx`) directly, talks to a small Luau plugin
inside Roblox Studio for live work, and answers through whichever model
provider *you* configure with *your* API key (BYOK: bring your own key).

Design invariants, in priority order:

1. **Zero runtime dependencies** in the CLI — plain Node.js ESM
   (`engines: node >=18.17`). No install step, no backend, works offline.
2. **Local-first.** Keys and project files stay on your machine; the only
   network calls are the provider APIs you configured and (optionally)
   the loopback Studio bridge.
3. **No silent route switching.** ShipDock never changes your
   provider/model on its own. Fallbacks are announced; switching is your
   `/model` command.
4. **Evidence over assertion.** Place inspections report what was
   *verified in the file*, what was *inferred*, and what is *unknown* —
   never a guessed "missing feature" (see §6).

## Repository map

| Path | What lives there |
|---|---|
| `cli/bin/shipdock.js` | CLI entry point; interactive TUI and one-shot commands (`inspect`, `doctor`, `providers`, `login`, `chat`, …) |
| `cli/src/session.js` | The turn loop: budget fitting, lazy tools, recovery ladder, usage accounting |
| `cli/src/agent.js` | Tool-call loop inside one turn (bounded turns/characters) |
| `cli/src/context.js` | Token estimation, digest-preserving history compression, tool-result truncation |
| `cli/src/providers/` | Provider adapters + shared error taxonomy (`errors.js`) |
| `cli/src/tools/` | Agent tools (files, shell, web) and `tools/place.js` (place engine entry) |
| `cli/src/place/` | Binary/XML place parser + writer, and the 12-section evidence report (`report.js`) |
| `cli/src/tui/` | The custom zero-dependency ANSI terminal UI (renderer, tables, Markdown) |
| `cli/src/skills/` | Domain skill packs the agent loads on demand (see §9) |
| `studio-bridge/` | Luau plugin that runs inside Roblox Studio (HTTP bridge on loopback) |
| `client/` | Original standalone in-Studio chat plugin |
| `server/` | Optional self-hostable backend (Apache-2.0); not required by the CLI |

## 1. The request lifecycle (one chat turn)

```
you type ─▶ Session.send()                    cli/src/session.js
              │  1. build system prompt (identity, skills index, memory)
              │  2. append your message to history
              │  3. budget fit: estimate vs known cap → shed/compress first
              │  4. one-shot token-count calibration (boundary only)
              ▼
           routed provider ─▶ adapter.chatStream(cfg, params, events)
              │                 cli/src/providers/*.js
              │  SSE streaming; usage recorded from provider footer
              ▼
           agent loop: model replies ⇄ tool calls (bounded)
              ▼
           on ProviderError ─▶ recovery ladder (§3), ≤3 attempts
              ▼
           reply rendered in TUI; usage footer shows provider-reported
           actuals vs labelled estimates
```

**Lazy tools.** Sending all ~75 tool schemas on every request once cost
more tokens than a free-tier per-minute cap allows. So 18 core tools ship
with every request (`place_inspect`, `place_read`, `project_*`, `txn_apply`,
`memory_recall`, `context_dashboard`, `forge_*`, `tool_search`, …) and the
rest load on demand via `tool_search` (FIFO-capped at 24 loaded). Calling a
not-yet-loaded tool directly auto-loads it (escape hatch:
`SHIPDOCK_LAZY_TOOLS=0`).

## 2. Providers and errors

Adapters live in `cli/src/providers/` and share one contract
(`cli/src/providers/index.js`): `chatStream(cfg, params, events)`,
`listModels(cfg)`, and a `CAPABILITIES` descriptor. OpenAI-compatible
providers (OpenAI, Groq, OpenRouter, local servers, custom endpoints)
share one core in `openai.js`; Anthropic and Gemini have their own
renderers because their APIs differ in shape, not in policy.

Every failure becomes a `ProviderError` (`errors.js`) with a stable
`kind`, a `retryable` flag, the HTTP status, and machine-readable
`detail` (subkind, token limits, retry-after, stop signals). The kinds:

| Kind | Meaning | Session behavior |
|---|---|---|
| `config` | No key/model/base URL for this route | Terminal; fix config or `/model` |
| `auth` | 401/403 credentials rejected | Terminal |
| `rate_limit` | 429 transient bucket (RPM/TPM/…) | Wait (provider hint/backoff), shrink-or-retry rungs below |
| `billing` | wont-pay-right-now: 402 credits, billing codes, hard spend limits | **Terminal immediately — never waited on, never resent** |
| `too_large` | 413 / context overflow: request exceeds a size cap | Shrink rungs below |
| `model_unavailable` | 404: model doesn't exist (retired/mistyped) | Terminal; suggests live model list |
| `bad_request` | 400 malformed request | Terminal (same payload fails everywhere) |
| `server` | 5xx provider-side | Retry/fallback-eligible |
| `network` / `timeout` | No usable response / deadline | Retry-eligible |
| `aborted` | You pressed Ctrl+C | Terminal, always |

Three provider rules are encoded carefully, because getting them wrong
wastes users' money or minutes:

- **`x-should-retry: false` means stop.** OpenAI documents it as "stop
  retrying even if the response includes a delay." ShipDock honors it:
  no sleep, no retry, conversation intact.
- **Billing is not a rate limit.** Spend-limit and quota-code 429s,
  credit-exhausted bodies, and HTTP 402s cannot clear by waiting seconds.
  OpenRouter's 402 splits on `error.metadata.limit_source`: the
  in-flight-budget variant *is* transient (honor `Retry-After`); credits
  and key-limit variants are billing.
- **Limits are learned, per route.** Providers publish ceilings in
  response headers (`x-ratelimit-limit-tokens` on OpenAI/Groq,
  `anthropic-ratelimit-*` on Anthropic). Adapters record those hints on
  every response, so the session fits requests to your route's actual
  per-minute cap *before* the first failure — instead of learning it from
  a 413. Budget precedence: explicit config > `SHIPDOCK_TOKEN_BUDGET` >
  tightest of {413-learned cap, header-learned cap, configured cap,
  85% of model window}.

### Token counting: estimates vs exact counts

Default estimates use a chars/4 heuristic (the same rule of thumb Google
documents for Gemini) and are always labelled estimates. Anthropic
warns third-party tokenizers undercount Claude text by ~15–20% on code.
When an estimate first reaches ≥80% of a known budget — the point where
accuracy decides fit-or-fail — ShipDock makes **one** exact count call
(Anthropic `POST /v1/messages/count_tokens`, Gemini `:countTokens`,
where the adapter supports it), stores the clamped ratio as a per-session
calibration factor, and keeps counting locally after that. One call per
session, only at the boundary; any failure silently keeps the heuristic.

Anthropic note: the static system prefix is sent with an ephemeral
`cache_control` breakpoint, so after the first call it bills at the
cached-input rate instead of full price every request.

## 3. The recovery ladder

When a turn fails with a size- or rate-shaped error, the session works
through bounded rungs (max 3 attempts), announcing each one:

1. **Unload searched tools** (413/context/TPM): schemas are per-request
   overhead; dropping deferred ones often fits the cap instantly — no
   waiting required.
2. **Shrink history** (digest-preserving compression, then truncation of
   oversized tool results; ERROR lines and the user's own turns survive).
   For TPM-shaped failures this happens *before* any wait: a size problem
   should be shrunk, not slept on.
3. **Wait for refill** (rate buckets only): provider `Retry-After` or
   capped exponential backoff, abortable with Ctrl+C.
4. **Terminate with numbers.** If the provider told us
   "Limit 8000, Requested 10585," the final message says exactly that and
   explains a single request larger than the cap can never be admitted by
   waiting (OpenClaw documents the same Groq boundary). The conversation
   is always left intact; compressed parts remain available as digests.

Non-negotiable: unchanged impossible requests are never resent, and
billing/stop-signal rejections skip the ladder entirely.

## 4. Context rules that protect evidence

- Compression replaces older turns with a compact **digest** (what was
  asked, what tools ran, key outcomes) — never silent deletion.
- Truncation of oversized tool results preserves lines containing
  `ERROR` and keeps full text available via `/out`.
- The agent loop caps itself (turns, tool-output characters, history
  size) so a single turn cannot balloon the next request.

## 5. The Studio bridge and approval gates

`studio-bridge/` is a Luau plugin that runs inside Roblox Studio and
serves the CLI over loopback HTTP (default `http://localhost:8790`, so
the inspector and the live Studio session never fight over a port). The
`forge_*` tools (`forge_tree`, `forge_read`, `forge_run`, …) drive it.

Any tool that **mutates** Studio state must be in the `DESTRUCTIVE` set
(`cli/src/tools/studio.js`); the TUI asks for approval before running it.
Read-only tools are never gated. This split is a hard rule for
contributors — see `CONTRIBUTING.md`.

## 6. The place engine and evidence reports

ShipDock parses `.rbxl`/`.rbxm` (binary) and `.rbxlx`/`.rbxmx` (XML)
place files itself — instances, properties, scripts, remotes, UI,
DataStores — without needing Roblox open. Two reliability rules matter:

- **Compression ladder.** Binary places are usually ZSTD-compressed.
  ShipDock prefers Node's built-in `zlib.zstd*Sync` (Node ≥22.15), falls
  back to the `zstd` CLI, and otherwise reports the file as undecodable
  with exact remediation steps (`shipdock doctor` shows which paths your
  machine has). XML and LZ4/LZMA-free paths always work.
- **Verify before write.** Serialized output is re-parsed in memory
  before it touches disk, so a failed build leaves your existing place
  byte-identical.

`place_inspect` produces a fixed **12-section evidence report**: source &
format, scale snapshot, verified structure, scripts inventory, systems
detected, remotes & bindables, UI surfaces, services & DataStores,
feature evidence matrix, warnings & risks, unknowns & limitations,
suggested next reads. Every claim carries a classification —
**Verified** (read from the file), **Inferred** (reasonable deduction,
labelled as such), **Potential** (weak signal), **Unknown** (not enough
evidence). The iron rule: *absence of a name is never evidence of
absence* — a feature with no signal is reported Unknown, not "missing."
When a file can't be decoded, you get a partial report (format facts
Verified, everything else Unknown) instead of an error wall.

## 7. The terminal UI

The TUI is a hand-rolled ANSI renderer (no curses library, zero deps) —
deliberate: it keeps install trivial and the visual identity stable.
Markdown tables render as real aligned tables (ANSI- and emoji-aware
widths), and colors follow one contract everywhere (CLI and TUI alike):
success green, info cyan, warnings yellow, errors red, secondary text
dim. `shipdock inspect` prints the same 12-section report in a box so
one-shot and interactive use agree.

## 8. Skills

Skills are instruction packs the agent loads when a task matches
(`cli/src/skills/`). They encode Roblox domain knowledge — DataStore
retry/session-lock patterns, monetization flows, obby construction,
player simulation for testing without a second client, and so on — so
the base prompt stays small and the expertise loads on demand. Each
skill's provenance is recorded in `cli/src/skills/SOURCES.md`.

## 9. Testing philosophy

Tests are hermetic: fake fetch/providers shaped from official provider
docs, a fake Studio plugin over real loopback HTTP, and fixture places
on disk. They prove classification, budgeting, recovery ordering, and
rendering — they do **not** prove anything about a live provider or a
live Studio. Verification against real services happens in real sessions
and is described as such; mocks are never upgraded into live claims.
Run the full gate before any PR: see `CONTRIBUTING.md`.

## 10. Adding things

- **New provider:** implement the adapter contract in `providers/index.js`
  (chatStream/listModels/CAPABILITIES), route all HTTP failures through
  `classifyHttpError` with `headers` passed in, record success-path rate
  hints via `noteRateHints`, and source every limit/header claim from
  official docs (link + date in the PR). Add classifier + adapter tests
  with mocked fetch.
- **New tool:** add it to `cli/src/tools/`; decide core-vs-deferred
  (core = needed every turn; everything else loads via `tool_search`);
  mutating Studio tools join the `DESTRUCTIVE` set; add tests.
- **New skill:** folder under `cli/src/skills/<name>/` with a `SKILL.md`
  (name + trigger description); record provenance in `SOURCES.md` —
  external material needs repo/commit/date/license recorded, per the
  rule in that file.
- **Changing recovery/budgeting:** keep the invariants — bounded
  attempts, announced rungs, conversation never discarded, billing and
  stop-signals terminal, estimates labelled. Add a regression test that
  fails without your change.

## Glossary

- **TPM/RPM/RPD/TPD** — tokens/requests per minute/day: independent
  provider buckets; exceeding any one rejects the request.
- **Digest** — the compact evidence summary that replaces compressed
  turns; the original turns are not sent again, but their substance and
  error lines survive.
- **Routed provider** — the resolveRoute wrapper that picks
  provider+model from your config and announces every switch.
- **Lazy/deferred tools** — non-core tool schemas withheld from the
  per-request payload until `tool_search` (or a direct call) loads them.
- **Evidence classification** — Verified / Inferred / Potential /
  Unknown labels in place reports (§6).
