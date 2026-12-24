# ProfileStore template (vendored upstream + ShipDock glue)

Session-locked player-profile persistence for Roblox, ready to drop into a
project. This directory contains:

| File | What it is |
|---|---|
| `ProfileStore.luau` | **Vendored upstream module, unmodified** (MAD STUDIO). Pin/provenance: `UPSTREAM.md`. License: `LICENSE` (Apache-2.0). |
| `ProfileService.luau` | ShipDock glue: fail-closed load, migration/reconcile/sanitize, draft-validate-commit mutations, intent-only purchases, session-loss kicks. |
| `ProfileBootstrap.server.luau` | Example ServerScriptService wiring (Players signals + BindToClose). |
| `ProfileService.spec.luau` | Lifecycle spec (26 checks) executed by ShipDock's test suite against the real vendored bytes. |
| `UPSTREAM.md` / `LICENSE` | Provenance pin + upstream license copy. |

## Placement

Keep `ProfileStore.luau`, `ProfileService.luau`, and
`ProfileBootstrap.server.luau` **in the same folder** (the glue requires its
sibling `ProfileStore`, the bootstrap requires its sibling
`ProfileService`). With Rojo, e.g.:

```json
{
  "name": "MyGame",
  "tree": {
    "$className": "DataModel",
    "ServerScriptService": {
      "$path": "src/ServerScriptService"
    }
  }
}
```

with the three files inside `src/ServerScriptService/` (or a subfolder —
siblings are what matters, adjust the bootstrap's require if you nest
`ProfileService` elsewhere). Without Rojo, copy them into
`ServerScriptService` manually, preserving the `.server.luau` script name.

Then edit `ProfileBootstrap.server.luau`: template fields, prices, `Migrate`
for your schema versions, `Validate`, and your remote intent handlers.

## Security rules (non-negotiable)

- **Server-only.** These modules must never be required from a LocalScript.
  DataStore keys are derived server-side from `player.UserId`.
- **Clients send intents, never amounts.** A remote payload is untrusted
  input. Prices/balances/checks live on the server (`TryPurchase` shape);
  never assign `Profile.Data` fields from client-sent values. Route all
  economy mutations through `ProfileService:Update`.
- **Mock never persists.** `MockInStudio` (default true) uses
  `ProfileStore.Mock` in Studio only, so testing can never write live keys.
  Live servers must never run on Mock. ShipDock's `profile_store_audit`
  flags unguarded `.Mock` uses, direct `DataStoreService` access outside
  the vendored module, and hardcoded credentials.
- **Locking ≠ encryption ≠ anti-cheat.** ProfileStore's session locking
  stops two servers owning one profile at once. It does not encrypt data
  and does not stop a modified client sending crafted intents — server-side
  validation does that.
- **Mutators must not yield.** `Update` draft-validate-commit assumes
  synchronous mutators; ProfileStore's save guarantee ends at the first
  yield.

## Known library behaviours (verified against the pinned build)

- `ProfileStore` auto-falls back to in-memory mocking when DataStores are
  unreachable at module load (`DataStoreState` ≠ `"Access"`). On a live
  server that means silent non-persistence — monitor
  `ProfileStore.DataStoreState` in production if that matters to you.
  (`ProfileService:IsMock()` reports only the Studio-Mock selection.)
- Passing a `Cancel` condition to `StartSessionAsync` disables the
  library's internal start-session timeout. The glue therefore enforces
  its own per-attempt deadline (`LoadTimeoutSeconds`, default 30) inside
  the cancel condition — loads fail closed (kick) instead of retrying
  through an outage forever.
- Session identity is `(PlaceId, JobId)`: a second server stealing a
  profile politely publishes an end-session message; the displaced
  server's profile releases and the glue kicks the player to rejoin.

## Running the spec

ShipDock's test suite (`cli/test/profilestore.test.js`) builds a runner
that embeds `ProfileStore.luau` + `ProfileService.luau` as long-string
globals (`__SHIPDOCK_PROFILESTORE_SRC`, `__SHIPDOCK_PROFILEGLUE_SRC`),
concatenates `ProfileService.spec.luau`, and executes it under the Luau
CLI — exit 0 and `SPEC RESULT: 26/26 checks passed` on success. Manual
equivalent: create that runner yourself (plain Luau has no file IO), then
`luau runner.luau`. The spec covers: Mock load/defaults, intent purchase
+ validation/atomicity, autosave persistence, leave/rejoin, v0→v1
migration + reconcile, two-server polite takeover kick, outage
fail-closed kick, and shutdown. It runs entirely against in-memory fakes
— never live keys.

## Updating the vendored module

See `UPSTREAM.md`: replace `ProfileStore.luau` wholesale (never edit it),
update the pin table, re-run the spec (`npm test` in the ShipDock repo)
before shipping.
