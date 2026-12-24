# ShipDock transformation audit — RoForge as found → ShipDock plan

Audit of the repository as cloned (v0.3.25, commit `0aa47e3`), before any
ShipDock changes. Everything below is grounded in the actual files; line
counts and test counts were measured, not assumed.

## What RoForge actually is (as found)

A **local, zero-dependency Node.js (≥18.17) AI agent for Roblox Studio**,
Claude-Code-style, BYOK (5 providers: Anthropic, OpenAI, Gemini, Grock,
OpenRouter; SSE streaming; free-tier-first auto-routing). The brain is a
local CLI/TUI process; Studio is reached two ways:

1. **Studio's built-in MCP server** (beta, `localhost:3004`, Streamable HTTP)
   — wrapped as `studio_*` tools, including vision-capable capture tools.
2. **The RoForge Bridge plugin** (`studio-bridge/`, ~4k lines of Luau):
   polls a loopback job queue on `127.0.0.1:8790` (token auth, 60s timeouts)
   and executes 30 `forge_*` tools.

The agent edits two surfaces today: **Rojo project files on disk**
(`project_tree/read/write/edit/search/run`, `luau_analyze` — the primary,
Studio-free workflow) and the **live place in Studio** (bridge/MCP).
Plus: web search/fetch + Roblox lookup tools, 6 procedural skills
(`cli/src/skills/*/SKILL.md`, progressive disclosure), strict declarative
JSON plugins (no code), an approval-gated tool system, history compaction,
a LiveRegion TUI with streaming markdown + expandable tool output,
scaffolds (obby), demo house, RoForge Pro licensing inside the plugin
(pass/product entitlement + closed Pro module seam), and — notable for
naming — an existing integration to the **ShipDock Cloud build/test/publish
platform** (`shipdock_build/status/games`, machine-token scoped).

Baseline health at audit time: CLI tests **160 pass / 1 skipped**,
server tests **21/21**, e2e demo OK, plugin validators (PNG pixel-exact,
DEFLATE byte-exact vs zlib, Pro 60 checks, Luau syntax gate, require-path
checker) green in CI.

## Category findings

### KEEP — works well, remains the ShipDock foundation

| Piece | Evidence |
|---|---|
| Zero-dep Node CLI + agent loop (`cli/src/agent.js`, streaming, approval gates, abort, history compaction 6-turn/48k, 10k tool-result cap) | `cli/test/agent.test.js`, `sse.test.js` |
| 5 provider adapters + free-tier auto-routing + cost footer | `cli/src/providers/*`, `config.js` |
| Bridge protocol + server (loopback-only, bearer token persisted 0600, job timeouts) | `cli/src/bridge/server.js`, `docs/BRIDGE.md` |
| Plugin toolset: tree/read/write/create/delete/run, properties/attributes, selection, viewport PNG (pure-Luau encoder + DEFLATE, validated), checkpoint/undo (`ChangeHistoryService`), snapshot/diff, export/import JSON, render audit | `studio-bridge/src/Root/Bridge/*`, validators |
| Studio MCP tier + vision contract (image → model on both tiers) | `cli/src/mcp.js`, `tools/studio.js`, `vision*.test.js` |
| Project (Rojo) file tools with cwd path guards + SSRF-guarded web tools | `cli/src/tools/project.js`, `web.js`, `security.test.js` |
| Skills system (6 playbooks, level-1 index in prompt, on-demand load) | `cli/src/skills.js` |
| Declarative plugins (JSON-only, capped, gated) | `cli/src/plugins.js` |
| TUI LiveRegion + streaming markdown + `/out` expandable output | `cli/src/tui/*` |
| ShipDock Cloud tools (`shipdock_build/status/games`) | `cli/src/tools/shipdock.js` |
| Config/env layering, secret masking, key-format handling | `cli/src/config.js` |

### IMPROVE — works, extended in ShipDock

| Piece | ShipDock change |
|---|---|
| TUI | Rebranded ShipDock; added `/place` (place-file index panel), `/doctor`, `/tasks`; prompt prefix. **Kept the TUI** (see architecture doc for rationale) — a web IDE rewrite would discard a working LiveRegion/markdown engine for no measured gain. |
| System prompt | Was "inspect before changing"; now an explicit ShipDock workflow: `task_create` → inspect → checkpoint → edit → `task_verify`, local-files-first, Studio for vision/runtime. |
| Agent iteration cap | Default 12 → 30 (multi-step game tasks starve at 12); env override kept. |
| Plugin | Added `forge_output` (LogService buffer in new `OutputLog.lua`) so runtime verification reads real Output errors. Had to harden the connect call — harness + odd builds may lack the signal. |
| Config dir | `~/.roforge` → `~/.shipdock` for new installs; existing `~/.roforge/config.json` still honored (keys/tokens never break). `SHIPDOCK_CONFIG_DIR` env added, legacy env kept. |
| Names | Product rebrand RoForge → ShipDock; `roforge` binary/command/config/plugin names kept as aliases for compatibility (plugin tools stay `forge_*`, plugin file stays `RoForgeBridge.rbxm` — renaming shipped artifacts would break every existing install for zero functional gain). |

### REPLACE — existed but inadequate; superseded (old path kept working)

| Piece | Replacement |
|---|---|
| Ad-hoc builds via `project_run("rojo build …")` shell strings | Typed build pipeline (`cli/src/place/build.js`): parse → validate → serialize → **re-parse verify**. `project_run` remains for arbitrary commands. |
| Live-only `forge_snapshot`/`forge_diff` (Studio-open required) | On-disk place diffing by script hash (`place_diff`, `shipdock diff`) — works with no Studio. |
| "Verify by re-reading" (prompt advice only) | Mechanical `task_verify`: baseline hashes + validation + item states gate the `done` state in `.shipdock/tasks.json`. |

### BUILD — missing entirely; implemented in ShipDock 0.4.0

| Capability | Implementation |
|---|---|
| Local `.rbxlx`/`.rbxmx` parsing/serialization | `cli/src/place/xml.js` — generic XML tree + verbatim raw property preservation (unknown types round-trip), CDATA sources, referent renumbering. **Byte-identical round-trip** on the Rojo fixture. |
| Local `.rbxl`/`.rbxm` decoding (LZ4/uncompressed) | `cli/src/place/binary.js` — chunk walker, pure-JS LZ4 block decoder, META/SSTR/INST/PROP/PRNT, 20+ property types (interleaved/zigzag/Roblox-float decodings per rbx-dom spec), hierarchy reconstruction. |
| Binary script editing without Studio | String-PROP surgery: rebuilds only affected PROP chunks (valid uncompressed emission), verified by re-parse. |
| Project understanding | `cli/src/place/index.js` — script index w/ SHA-256 hashes, require-graph resolution (`game:GetService…`, `script.Parent…`), RemoteEvent/Bindable cross-references, DataStore detection, duplicate-sibling + placement warnings. Regex-static and labelled as such. |
| Editable representation + reconstruction | `cli/src/place/extract.js` — place ↔ working dir (`.server.lua`/`.client.lua`/`.lua`, `.shipdock.json`, `.instance.json`), pack onto base preserving untouched content verbatim, create/prune policies explicit (never silently deletes). |
| Build/validation pipeline | `build.js` + `shipdock build` (XML native; binary via surgery or `rojo build` when a project is present — honest errors otherwise). |
| Place agent tools | `place_inspect/tree/read/write_script/diff`, `publish_place` (`cli/src/tools/place.js`), approval-gated writes/publish. |
| Structured AI task system | `task_create/update/verify/list` + CLI `shipdock tasks`; verification is mechanical (hash diff + validation), not model say-so. |
| Direct publishing | Roblox Open Cloud (`POST /universes/v1/{universeId}/places/{placeId}/versions`, `x-api-key`, `.rbxl`/`.rbxlx` bodies) in `cli/src/place/publish.js` + `shipdock publish`. Complements (does not replace) ShipDock Cloud builds. |
| CLI surface | `inspect`, `extract`, `build`, `diff`, `doctor`, `publish`, `tasks`; `shipdock` bin alias. |
| `forge_output` plugin tool | `OutputLog.lua` + registry entries on both sides; validators updated (35 tool calls). |

### REMOVE — nothing removed

- `client/` (in-Studio agent plugin) and `server/` (optional hosted tool
  backend): already documented as optional/legacy in `docs/ARCHITECTURE.md`;
  they still build/test. ShipDock's local engine does not depend on them.
- RoForge naming in *new* user-facing text is replaced by ShipDock, but every
  functional identifier that existing installs depend on (`roforge` command,
  `forge_*` tools, `~/.roforge`, plugin filenames, `SHIPDOCK_*` env names
  that already meant the cloud platform) is preserved as an alias.

## Known limits carried into ShipDock (stated, not hidden)

1. **ZSTD binary places** (Studio's current default) are inventoried but not
   decoded — pure-JS ZSTD is out of scope for a zero-dep CLI. Guidance is
   printed (re-save `.rbxlx` in Studio, or Rojo-build LZ4). XML is the
   lossless interchange ShipDock authors.
2. **Binary→XML conversion** carries decoded common property types only;
   structured values (CFrame rotation ids, sequences, Font, Content…) are
   dropped with an explicit warning count, never guessed.
3. **New binary places from scratch** need Rojo (or Studio save); ShipDock
   won't fabricate a `.rbxl`. It *can* edit script strings inside an
   existing one.
4. Static index analysis is regex-based (literal names/paths). It resolves
   the common literal `require`/lookup forms and says so; dynamic code is
   reported as unresolved, and `luau-analyze`/Studio runtime remain the
   deeper checks.
5. Protected/compiled script content (`Bytecode` props, locked sources) is
   never recovered or invented — reported as opaque byte counts.
