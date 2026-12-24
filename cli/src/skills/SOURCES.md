# Skill provenance

Every skill under `cli/src/skills/` is recorded here: what it is, where
it came from, and under what license. This follows the discipline used
by curated skill collections (e.g. mstack): one entry per skill, and any
externally sourced material recorded with repository, commit, date, and
license — never copied silently.

## Current skills (all authored for ShipDock, in-repo)

| Skill | Purpose | Origin |
|---|---|---|
| `character-player` | Player/character work: Humanoid stats, movement feel, respawn, character structure, attributes, leaderstats | Authored for ShipDock |
| `data-saves` | DataStoreService persistence: loading/saving, retries, session locks, leaderstats wiring | Authored for ShipDock |
| `monetization` | Gamepass/dev-product shops, pricing, purchase flow, premium perks | Authored for ShipDock |
| `obby-course` | Obby/obstacle-course games: platforms, lava, coins, checkpoints, moving platforms | Authored for ShipDock |
| `player-simulation` | Testing gameplay in Studio without a second client: fake-player handler tests, Play-Solo auto-drives, economy/profile assertions via `forge_run` + `forge_output` | Authored for ShipDock |
| `ui-hud-menus` | Roblox UI: ScreenGui, HUD readouts, buttons, menus, mobile controls | Authored for ShipDock |
| `visuals-presentation` | Visual polish with parts: colors, materials, neon, meshes, lights, decals, particles | Authored for ShipDock |

No third-party skill bodies are vendored as of 2026-12-21. ShipDock
itself is MIT (see repo root `LICENSE` files).

## Rule for future additions

If you add a skill adapted from an external source, append a row before
merging:

- repository URL **and commit** the copy was taken from,
- date checked/copied,
- the source license, with the license text kept in the skill folder,
- what you changed relative to the source.

Hand-edited copies drift from their sources; record the deltas here so
the next maintainer can re-derive the copy instead of guessing.
