--[[
	ProfileService — ShipDock glue over the vendored ProfileStore module
	(pinned upstream: see UPSTREAM.md in this directory).

	SECURITY DOCTRINE (read before wiring remotes to this):
	  • This module is SERVER-ONLY. Never require it from a LocalScript.
	  • DataStore keys are derived server-side from player.UserId only.
	    Never build a key from anything a client sends.
	  • Clients send INTENTS ("buy item X"), never amounts. Prices,
	    balances, and checks live here on the server (see TryPurchase).
	    A RemoteFunction payload is untrusted input, always.
	  • Mutations go through :Update() (draft → validate → commit).
	    Mutator functions MUST NOT yield: ProfileStore's save guarantee
	    ends at the first yield, and a yielded mutator can interleave
	    with the autosave loop.
	  • Session locking (ProfileStore) is NOT encryption and NOT
	    anti-cheat: it prevents two servers owning one profile at once.
	    It does not stop a modified client from sending crafted intents
	    — validation here is what stops those from mattering.
	  • Mock stores never persist. Mock is selected only in Studio and
	    only when config.MockInStudio is not false. Production servers
	    must never run on Mock — audit with shipdock's
	    profile_store_audit tool.

	Load flow (fail-closed): StartSessionAsync with retries → kick on
	failure (never play on template-only data) → AddUserId → Reconcile →
	migrate older Version → sanitize corrupt field types → optional
	config.Validate → ready. A save from a NEWER Version than this
	server's template fails closed (kick) instead of overwriting it.

	Nowhere does this file touch Roblox globals at load time, so the
	lifecycle spec (ProfileService.spec.luau) can inject fakes and run
	it under plain Luau. In Studio, deps default to the real services
	and the sibling ProfileStore.luau module.
]]

local ProfileService = {}
ProfileService.__index = ProfileService

local function deepCopy(value, depth)
	depth = depth or 0
	if type(value) ~= "table" or depth > 32 then
		return value
	end
	local copy = {}
	for k, v in pairs(value) do
		copy[k] = deepCopy(v, depth + 1)
	end
	return copy
end

local function isFiniteNumber(value)
	return type(value) == "number" and value == value and value ~= math.huge and value ~= math.huge * -1
end

-- Reset any field whose type contradicts the template (corrupt saves,
-- hand-edited keys, partial writes) back to the template default, and
-- strip values DataStore cannot serialize (functions/userdata).
local function sanitizeAgainst(data, template, depth)
	depth = depth or 0
	if depth > 16 then
		return
	end
	for k, v in pairs(data) do
		local tv = type(v)
		if tv == "function" or tv == "userdata" or tv == "thread" then
			data[k] = nil
		end
	end
	for k, tv in pairs(template) do
		if type(tv) == "table" and type(data[k]) == "table" then
			sanitizeAgainst(data[k], tv, depth + 1)
		elseif type(data[k]) ~= type(tv) then
			data[k] = deepCopy(tv)
		elseif type(tv) == "number" and not isFiniteNumber(data[k]) then
			data[k] = deepCopy(tv)
		end
	end
end

--[[-----------------------------------------------------------------------
	ProfileService.KeyForUserId(userId) -> string
	Server-side key derivation. userId MUST come from the server-side
	Player object (player.UserId), never from a client payload.
]]
function ProfileService.KeyForUserId(userId)
	assert(
		type(userId) == "number" and userId > 0 and math.floor(userId) == userId,
		"KeyForUserId: userId must be a positive integer derived server-side"
	)
	return "Player_" .. tostring(userId)
end

--[[-----------------------------------------------------------------------
	ProfileService.New(config, deps?) -> ProfileService

	config:
	  StoreName       [string]  DataStore name (version it: changing the
	                              name abandons old saves — version via
	                              Template.Version + Migrate instead)
	  Template        [table]   Default Profile.Data for new profiles.
	                              Must contain Version = <number>.
	  Prices          [table?]  itemId -> price (server-side only,
	                              used by TryPurchase)
	  Migrate         [fn?]     fn(data) — mutate loaded data from an
	                              older Version up to Template.Version.
	                              Must not yield. Throwing fails closed.
	  Validate        [fn?]     fn(data) -> ok [bool], err [string?]
	                              Runs on load and on every Update commit.
	  MockInStudio    [bool?]   Default true: use ProfileStore.Mock in
	                              Studio so testing never writes live keys.
	  LoadAttempts    [number?] StartSessionAsync retries (default 3)
	  LoadTimeoutSeconds [number?] Per-attempt load budget; the cancel
	                  condition given to ProfileStore also fires when
	                  this elapses (default 30). REQUIRED for sanity:
	                  passing any Cancel disables ProfileStore's own
	                  START_SESSION_TIMEOUT, so without a deadline a
	                  permanent outage would retry forever.
	  OnProfileLoaded [fn?]     fn(player, data)
	  OnProfileReleased [fn?]   fn(player) — session ended (any reason)

	deps (injection for tests; omit in Studio):
	  ProfileStore    module table (default: require sibling ProfileStore.luau)
	  Store           pre-built ProfileStore object (skips ProfileStore.New;
	                  share one object when seeding/testing a store)
	  RunService      object with :IsStudio() (default: game service)
	  Wait            fn(seconds) (default: task.wait)
]]
function ProfileService.New(config, deps)
	config = config or {}
	deps = deps or {}
	assert(type(config.StoreName) == "string" and config.StoreName ~= "", "ProfileService.New: config.StoreName is required")
	assert(type(config.Template) == "table", "ProfileService.New: config.Template table is required")
	assert(type(config.Template.Version) == "number", "ProfileService.New: config.Template.Version (number) is required")

	local self = setmetatable({}, ProfileService)
	self._template = config.Template
	self._prices = config.Prices or {}
	self._migrate = config.Migrate
	self._validate = config.Validate
	self._onLoaded = config.OnProfileLoaded
	self._onReleased = config.OnProfileReleased
	self._loadAttempts = math.max(1, config.LoadAttempts or 3)
	self._loadTimeout = config.LoadTimeoutSeconds or 30
	self._closed = false
	self._profiles = {} -- userId -> {player, profile, dead}
	self._wait = deps.Wait or function(seconds)
		task.wait(seconds)
	end

	local ProfileStore = deps.ProfileStore
	if not ProfileStore and not deps.Store then
		local ok, mod = pcall(function()
			return require(script.Parent.ProfileStore)
		end)
		if not ok then
			error(
				"ProfileService: could not require the sibling ProfileStore.luau module ("
					.. tostring(mod)
					.. "). Place ProfileStore.luau beside ProfileService.luau, or inject deps.ProfileStore."
			)
		end
		ProfileStore = mod
	end

	local runService = deps.RunService
	if not runService then
		pcall(function()
			runService = game:GetService("RunService")
		end)
	end

	local store = deps.Store or ProfileStore.New(config.StoreName, self._template)
	local useMock = false
	if config.MockInStudio ~= false and runService and runService.IsStudio and runService:IsStudio() then
		useMock = true
	end
	self._store = useMock and store.Mock or store -- store.Mock chosen ONLY when RunService:IsStudio() returned true above
	self._isMock = useMock
	if useMock then
		warn(
			`[ProfileService] Store "{config.StoreName}" is using ProfileStore.Mock (Studio) — data will NOT persist.`
		)
	end
	return self
end

function ProfileService:IsMock()
	return self._isMock
end

function ProfileService:_validateData(data)
	sanitizeAgainst(data, self._template)
	if self._validate then
		local ok, err = self._validate(data)
		if not ok then
			return false, err
		end
	end
	return true
end

function ProfileService:_endEntry(entry, intentional)
	if entry.dead then
		return
	end
	entry.dead = true
	if self._profiles[entry.player.UserId] == entry then
		self._profiles[entry.player.UserId] = nil
	end
	pcall(function()
		entry.profile:EndSession()
	end)
	if self._onReleased then
		pcall(self._onReleased, entry.player)
	end
end

function ProfileService:_onSessionEnded(player, entry)
	-- Fires for remote steals and same-server duplicates alike. Intentional
	-- ends (leaving, shutdown) set entry.dead first and never reach here.
	if entry.dead or self._closed then
		return
	end
	warn(`[ProfileService] Profile session ended for {player.Name} ({player.UserId}) — session moved or was released elsewhere`)
	entry.dead = true
	if self._profiles[player.UserId] == entry then
		self._profiles[player.UserId] = nil
	end
	if self._onReleased then
		pcall(self._onReleased, player)
	end
	if player.Parent ~= nil then
		player:Kick("Your profile session ended on another server. Please rejoin. (Progress up to the last save is intact.)")
	end
end

--[[-----------------------------------------------------------------------
	HandlePlayerAdded(player) -> Profile? (nil if the player was kicked)
]]
function ProfileService:HandlePlayerAdded(player)
	if self._closed then
		return nil
	end
	local userId = player.UserId
	local key = ProfileService.KeyForUserId(userId)

	local profile = nil
	for attempt = 1, self._loadAttempts do
		local deadline = os.clock() + self._loadTimeout
		profile = self._store:StartSessionAsync(key, {
			Cancel = function()
				-- Player left, or our own deadline elapsed. The deadline
				-- matters: supplying Cancel disables ProfileStore's
				-- internal START_SESSION_TIMEOUT, so an unbounded cancel
				-- condition would retry through a permanent outage
				-- forever instead of failing closed.
				return player.Parent == nil or os.clock() >= deadline
			end,
		})
		if profile then
			break
		end
		if player.Parent == nil then
			return nil -- left during load; nothing to kick, nothing to save
		end
		if attempt < self._loadAttempts then
			self._wait(attempt * 2)
		end
	end

	if not profile then
		-- Fail closed: never let a player play on (and eventually save)
		-- template data in place of their real profile.
		player:Kick("Your profile data failed to load. Please rejoin. (If this keeps happening, contact the developers.)")
		return nil
	end

	profile:AddUserId(userId)
	profile:Reconcile()

	local templateVersion = self._template.Version
	local data = profile.Data
	if type(data.Version) ~= "number" then
		data.Version = templateVersion
	end

	if data.Version > templateVersion then
		warn(
			`[ProfileService] Refusing newer profile Version {data.Version} (server template Version {templateVersion}) for {player.Name}`
		)
		profile:EndSession()
		player:Kick("Your saved data is from a newer version of the game. Please rejoin later.")
		return nil
	end

	if data.Version < templateVersion then
		if self._migrate then
			local ok, result = pcall(self._migrate, data)
			if not ok then
				warn(`[ProfileService] Migration failed for {player.Name}: {tostring(result)}`)
				profile:EndSession()
				player:Kick("Your saved data could not be upgraded. Please contact the developers.")
				return nil
			end
			if type(result) == "table" then
				profile.Data = result
				data = result
			end
			data.Version = templateVersion
			profile:Reconcile()
		else
			warn(
				`[ProfileService] No Migrate configured for Version {data.Version} -> {templateVersion} ({player.Name}); Reconcile defaults only`
			)
			data.Version = templateVersion
		end
	end

	local valid, verr = self:_validateData(data)
	if not valid then
		warn(`[ProfileService] Loaded data failed validation for {player.Name}: {tostring(verr)}`)
		profile:EndSession()
		player:Kick("Your saved data failed validation. Please contact the developers.")
		return nil
	end

	local entry = { player = player, profile = profile, dead = false }
	self._profiles[userId] = entry
	profile.OnSessionEnd:Connect(function()
		self:_onSessionEnded(player, entry)
	end)

	if self._onLoaded then
		pcall(self._onLoaded, player, profile.Data)
	end
	return profile
end

-- Player left (or is leaving): final save + session release happen inside
-- ProfileStore's EndSession. Safe to call for players who never loaded.
function ProfileService:HandlePlayerRemoving(player)
	local entry = self._profiles[player.UserId]
	if entry then
		self:_endEntry(entry, true)
	end
end

-- Server shutdown (BindToClose): end every session so ProfileStore makes
-- its final saves. Idempotent; also safe when the library's own
-- BindToClose handler already ran (EndSession on an inactive profile is
-- a no-op in ProfileStore).
function ProfileService:Shutdown()
	if self._closed then
		return
	end
	self._closed = true
	local entries = {}
	for _, entry in pairs(self._profiles) do
		table.insert(entries, entry)
	end
	for _, entry in ipairs(entries) do
		entry.dead = true
		pcall(function()
			entry.profile:EndSession()
		end)
		if self._onReleased then
			pcall(self._onReleased, entry.player)
		end
	end
	self._profiles = {}
end

--[[-----------------------------------------------------------------------
	Update(player, mutator) -> ok [bool], err [string?]
	Draft → mutate → validate → commit. The mutator receives a deep copy
	of Profile.Data; if it errors or validation fails, the live data is
	untouched. Mutators MUST NOT yield (see header). All economy writes
	(currency, inventory, stats) should go through here — never assign
	Profile.Data fields from remote-handler arguments directly.
]]
function ProfileService:Update(player, mutator)
	local entry = self._profiles[player.UserId]
	if not entry then
		return false, "no active profile"
	end
	local profile = entry.profile
	if not profile:IsActive() then
		return false, "profile session ended"
	end
	local draft = deepCopy(profile.Data)
	local ok, err = pcall(mutator, draft)
	if not ok then
		return false, "mutation rejected: " .. tostring(err)
	end
	local valid, verr = self:_validateData(draft)
	if not valid then
		return false, "validation failed: " .. tostring(verr)
	end
	-- Commit in place: preserve the Data table identity the autosave
	-- loop reads from.
	for k in pairs(profile.Data) do
		if draft[k] == nil then
			profile.Data[k] = nil
		end
	end
	for k, v in pairs(draft) do
		profile.Data[k] = v
	end
	return true
end

--[[-----------------------------------------------------------------------
	TryPurchase(player, itemId) -> ok [bool], err [string?]
	Example intent API: the client sends only the itemId. Price and
	balance are read from server-side state inside one atomic Update.
	Replace with your catalog/economy rules; keep this shape.
]]
function ProfileService:TryPurchase(player, itemId)
	local price = self._prices[itemId]
	if type(price) ~= "number" then
		return false, "unknown item"
	end
	return self:Update(player, function(data)
		if type(data.CoinsCents) ~= "number" or data.CoinsCents < price then
			error("insufficient funds")
		end
		data.CoinsCents -= price
		data.Inventory[itemId] = (data.Inventory[itemId] or 0) + 1
	end)
end

-- Live Data (read-mostly). Prefer Update() for writes.
function ProfileService:GetData(player)
	local entry = self._profiles[player.UserId]
	return entry and entry.profile.Data or nil
end

-- Deep-copy snapshot of live Data (safe to hand to clients/UI builders —
-- still only expose the fields clients are meant to see).
function ProfileService:GetSnapshot(player)
	local data = self:GetData(player)
	return data and deepCopy(data) or nil
end

-- Read-only view of a saved profile without starting a session
-- (ProfileStore:GetAsync). For admin/debug surfaces. Returns a copy.
function ProfileService:ViewProfile(userId)
	local ok, view = pcall(function()
		return self._store:GetAsync(ProfileService.KeyForUserId(userId))
	end)
	if not ok or not view then
		return nil
	end
	return deepCopy(view.Data)
end

function ProfileService:Save(player)
	local entry = self._profiles[player.UserId]
	if entry and entry.profile:IsActive() then
		entry.profile:Save()
		return true
	end
	return false
end

function ProfileService:IsLoaded(player)
	return self._profiles[player.UserId] ~= nil
end

return ProfileService
