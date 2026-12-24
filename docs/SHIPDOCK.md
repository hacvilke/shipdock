# ShipDock — architecture & workflow

ShipDock (formerly **RoForge** — same local engine, evolved) is a
**local-first AI development environment for complete Roblox games**. You
load a game, describe the work ("redesign inventory, add trading, fix the
shop, update the UI, test it, prepare publishing"), and the agent inspects
the actual project, plans, edits, builds, verifies, and only then reports
done. RoForge's working foundation (local CLI/TUI agent, providers, bridge
plugin, MCP tier, Rojo project tools, skills, ShipDock Cloud integration)
is preserved; ShipDock adds the missing core: **understanding and editing
Roblox place files locally, without Studio open**.

See `docs/SHIPDOCK_AUDIT.md` for the KEEP/IMPROVE/REPLACE/BUILD/REMOVE
audit this design is based on.

## Surfaces (most-local first)

```
┌────────────────────────────── your machine ──────────────────────────────┐
│  shipdock CLI/TUI (Node, zero deps)                                       │
│  ┌────────────────────────────────────────────────────────────────────┐  │
│  │  1. PLACE ENGINE  cli/src/place/                                     │  │
│  │     xml.js      .rbxlx/.rbxmx parse+serialize (lossless raw props)   │  │
│  │     binary.js   .rbxl/.rbxm LZ4 decode + string-PROP surgery         │  │
│  │     binary-write.js  native .rbxl/.rbxm serializer (LZ4/ZSTD/none)    │  │
│  │     index.js    scripts, require graph, remotes, datastores, lint    │  │
│  │     extract.js  place ⇄ editable workdir (.lua/.shipdock.json)       │  │
│  │     build.js    validate → serialize → re-parse verify (+ rojo)      │  │
│  │     publish.js  Roblox Open Cloud place versions                     │  │
│  │  2. PROJECT TOOLS  Rojo files on disk (project_*, luau_analyze)      │  │
│  │  3. TASK SYSTEM    task_create/update/verify (.shipdock/tasks.json)  │  │
│  │  4. STUDIO (when connected)                                          │  │
│  │     forge_*  Bridge plugin (polling, 127.0.0.1:8790)                 │  │
│  │     studio_* built-in MCP (localhost:3004)                           │  │
│  │  5. SHIPDOCK CLOUD (optional, hosted build/test/publish platform)     │  │
│  └────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────┬───────────────────────────────────┘
                                       │ BYOK only to your model provider
                                       ▼
```

Studio is used for what genuinely needs Studio — viewport vision
(`forge_viewport`), runtime checks (`forge_run` + `forge_output`), live
scene inspection — not as a prerequisite for reading/editing/building a
place.

## Place formats: what works, exactly

| Format | Read | Edit scripts | Full serialize | Notes |
|---|---|---|---|---|
| `.rbxlx` / `.rbxmx` (XML) | ✅ full tree, props, sources | ✅ | ✅ lossless round-trip* | Studio "Save to File → XML". Open Cloud accepts `.rbxlx` for publishing. |
| `.rbxl` / `.rbxm` (binary, LZ4 or uncompressed chunks) | ✅ hierarchy, names, sources, every documented prop type (Phase 3B) | ✅ native serializer (+ string-PROP surgery for in-place edits) | ✅ | Rojo writes LZ4. Unknown future types stay opaque-with-warning — never dropped silently. |
| `.rbxl`/`.rbxm` (binary, **ZSTD** chunks — Studio's current default) | ✅ full decode via optional `zstd` CLI (`SHIPDOCK_ZSTD_BIN` override); without it, header + chunk inventory + guidance | ✅ native serializer (ZSTD via CLI) | ✅ | Node 20 has no `node:zlib` zstd and pure-JS FSE/Huffman is out of zero-dep scope — same external-binary precedent as rojo/luau-analyze. Never a guessed decode. |
| binary → XML conversion | ✅ all decoded types (CFrame matrices via the spec table, UniqueId hex, sequences, Font, Content, AssetContentMap JSON) | — | ✅ | Only bundle-only AssetContentMaps and CFrames with undefined rotation ids drop, **with warning counts**. Keep the `.rbxl` as source of truth for those. |

\* Untouched property elements are re-emitted byte-for-byte, so types
ShipDock doesn't model (AttributesSerialize, future Studio types) survive.
Binary format implementation follows the community rbx-dom spec
("Roblox Binary Model Format, Version 0"): META/SSTR/INST/PROP/PRNT/END
chunks, interleaved transformed arrays, Roblox float format.

Protected or compiled content is never recovered or invented: `Bytecode`
properties pass through verbatim (raw bytes retained base64 in the model,
re-emitted as-is, never interpreted; written files carry no `SIGN` chunk,
so preserved bytecode stays inert). Locked/unavailable sources stay
unavailable.

## The editable representation (extract → edit → pack)

```
shipdock extract game.rbxlx work/        # or from .rbxl (LZ4)
  work/ServerScriptService/GameMain.server.lua
  work/ServerScriptService/GameMain.shipdock.json   (extra props, if any)
  work/ReplicatedStorage/ShopRemote.instance.json
  work/shipdock.place.json  work/default.project.json
...edit .lua files with any editor / the agent's project tools...
shipdock build work --base game.rbxlx -o game.rbxlx   # pack onto base, verify
shipdock build work --base game.rbxlx -o game.rbxl    # via rojo, if installed
```

Pack preserves everything not mentioned in the workdir verbatim from the
base place, updates script sources/properties, creates new instances from
new files (`.server.lua`→Script, `.client.lua`→LocalScript, `.lua`→
ModuleScript, dir→Folder, class from `.shipdock.json`), and **never deletes
silently** — missing files are reported; `--prune` opts into deletion.
`default.project.json` is generated best-effort (structure + script paths)
so `rojo build` also works on an extracted dir; property fidelity lives in
the `.shipdock.json` files and the lossless `shipdock build` path.

## AI workflow (what the agent is instructed to do)

1. `task_create` with the place file → baseline script hashes snapshotted.
2. `place_inspect` / `project_tree` — understand the whole game first:
   require graph, remotes (existing + code-created), DataStores, UI roots,
   warnings. Integrate with existing systems; don't duplicate them.
3. Checkpoint (`forge_checkpoint` in Studio, or file baseline/diff on disk).
4. Edit via `place_write_script` / project tools / workdir pack.
5. Verify with evidence: re-inspect + `place_diff`, `luau_analyze` /
   build, `forge_viewport` + `forge_output` in Studio when visuals or
   runtime matter.
6. `task_verify` — mechanical: items done + place validates + scripts
   diffed vs baseline (a removed script fails). Only PASS marks done.
7. Publish **only when asked**: `publish_place` (Open Cloud, direct) or
   `shipdock_build` (ShipDock Cloud platform).

## Publishing — two supported paths

| Path | Tool/CLI | Credential | Target |
|---|---|---|---|
| Roblox Open Cloud (direct) | `publish_place`, `shipdock publish` | `ROBLOX_OPEN_CLOUD_API_KEY` (+ universe/place ids), user-owned key with publish permission | `POST https://apis.roblox.com/universes/v1/{universeId}/places/{placeId}/versions?versionType=Published\|Saved`, `.rbxl`/`.rbxlx` body, returns versionNumber |
| ShipDock Cloud platform | `shipdock_build` / `shipdock_status` | `SHIPDOCK_URL` + `SHIPDOCK_MACHINE_TOKEN` + workspace | hosted build→lint→headless tests→publish pipeline |

Version restore: Open Cloud place versions are managed in Creator
Dashboard; ShipDock Cloud runs keep stage logs/results. ShipDock itself
never touches credentials beyond sending the key to its intended API
(Open Cloud key → `apis.roblox.com` only; model keys → provider only).

## Interface decision: extend the TUI, don't replace it

RoForge's TUI already has a flicker-free LiveRegion renderer, streaming
markdown, numbered expandable tool output, approval prompts, and slash
commands. Replacing it with a web IDE would discard working infrastructure
and break the zero-backend/local-first property. ShipDock therefore
**extends** it: ShipDock branding, `/place` (index panel for a place file),
`/doctor`, `/tasks`, plus the full `inspect/extract/build/diff/publish/
tasks/doctor` CLI surface for scripting. A graphical explorer/editor pane
can be layered later on the same `cli/src/place/` engine + bridge without
changing the core — the engine is UI-independent by design.

## Phase 2 — intelligence, agent depth, file-engine fidelity (0.5.0)

`place_inspect` output is now a **project-intelligence** layer, not just a listing:

- **Relationships** — requires, code-creates, remote operations, containment; each with
  `evidence: "static"` and confidence (`static-literal` for string/variable-resolved
  names, `static-heuristic` for identifier-as-name fallsbacks). `"runtime-confirmed"`
  is reserved for facts merged from a live Studio session (`place_import_runtime`
  overlays `forge_run` GUI observations; only UI entries can be upgraded this way).
- **Remote cross-links** — who fires/listens/invokes each RemoteEvent/RemoteFunction/
  Bindable; dangling fires, missing `OnServerInvoke` (deadlock), client DataStore
  access, code-created duplicates, and unresolvable lookups are warnings with the
  offending script named. Property/signal chains are excluded from lookup warnings.
- **Systems** — scripts+remotes+UI grouped by shared relationships/name tokens
  (heuristic; verify by reading members).
- **Context queries** — `place_query_context` / `shipdock context "<words>"` ranks
  relevant scripts/remotes/UI and attaches dependency closure (requires, required-by,
  same-remote peers, services, DataStores) plus suggested first reads. The agent is
  instructed to use it before non-trivial edits.

File engine upgrades:

- **ZSTD** binary places decode through the optional `zstd` CLI when installed
  (`SHIPDOCK_ZSTD_BIN` overrides the binary). Trade-off, deliberately: Node 20 has no
  `node:zlib` zstd, and a pure-JS FSE/Huffman decoder is large and risky; the
  zero-dependency core stays pure-JS for LZ4/uncompressed, following the existing
  rojo/luau-analyze external-tool precedent. Without the CLI: inventory + guidance,
  never a guessed decode. `shipdock doctor` reports which mode is active.
- **binary→XML** conversion follows the rbx-dom XML spec exactly (CoordinateFrame
  children, UDim2 XS/XO/YS/YO, Rect2D, flattened sequences, Color3uint8 packing, Font
  style names, OptionalCoordinateFrame). Values with no faithful XML form (rotation-id
  CFrames, UniqueId) are dropped with a counted warning.
- **Merging** — `shipdock merge <place> <model> --into <path>`: clash-safe model import
  (error/suffix/replace), container creation reported, referents renumbered.

Quality & workflow:

- `shipdock lint` / `place_lint` — validation + intelligence warnings + luau-analyze
  when present; always prints what remains unverified (runtime, visuals).
- Tasks snapshot baseline **warnings**; verification fails on new warnings.
  `task_plan` seeds a checklist from context ranking + in-scope warnings;
  `task_resume` recovers interrupted work; `task_report` emits the final
  changed/passed/unresolved report. CLI: `tasks plan|update|verify|report|resume`.
- The agent loop detects identical repeated failing calls and instructs the model to
  change approach with inspection evidence instead of retrying verbatim.

Still deliberately not claimed: runtime behavior and visuals (Studio Play /
`forge_viewport` territory) and protected-bytecode recovery/decryption.

Phase 3 Milestone A (0.6.0) added the native binary serializer
(`cli/src/place/binary-write.js`): full model → .rbxl/.rbxm with LZ4
(built-in encoder), ZSTD (optional CLI), or uncompressed, PRNT in Studio's
post-order. SharedString props emit as plain String by default (rbx-dom
rejects 0x1c — verified; `{ sharedStrings: "shared" }` opts into the SSTR
form). Milestone B (0.7.0) completed type fidelity: CFrame rotation-id ↔
matrix via the spec's snapped-rotation table (`cframe.js`, verified against
Rojo-built fixtures), Content (0x22 pooled sources), AssetContentMap
(0x23, binary + XML/JSON forms), Bytecode pass-through, UniqueId XML hex
with the Random bit-rotation (Rojo-verified vectors), and XML enum tokens
(numeric per spec; named via Rojo-extracted Material/Shape/RunContext
tables). XML files — including Studio-style ones the Milestone A writer
refused — now build to binary through the same path. Anything still
unencodable (opaque unknown types, unknown named enum tokens, dangling
referents, malformed shapes) fails the build listing every offending
instance+property; nothing is silently dropped.

Phase 3 Milestone C (0.8.0) added multi-file transactions
(`cli/src/transactions.js`, agent tools `txn_apply` / `txn_rollback` /
`txn_recover` / `txn_list`, CLI `shipdock txn …`): related edits across
files apply as one all-or-nothing unit — preview (dry-run builds place ops
to temp files and diffs them), sha256 conflict detection (outsider changes
abort the transaction and are preserved), backups under
`.shipdock/backups/<id>/`, post-write verification (re-parse + validate +
no new warnings vs baseline), automatic rollback on any failure, and a
write-ahead journal (`.shipdock/transactions/`) so an interrupted apply can
be recovered with `shipdock txn recover`. Single-file writes remain
available but skip backups; the agent prompt steers batches to transactions.

Phase 3 Milestone D (0.9.0) added Studio synchronization for script
sources (`cli/src/sync.js`, agent tools `studio_sync_plan` /
`studio_sync_apply` / `studio_sync_status` / `studio_sync_recover`, CLI
`shipdock sync status`): a three-way hash classification (file vs Studio
vs last-synced baseline) drives pushes and pulls — pushes go to live
Studio over the bridge tier after a checkpoint, pulls land in the file
through one Milestone-C transaction with backups and verification.
Divergences (both-changed, first-sync differences, deletions) are
conflicts: reported and refused unless an explicit file-wins/studio-wins
policy is given. Applies are journaled before the first transfer, and an
interrupted sync recovers by roll-forward re-planning. The file side is
always a static snapshot and the Studio side is observed at snapshot
time; only script sources sync — instance/property drift is out of scope.

Phase 3 Milestone E (0.10.0) added project intelligence
(`cli/src/intel.js`, agent tools `intel_functions` / `intel_impact` /
`intel_remote_map` / `intel_gui_map` / `intel_unused` /
`intel_context`): a function-level dependency graph built by a lexical
Luau scanner over the static index — named functions, resolved intra-
and cross-module call edges, remote senders/listeners attributed to
enclosing functions, GUI elements linked to referencing scripts, and
dead-code candidates (unrequired modules, unreferenced locals, unwired
GUI) — every finding carrying line-level evidence and a confidence,
with impact analysis propagating weakest-link confidence along
dependency paths. All of it is static evidence; dynamic
requires/names surface as caveats rather than silent gaps.

Phase 3 Milestone F (0.11.0) adds ProfileStore integration:
`cli/templates/profilestore/` holds the vendored, pinned, byte-identical
upstream ProfileStore (MAD STUDIO, Apache-2.0, commit `45c9847…`,
SHA-256 `ad437372…c95f`) plus `ProfileService` glue (fail-closed load,
draft-validate-commit mutations, intent-only purchases,
migration/sanitize), bootstrap wiring, and a 26-check lifecycle spec
executed under the Luau CLI against mocks. `profile_store_scaffold`
copies the template into projects; `profile_store_audit` flags unguarded
`Mock` / direct `DataStoreService` / hardcoded credentials. Mock is
Studio-only and never persists; session locking is not encryption or
anti-cheat. Live Studio/DataStore verification remains Milestone G.

Phase 3 Milestone G (0.12.0) is the production-verification close-out:
full CLI/server/spec suites re-run green (CLI 235 pass / 1 pre-existing
skip, server 21/0), recovery drills re-verified, a re-runnable perf probe
(`scripts/phase3-perf.mjs`) baselined on the shipped fixtures, and a CLI
end-to-end smoke (inspect → extract → build → diff) that caught and fixed
one real defect — packed script sources (`ProtectedString` recs) being
dropped by binary→XML conversion — with a regression test. No live
Studio/DataStore pass was possible in the verification environment (no
Studio binary, no Roblox credentials); ProfileStore live behaviour, the
Studio sync round-trip, and Open Cloud publish remain to be verified
against a real place. Phase 3 (A–G) is complete at 0.12.0.

Phase 4 Milestone A (0.13.0) is live-integration verification. The
verification environment has no Roblox Studio and no credentials, so
live items remain OPEN (checklist in `PHASE4_PROGRESS.md`) and nothing
is claimed live. What was verified: baseline suites unchanged
(235 pass / 1 skip, server 21/0); the Open Cloud publish endpoint,
auth scope (`universe-places:write`), content types and response shape
in `cli/src/place/publish.js` match the current official Creator Hub
docs; and every live boundary fails closed and honestly when its
dependency is absent (bridge 401/disconnected health, clean publish
refusal without a key, no `forge_*` tools without a bridge, honest
sync ERROR). No source changes were made.

Phase 4 Milestone B (0.14.0) universalises the AI provider layer:
`cli/src/providers/` now implements one adapter contract (streaming /
tools / discovery / usage / vision capabilities) across Anthropic,
Gemini, OpenAI, Groq, OpenRouter, keyless local OpenAI-compatible
servers (Ollama/LM Studio), and arbitrary user-configured compatible
endpoints, with a classified error taxonomy (`errors.js`) that never
carries key material. Routing precedence is explicit pin → per-task
model (`taskModels`) → configured/auto → `fallbacks`, always shown with
its reason; fallback switches are announced, never silent. Model ids
are discovered live (`shipdock providers --models`), context windows
are surfaced only when providers report them, and no model names are
hardcoded outside the single overridable registry table. Verified via
mock servers/fake fetch (no live keys or local server in the
verification environment); Milestone A's live items remain OPEN.

Phase 4 Milestone C (0.15.0) adds intelligent context and token
management: `cli/src/context.js` provides labelled token estimation,
evidence-preserving history compression (window-aware when a window is
known, legacy turn/char caps otherwise — dropped turns leave a digest of
objectives, unresolved errors, tools used, and decisions), error-aware
tool-result truncation, and intel-pack budgeting via `intel_context`
`budgetTokens`. `cli/src/memory.js` persists a bounded per-project
journal (objective, files inspected/changed, findings, problems, last
successful operation) whose summary alone is injected into fresh
sessions. The token dashboard (session status + `context_dashboard`
tool) separates provider-reported input/output/cached tokens from
chars/4 estimates, shows window utilization only when a window is
known, and reports cost only from the config pricing table — estimates
are always labelled, unknowns stay unknown. Verified with fake
providers/mocks; no live calls; Milestone A's live items remain OPEN.

Phase 4 Milestone D (0.16.0) adds the tool execution engine
(`cli/src/toolrun.js`): every agent tool call is schema-validated,
risk-classified (read/write/destructive), and executed under policy —
per-call timeouts (`toolTimeoutMs`, default 120s), a per-turn call cap
(`maxToolCallsPerTurn`, default 24), exactly one retry for
transiently-failed read calls only (mutations never auto-retry), and
controlled parallelism for consecutive allowlisted read tools (results
keep call order; writes are barriers; `forge_*` bridge tools never run
in parallel by default). Destructive calls — publishing, delete-shaped
tools, whole-project targets — always prompt for confirmation, even
under `approve=yolo` or remembered approvals, and are declined
(fail-closed) in headless runs with no interactive prompter. Config env:
`SHIPDOCK_TOOL_TIMEOUT_MS`, `SHIPDOCK_MAX_TOOL_CALLS`. Verified with
mock tools; no live calls; Milestone A's live items remain OPEN.

Phase 4 Milestone E (0.17.0) adds secure credential management: all
secrets (AI provider keys, the Roblox Open Cloud key, search/ShipDock
Cloud tokens) live in a dedicated vault file
(`<configDir>/credentials.json`) split into `ai`/`roblox`/`generic`
namespaces, instead of plaintext config fields. The vault is PLAIN
(0600 permissions, and honestly labelled PLAINTEXT everywhere) or
ENCRYPTED at rest with scrypt + AES-256-GCM
(`$SHIPDOCK_VAULT_PASSPHRASE` or an interactive prompt; no fallback
secret, no silent downgrade). Resolution is env > vault > legacy
config field, so existing installs keep working; `shipdock credentials
migrate` moves legacy plaintext keys (including nested env-style
copies) into the vault and scrubs config.json, and `login` now writes
to the vault directly. Manage it with `shipdock credentials
list|set|remove|encrypt|decrypt|migrate`; listings, `doctor`, and
`providers` show names and key sources (`key: env|vault|config`) only —
never values — and agent tools deliberately have no vault access, so
keys never enter prompts or tool results. Verified with fake
credentials in temp config dirs; no live calls; Milestone A's live
items remain OPEN.

Phase 4 Milestone F (0.18.0) productionizes Open Cloud publishing on
the re-verified contract (`POST /universes/v1/{universeId}/places/{placeId}/versions?versionType=Published|Saved`, documented errors 400/401/403/404/409/500): `cli/src/place/publish.js` validates locally before any upload — extension, existence, non-empty, the documented 10 MiB size limit, and a full place parse (ZSTD binaries upload as-is with a warning; EditableImage/EditableMesh/PartOperation/SurfaceAppearance/BaseWrap instances warn because the API does not update them) — uploads with a 300s timeout, and reports success ONLY when Roblox confirms a numeric `versionNumber` (a 200 without one is UNCONFIRMED, never success). HTTP failures map to typed, credential-free errors (401 key/scope, 403 publish-not-allowed, 404 ids, 409 place-not-in-universe or publish limit) with the key redacted even from server-echoed text. Authorization stays explicit: the `publish_place` tool remains destructive-gated, and the CLI requires a typed confirmation — or `--yes` — for LIVE publishes, while `--saved` stages a private version with no live effect. The key resolves env > vault (`roblox/openCloudApiKey`) > config. Verified with mocked fetch only; no live publishes; Milestone A's live items remain OPEN.

Phase 4 Milestone G (0.19.0) closes Phase 4 with an evidence-driven
DX/code-quality sweep (no behaviour changes): the scaffold test's
phantom-skip hack (`test.skip?.call?.(null)`, which made suite totals
flap ±1) is replaced with a proper `t.skip()` so counts are
deterministic; a `.gitignore` bug is fixed (`bin/` also ignored new
files under `cli/bin/` — now root-only `/bin/`, plus `.shipdock/` for
project-local state); thirteen proven-dead exports are removed
(zero references including tests, cascade-checked; 42 internal-only
exports kept as module API); and the docs are corrected against the
actual CLI surface (CLI.md login→vault row, local/compatible provider
rows, current OpenRouter free model, missing `credentials`/`demo`/
`scaffold` rows; README provider/test-count claims and publish
quick-start; SECURITY.md CLI key-custody section). Startup was
profiled (`--version` ~115ms, `tools` ~210ms, `doctor` ~170ms — Node
startup dominates, no pathology found), and packaging verified
(`npm pack --dry-run` ships the entry point and all Phase 4 modules).
**Phase 4 is complete** except Milestone A's live items, which remain
OPEN pending user-supplied Studio + scoped test credentials.

## Compatibility

`roforge` remains a fully working alias (same binary): commands, config
(`~/.roforge` honored, `ROFORGE_*` env honored), plugin file
(`RoForgeBridge.rbxm`), and `forge_*` tool names are unchanged. New
installs use `shipdock`, `~/.shipdock`, and `SHIPDOCK_*` env where added.
