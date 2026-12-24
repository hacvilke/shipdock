# Contributing to ShipDock

Thanks for helping! ShipDock is local-first by design: **zero runtime
dependencies** in the CLI, no backend, and a tiny Luau plugin. Please keep it
that way (no npm installs, no new build steps you can't run offline).

## Requirements

- **Node 20+** (the CLI is plain ESM, zero deps)
- **luau 0.738** + **rojo 7.7.0** binaries for the Studio plugin work
  (CI downloads these; grab the same versions from
  [luau-lang/luau releases](https://github.com/luau-lang/luau/releases/tag/v0.738)
  and [rojo-rbx/rojo releases](https://github.com/rojo-rbx/rojo/releases/tag/v7.7.0))

## Quick check list (what CI runs)

Run from the repo root (each step is a subshell, so order doesn't matter):

```sh
# 1. CLI tests (agent loops, providers, bridge, TUI, plugin install)
(cd cli && npm test)

# 2. Offline end-to-end demo
(cd cli && node demo/e2e-demo.mjs)

# 3. Luau syntax gate (no SyntaxError allowed anywhere)
luau-analyze <each .lua in studio-bridge/src, client/src>

# 5. PNG / DEFLATE validators (pixel-verified)
(cd studio-bridge && node test/validate_png.mjs ../bin/luau && node test/validate_deflate.mjs ../bin/luau)

# 6. Rebuild the plugin artifacts (commit the results)
rojo build -o studio-bridge/dist/ShipDockBridge.rbxm studio-bridge/default.project.json
rojo build -o client/dist/ShipDock.rbxm client/default.project.json
```

## Before you open a PR — required checks

A PR is ready to open only when every box below is true. Paste the actual
commands and results (pass/fail/skip counts) into the PR description —
"tests pass" without numbers is not a result.

### Rules (not optional)

- **Zero runtime dependencies** in `cli/`. No new npm packages; no build
  step that can't run offline. (Node `>=18.17`, plain ESM.)
- **Local-first, BYOK.** API keys come only from env/config/login commands.
  Never log, echo, or commit a key; error text derived from provider
  bodies must go through `redactSecrets` (`cli/src/providers/errors.js`).
- **Provider facts come from official docs only.** Link the doc page and
  the date you checked it in the PR. Never invent rate limits, token
  counts, parameters, or error semantics — and never source capabilities
  from leaderboards or blog posts. Heuristic token estimates must stay
  labelled as estimates unless they come from a provider count endpoint.
- **Never claim live validation from mocks.** Say exactly what ran:
  unit tests with fake fetch ≠ a live provider call; a fake plugin ≠
  Roblox Studio. Live-Studio gates require a real Studio session.
- **Smallest correct change.** Preserve existing commands, config
  formats, project data, and TUI identity. No drive-by rewrites,
  frameworks, or speculative subsystems.
- **Mutating tools stay behind approval gates** (extend the `DESTRUCTIVE`
  set in `cli/src/tools/studio.js`); read-only tools must not be gated.
- **Cross-platform.** Paths via `node:path`; no POSIX-only shell tricks
  in paths or scripts. Windows / macOS / Linux all run this CLI.

### Checks to run

```sh
# Full CLI suite — must pass; report the counts (currently ~437 pass / 1 skipped)
(cd cli && npm test)

# Offline end-to-end demo
(cd cli && node demo/e2e-demo.mjs)

# Server suite — required if you touched server/
(cd server && npm test)

# Syntax-check every JS file you touched
node --check cli/src/<file>.js

# Luau gate — required if you touched plugin code (no SyntaxError allowed)
luau-analyze <each touched .lua file>
```

Plus:

- **New behavior gets new tests** (`cli/test/*.test.js`, node:test). Tests
  must be hermetic: fake fetch/providers shaped from the official docs,
  no network, no real API keys. Bridge tests follow the existing pattern
  (real `BridgeServer` on port 0 + raw-HTTP fake plugin).
- **Never weaken, delete, or skip a test to get green.** If a test must
  change, the PR must explain why the old expectation was wrong.
- **Docs ride along:** `CHANGELOG.md` (add under Unreleased) for any
  user-visible change; `README.md` if behavior/usage changed;
  `SHIPDOCK_EXPLAINED.md` if architecture changed. Directive-style work
  also updates `SHIPDOCK_ENGINEERING_PROGRESS.md`.
- **Secrets sweep:** review your full diff (`git diff`) — no keys,
  tokens, `.env` files, or copied credentials anywhere.
- **Plugin changed?** Rebuild the artifacts (`rojo build …` commands in
  the checklist above) and commit the results.
- **Commits:** imperative subject, small diffs, full checklist above run
  before pushing.

### PR description template

```
## What & why (evidence: official docs / source / observed behavior)
## Tests run (commands + pass/fail/skip counts)
## Limitations — what was NOT verified (live provider? live Studio?)
```

## Repo map

| Dir | What | License |
|---|---|---|
| `cli/` | the agent: CLI, TUI, providers, bridge, MCP | MIT |
| `studio-bridge/` | the Studio plugin (Luau) | MIT |
| `client/` | the original in-Studio chat plugin (standalone) | MIT |
| `server/` | optional v0.1 self-hostable backend (not required) | Apache-2.0 |

## Luau gotchas (learned the hard way)

- **No chained colon calls**: `a:b:c(x)` is a *SyntaxError* in Luau.
  `a.b:c(x)` is the valid form (property, then method).
- The standalone `luau` CLI has no `io`, no `load`, no `readfile`, and
  **globals set in the main chunk are invisible to required modules**.
  Anything Roblox-global must come from a module-local, injectable source —
  see `studio-bridge/src/Root/Bridge/Pro.lua` (`Pro.setEnv` / `Pro.resetEnv`)
  for the pattern that keeps Pro testable without Roblox.
- `luau-analyze` will hint `Unknown global 'game'` in plugin code — that's
  expected outside Studio; CI only fails on `SyntaxError`.

## Conventions

- **Approval gates**: any tool that mutates Studio state goes in the
  `DESTRUCTIVE` set in `cli/src/tools/studio.js` (the TUI asks before running
  it). Read-only tools (like `forge_tree`) must NOT be gated.
- **Limits are data**: tool limits (export depth, import nodes, viewport
  size) are named constants at their single enforcement point. Don't
  scatter magic numbers across tools.
- **Tests with the real server**: bridge tests spin up a real `BridgeServer`
  on port 0 and a raw-HTTP fake plugin (see `cli/test/bridge.test.js`).
- Commits: imperative subject (`add forge_tree tool`), small diffs, run the
  full check list before pushing.

## Issues

Bug reports and feature requests: open an issue (templates provided).
