--[[
	ProfileBootstrap (ServerScriptService) — example wiring for
	ProfileService. Adjust paths/prices/migration to your game, keep the
	shape: PlayerAdded/PlayerRemoving + BindToClose, fail-closed load,
	server-side economy rules, intent-only remotes.

	Placement (Rojo): map your ServerScriptService folder here; with
	Rojo this file is a Script, ProfileService/ProfileStore are
	ModuleScripts beside it. Without Rojo, copy the three .luau files
	into ServerScriptService manually (names matter — ProfileService
	requires its sibling ProfileStore).
]]

local Players = game:GetService("Players")

local ProfileService = require(script.Parent.ProfileService)

local TEMPLATE = {
	Version = 1,
	CoinsCents = 0,
	Inventory = {},
	Settings = {
		Music = true,
		Assist = false,
	},
	Stats = {
		PlaySeconds = 0,
	},
}

-- v0 saves stored whole coins under `Coins`; v1 stores cents. Mutates the
-- loaded table in place; must not yield. Return a replacement table
-- instead if migrating is easier that way.
local function Migrate(data)
	if data.Version == 0 then
		local coins = data.Coins
		data.Coins = nil
		data.CoinsCents = (type(coins) == "number" and coins or 0) * 100
		data.Version = 1
	end
end

local function Validate(data)
	if type(data.CoinsCents) ~= "number" or data.CoinsCents < 0 or data.CoinsCents ~= data.CoinsCents then
		return false, "CoinsCents must be a non-negative number"
	end
	if type(data.Inventory) ~= "table" then
		return false, "Inventory must be a table"
	end
	return true
end

local service = ProfileService.New({
	StoreName = "PlayerData",
	Template = TEMPLATE,
	-- Server-side price list. Clients can only ever send an itemId
	-- intent; amounts from clients are never accepted anywhere.
	Prices = {
		Sword = 300,
		Shield = 500,
	},
	Migrate = Migrate,
	Validate = Validate,
	-- Default true: in Studio this uses ProfileStore.Mock (no persistence,
	-- never writes live keys). Live servers ignore this flag.
	MockInStudio = true,
	OnProfileLoaded = function(player, data)
		print(`[ProfileBootstrap] Loaded {player.Name} (CoinsCents={data.CoinsCents}) mock={service:IsMock()}`)
		-- Build player-facing state from server data here; only send
		-- clients the fields they are meant to see.
	end,
	OnProfileReleased = function(player)
		print(`[ProfileBootstrap] Released {player.Name}`)
	end,
})

Players.PlayerAdded:Connect(function(player)
	service:HandlePlayerAdded(player)
end)

Players.PlayerRemoving:Connect(function(player)
	service:HandlePlayerRemoving(player)
end)

-- Players already in-game when this script ran (hot reloads, late bind):
Players.PlayerAdded may have fired before the connection above existed.
for _, player in Players:GetPlayers() do
	task.spawn(function()
		service:HandlePlayerAdded(player)
	end)
end

game:BindToClose(function()
	service:Shutdown()
end)

--[[
	Remote wiring pattern (put handlers in your own server scripts;
	remote instances can be pre-placed in ReplicatedStorage):

		-- Client sends ONLY the intent (itemId). No amount, ever.
		BuyIntent.OnServerEvent:Connect(function(player, itemId)
			if type(itemId) ~= "string" then return end
			local ok, err = service:TryPurchase(player, itemId)
			if not ok then warn(`[Buy] rejected for {player.Name}: {err}`) end
			-- replicate the new (server-approved) state back to the client
		end)

	Never do this: Data.CoinsCents = clientSentAmount. The client is
	adversarial input; ProfileService:Update + server prices are the
	only path currency should ever take.
]]
