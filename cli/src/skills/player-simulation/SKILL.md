---
name: player-simulation
description: Simulate a player in Studio to test gameplay logic without a second client — handler tests with fake player tables, Play-Solo auto-drives, economy/profile assertions via forge_run + forge_output. Use when testing buy/sell/combat/save flows, verifying a feature end-to-end, or when multi-client testing isn't practical on this machine.
---

# Player simulation playbook (testing without a second client)

## Honest limits — read this first

There is **no headless Roblox client**. The real client needs a GPU, a signed-in
session, and the full engine; Roblox offers no API to spawn fake players, and
"bot client" tools from around the internet are ToS-violating, fragile, and
frequently malware. Don't suggest them.

What you CAN do, and what this playbook does: drive the game's **server logic**
the way a player would — call the same handlers, fire the same remotes (from a
real client context in Play Solo), mutate the same state — and assert the
results. This catches logic bugs (wrong prices, missing deductions, broken
saves, exploitable remotes). It does **not** replicate client feel, physics,
animation, or network replication. For that, only Studio's Test tab with real
clients tells the truth, and it is heavy — reserve it for final checks.

## Step 0 — read the contracts (never guess)

Before simulating anything, forge_read the code under test and note:

- Remote/Bindable names + handler signatures (what the client sends: item id?
  amount? position?)
- Prices/costs and where they're stored (attributes? leaderstats? module tables?)
- Player object shape the handlers use (`player:GetAttribute(...)`, `player.Name`,
  `player.UserId`, `FindFirstChild("leaderstats")`, …) — your fakes must match
- Persistence: ProfileStore Mock in Studio means saves assert in-memory only

`intel_remote_map` / `intel_impact` (place files) or forge_find + forge_read
(Studio) get you this fast. Write the contract down in your plan before running
anything.

## Pattern A — handler tests with fake player tables (default, lightest)

Runs in edit mode via forge_run. No Play session, no second client, works on a
weak PC. Best for: economy math, inventory logic, save/load round-trips,
remote handler validation.

1. `forge_checkpoint` first (you're about to run mutating test code).
2. Build a fake player in Luau matching the contract you read. A plain table
   with the fields/methods the handlers actually touch, e.g.:

```lua
local fake = {
  Name = "SimTester", UserId = -1001,
  _attrs = { Coins = 500 },
}
function fake:GetAttribute(k) return self._attrs[k] end
function fake:SetAttribute(k, v) self._attrs[k] = v end
-- add leaderstats etc. ONLY if the handlers you read use them
```

3. `require()` the game's handler module(s) the same way production code does
   and invoke the handler functions directly with the fake player + the exact
   arguments a client would send.
4. Assert state after each step (coins deducted once, item granted, duplicate
   fire rejected, overspend rejected). Print one line per check:

```lua
print("SIMTEST PASS buy_deducts_once")
print("SIMTEST FAIL overspend_blocked coins=" .. tostring(fake._attrs.Coins))
```

5. Read results with `forge_output`. **"No errors printed" is not a pass** —
   only explicit SIMTEST PASS lines count. A FAIL means fix the game code,
   re-run; only blame the harness after re-reading both.

Pitfalls: handlers that call `:FireClient(player, ...)` or index real
Instances will error on a table fake — that's a contract mismatch; either
extend the fake (record FireClient calls on it: `function fake:FireClient(...) end`)
or drop to Pattern B for that flow. Never weaken assertions to make the fake pass.

## Pattern B — Play-Solo auto-drive (one real client, driven by code)

For flows that genuinely need a client (RemoteEvent from the client side,
GUI wiring, ProximityPrompt, character movement):

1. `forge_checkpoint`.
2. Write a TEMPORARY test LocalScript (name it `ZZShipDockSimTest` so it's
   findable and deletable) into StarterPlayerScripts via forge_write_script.
   It should: wait for the character, teleport/walk the rig to the interact
   point, fire the real remotes / trigger the real prompts, wait for state
   changes, assert leaderstats/attributes/GUI state, and print SIMTEST lines.
   Keep it deterministic: `task.wait` on state predicates with timeouts, not
   fixed sleeps where avoidable.
3. Ask the user to press Play (or use the bridge's play controls if present),
   then read `forge_output` for the SIMTEST lines.
4. **Always clean up**: delete the ZZShipDockSimTest script (forge_remove or
   txn_rollback), restore any attributes/positions you changed, and confirm
   with forge_read that the place is back to its pre-test state. Test scripts
   must never ship.

## Pattern C — dummy rig for server-context checks (narrow)

When server code only needs a character's presence (Humanoid checks, tag
queries, touch-interest style logic), a minimal rig works:

```lua
local rig = Instance.new("Model"); rig.Name = "SimPlayer1"
local root = Instance.new("Part")
root.Name = "HumanoidRootPart"; root.Size = Vector3.new(2, 2, 1)
root.Anchored = true; root.Parent = rig
local hum = Instance.new("Humanoid"); hum.Parent = rig
rig.Parent = workspace
```

It is not a Player: leaderstats, remotes-as-client, and PlayerAdded paths
don't apply. Use only where the code under test reads character/Humanoid state.

## DataStore/ProfileStore notes

- In Studio without API access, ProfileStore runs on Mock: assert in-memory
  state and print it; don't claim persistence was verified.
- Never test against live DataStores with fake data. If the user wants a live
  save test, that's a published-place + real client job (Pattern B in a
  published place, or the Test tab).

## Weak-PC guidance (say this when relevant)

- Pattern A needs no Play session at all — editing + forge_run only. Prefer it.
- Pattern B is one Play-Solo client: far lighter than the Test tab's
  server + N clients. Prefer it over multi-client tests.
- The Test tab (real local server + clients, true replication) is the final
  check for replication-sensitive bugs — suggest it once, honestly labelled
  as heavy, when the flow involves replication/ownership/animation.

## Verification loop (every pattern)

1. Checkpoint → run scenario → `forge_output` SIMTEST lines.
2. Any FAIL or Lua error: read the implicated game code again, fix the
   **game**, re-run the same scenario. New harness code only when the harness
   demonstrably mis-simulates the client.
3. Report to the user: checks run, PASS/FAIL per check, and what remains
   unverified by design (client feel, replication, live DataStores).
4. Cleanup confirmed (test scripts removed, state restored) before declaring done.
