--[[
	ProfileService.spec.luau — lifecycle spec for ProfileService +
	the vendored ProfileStore, runnable under plain Luau (CLI).

	Plain Luau has no file IO, so the runner embeds both module sources
	as long-string globals before this file starts:

		__SHIPDOCK_PROFILESTORE_SRC, __SHIPDOCK_PROFILEGLUE_SRC

	ShipDock's node test suite (cli/test/profilestore.test.js) builds
	that runner from the files beside this spec and executes it; see
	README.md in this directory for the 10-line manual equivalent.

	The harness installs a fake Roblox surface (game/services/Instance)
	and a virtual-time scheduler, then executes the REAL vendored bytes
	against an in-memory fake DataStore (only the global environment
	differs — the library's os.clock()/task timers run on virtual time).

	Exit code: 0 = all checks pass; non-zero (uncaught error) = failure.
	This spec never touches live DataStore keys: the "live" path runs
	against the in-memory fake, and Mock stores are library-internal.
]]

-- =========================================================================
-- Virtual time + cooperative scheduler (task.* stub)
-- =========================================================================

local VO = { now = 0, seq = 0, queue = {}, cancelled = {} }
local REAL_START = os.time()
-- os is readonly in Luau; shadow the global binding with a copy whose
-- time/clock run on virtual time (everything else delegates to real os).
local realOs = os
local fakeOs = {}
for k, v in pairs(realOs) do
	fakeOs[k] = v
end
fakeOs.time = function(t)
	if t then
		return realOs.time(t)
	end
	return REAL_START + math.floor(VO.now)
end
fakeOs.clock = function()
	return VO.now
end
-- (fakeOs is handed to vendored chunks via setfenv below; the global
-- os binding itself is readonly in Luau CLI.)

local function scheduleAt(when, co, fresh, ...)
	VO.seq += 1
	local argc = select("#", ...)
	table.insert(VO.queue, { time = when, seq = VO.seq, co = co, fresh = fresh, argc = argc, args = { ... }, yieldedAt = VO.now })
end

local realCoroutine = coroutine
-- Library code resumes queued threads with RAW coroutine.resume (its
-- update-queue handoff). Those threads then yield again invisibly to the
-- scheduler unless resume is intercepted — so vendored chunks get a
-- coroutine proxy whose resume() also performs scheduler bookkeeping:
--   yielded a number  -> timed waiter (task.wait semantics)
--   yielded nil/false -> parked (free-runner pattern; only an explicit
--                        task.spawn(thread, ...) should resume it)
local fakeCoroutine = setmetatable({}, {
	__index = function(_, k)
		if k == "resume" then
			return function(co, ...)
				local results = table.pack(realCoroutine.resume(co, ...))
				if results[1] and realCoroutine.status(co) == "suspended" and type(results[2]) == "number" then
					scheduleAt(VO.now + results[2], co, false)
				end
				return table.unpack(results, 1, results.n)
			end
		end
		return realCoroutine[k]
	end,
})

local function resumeThread(co, fresh, ...)
	fakeCoroutine.resume(co, ...)
	return co
end

task = {
	-- Roblox task.spawn/defer accept a function OR an existing thread
	-- (ProfileStore's Signal implementation reuses a free-runner thread).
	spawn = function(fnOrThread, ...)
		local co = type(fnOrThread) == "thread" and fnOrThread or coroutine.create(fnOrThread)
		return resumeThread(co, true, ...)
	end,
	defer = function(fnOrThread, ...)
		local co = type(fnOrThread) == "thread" and fnOrThread or coroutine.create(fnOrThread)
		return resumeThread(co, true, ...)
	end,
	delay = function(t, fn, ...)
		local co = coroutine.create(fn)
		scheduleAt(VO.now + (tonumber(t) or 0), co, true, ...)
		return co
	end,
	wait = function(t)
		local slept = coroutine.yield(tonumber(t) or 0)
		return slept or 0
	end,
	cancel = function(co)
		VO.cancelled[co] = true
	end,
}

local heartbeatFns = {}
local function fireHeartbeat(dt)
	for _, fn in ipairs(heartbeatFns) do
		local ok, err = pcall(fn, dt)
		if not ok then
			print("[heartbeat error] " .. tostring(err))
		end
	end
end

-- Advance virtual time, processing due wakeups in order; heartbeat fires
-- in <=1s substeps so time-accumulating handlers behave.
local function advance(seconds)
	local target = VO.now + seconds
	local guard = 0
	while VO.now < target do
		guard += 1
		if guard > 200000 then
			error("scheduler runaway in advance()")
		end
		local step = math.min(1, target - VO.now)
		-- next event time within reach?
		local nextT = nil
		for _, item in ipairs(VO.queue) do
			if not nextT or item.time < nextT then
				nextT = item.time
			end
		end
		if nextT and nextT <= VO.now + step then
			step = math.max(0, nextT - VO.now)
		end
		if step <= 0 then
			-- Only zero-wait polls are due (library busy-waits on
			-- os.clock with task.wait()): force minimum time progress
			-- so virtual-clock conditions can ever become true.
			step = math.min(target - VO.now, 0.05)
		end
		VO.now += step
		fireHeartbeat(step)
		-- process everything due at VO.now (snapshot first: resumes may enqueue)
		local due = {}
		local keep = {}
		for _, item in ipairs(VO.queue) do
			if item.time <= VO.now then
				table.insert(due, item)
			else
				table.insert(keep, item)
			end
		end
		VO.queue = keep
		table.sort(due, function(a, b)
			if a.time == b.time then
				return a.seq < b.seq
			end
			return a.time < b.time
		end)
		for _, item in ipairs(due) do
			if not VO.cancelled[item.co] and coroutine.status(item.co) == "suspended" then
				if item.fresh then
					resumeThread(item.co, false, table.unpack(item.args, 1, item.argc))
				else
					resumeThread(item.co, false, item.time - item.yieldedAt)
				end
			end
		end
	end
end

-- =========================================================================
-- Fake Roblox surface
-- =========================================================================

local function clone(v, depth)
	if type(v) ~= "table" or (depth or 0) > 32 then
		return v
	end
	local out = {}
	for k, val in pairs(v) do
		out[k] = clone(val, (depth or 0) + 1)
	end
	return out
end

local fakeData = {} -- "store\0key" -> cloned value
local FAIL_STORES = {}
local function dsGuard(storeName)
	if FAIL_STORES[storeName] then
		error("Mock DataStore outage (503): simulated by ProfileService.spec")
	end
end

local function fakeKeyInfo()
	-- Mirrors Roblox DataStoreKeyInfo closely enough for ProfileStore:
	-- (value, keyInfo) pairs are required — the library treats a nil
	-- keyInfo on a hit as a load failure and retries indefinitely.
	local nowMs = math.floor(os.time() * 1000)
	return {
		CreatedTime = nowMs,
		UpdatedTime = nowMs,
		Version = "0000000000000000.0000000001.01",
		GetMetadata = function()
			return {}
		end,
		GetUserIds = function()
			return {}
		end,
	}
end

local function makeDataStore(storeName)
	local ds = {}
	function ds:GetAsync(key)
		dsGuard(storeName)
		local v = fakeData[storeName .. "\0" .. key]
		if v == nil then
			return nil, nil
		end
		return clone(v), fakeKeyInfo()
	end
	function ds:GetVersionAsync(key)
		return ds:GetAsync(key)
	end
	function ds:SetAsync(key, value)
		dsGuard(storeName)
		fakeData[storeName .. "\0" .. key] = clone(value)
	end
	function ds:UpdateAsync(key, transform)
		dsGuard(storeName)
		local k = storeName .. "\0" .. key
		local current = fakeData[k] and clone(fakeData[k]) or nil
		local newValue = transform(current)
		if newValue ~= nil then
			fakeData[k] = clone(newValue)
			return clone(newValue), fakeKeyInfo()
		end
		return nil
	end
	function ds:RemoveAsync(key)
		dsGuard(storeName)
		fakeData[storeName .. "\0" .. key] = nil
	end
	function ds:ListVersionsAsync()
		dsGuard(storeName)
		return {
			GetNextPageAsync = function()
				return {}, ""
			end,
		}
	end
	return ds
end

local messagingSubs = {} -- topic -> {fn}
local MESSAGING_DEBUG = false
local fakeMessaging = {}
function fakeMessaging:SubscribeAsync(topic, fn)
	if MESSAGING_DEBUG then
		print("[msg] subscribe " .. topic)
	end
	if not messagingSubs[topic] then
		messagingSubs[topic] = {}
	end
	table.insert(messagingSubs[topic], fn)
	local conn = {}
	function conn:Disconnect()
		local list = messagingSubs[topic]
		for i, f in ipairs(list) do
			if f == fn then
				table.remove(list, i)
				break
			end
		end
	end
	return conn
end
function fakeMessaging:PublishAsync(topic, data)
	if MESSAGING_DEBUG then
		print("[msg] publish " .. topic .. " subs=" .. #(messagingSubs[topic] or {}) .. " LoadCount=" .. tostring(data and data.LoadCount) .. " EndSession=" .. tostring(data and data.EndSession))
	end
	for _, fn in ipairs(messagingSubs[topic] or {}) do
		-- Roblox delivers {Data = <published payload>, Sent = <epoch>};
		-- ProfileStore's handler reads message.Data, so mirror the envelope.
		local ok, err = pcall(fn, { Data = data, Sent = os.time() })
		if not ok then
			print("[messaging handler error] " .. tostring(err))
		end
	end
end

local guidSeq = 0
local fakeHttp = {}
function fakeHttp:GenerateGUID()
	guidSeq += 1
	return "guid-" .. guidSeq .. "-" .. tostring(math.floor(VO.now))
end
function fakeHttp:JSONEncode(value)
	if type(value) == "string" then
		return '"' .. value:gsub('[%z\1-\31\\"]', function(c)
			if c == '"' then return '\\"' end
			if c == "\\" then return "\\\\" end
			return string.format("\\u%04x", c:byte())
		end) .. '"'
	elseif type(value) == "number" or type(value) == "boolean" then
		return tostring(value)
	elseif type(value) == "table" then
		local isArray = #value > 0
		local parts = {}
		if isArray then
			for _, v in ipairs(value) do
				table.insert(parts, fakeHttp:JSONEncode(v))
			end
			return "[" .. table.concat(parts, ",") .. "]"
		end
		for k, v in pairs(value) do
			table.insert(parts, fakeHttp:JSONEncode(tostring(k)) .. ":" .. fakeHttp:JSONEncode(v))
		end
		return "{" .. table.concat(parts, ",") .. "}"
	end
	return "null"
end
function fakeHttp:JSONDecode()
	error("JSONDecode not implemented in spec fake (extend if ProfileStore needs it)")
end

local fakeRunService = {
	IsStudio = function()
		return true
	end,
	IsServer = function()
		return true
	end,
	IsClient = function()
		return false
	end,
	Heartbeat = {
		Connect = function(_, fn)
			table.insert(heartbeatFns, fn)
			local conn = {}
			function conn:Disconnect() end
			return conn
		end,
	},
}

local services = {
	DataStoreService = {
		GetDataStore = function(_, name)
			return makeDataStore(name)
		end,
	},
	MessagingService = fakeMessaging,
	HttpService = fakeHttp,
	RunService = fakeRunService,
}

local bindToCloseCallbacks = {}
local fakeGame = {
	PlaceId = 1234567,
	JobId = "spec-job-1",
	GetService = function(_, name)
		local svc = services[name]
		if not svc then
			print("[spec] WARNING: generic stub for unimplemented service: " .. tostring(name))
			svc = setmetatable({}, {
				__index = function()
					return function()
						return nil
					end
				end,
			})
			services[name] = svc
		end
		return svc
	end,
	BindToClose = function(_, fn)
		table.insert(bindToCloseCallbacks, fn)
	end,
}
local fakeInstance = {
	new = function(className)
		-- Tolerate any method/field the library touches (e.g.
		-- DataStoreOptions:SetExperimentalFeatures): writes stick,
		-- reads return a no-op function.
		local obj = { __class = className }
		return setmetatable(obj, {
			__index = function()
				return function()
					return nil
				end
			end,
		})
	end,
}
local warnFn = _G.warn or function(...)
	print("[warn]", ...)
end

-- =========================================================================
-- Load the real modules
-- =========================================================================

-- Execute a vendored module from its embedded source with a controlled
-- global environment (fake os/task/game/script/Instance/warn; everything
-- else falls back to the real globals). The bytes are exactly the shipped
-- files — only their global environment differs.
local function loadEmbedded(name, src, gameOverride)
	assert(
		type(src) == "string" and #src > 100,
		name
			.. " source not provided: this spec must run via the generated runner that embeds "
			.. "__SHIPDOCK_"
			.. string.upper(name)
			.. "_SRC (see README.md); ShipDock's test suite builds it automatically"
	)
	local chunk, err = loadstring(src, "@" .. name .. ".luau")
	assert(chunk, err)
	local env = setmetatable({
		os = fakeOs,
		task = task,
		coroutine = fakeCoroutine,
		game = gameOverride or fakeGame,
		script = { Name = name },
		Instance = fakeInstance,
		warn = warnFn,
	}, { __index = _G })
	setfenv(chunk, env)
	return chunk()
end

local ProfileStore = loadEmbedded("ProfileStore", __SHIPDOCK_PROFILESTORE_SRC)
-- A second module instance simulates a second game server in T6: each
-- instance has its own loaded-profile registry, while the fake
-- DataStore/MessagingService (env globals) are shared — exactly like
-- two servers against one backend.
local fakeGameB = {}
for k, v in pairs(fakeGame) do
	fakeGameB[k] = v
end
fakeGameB.JobId = "spec-job-2" -- distinct server identity (see IsThisSession)
local ProfileStoreB = loadEmbedded("ProfileStore", __SHIPDOCK_PROFILESTORE_SRC, fakeGameB)
local ProfileService = loadEmbedded("ProfileService", __SHIPDOCK_PROFILEGLUE_SRC)

-- =========================================================================
-- Spec body (runs inside a coroutine so library yields work)
-- =========================================================================

local checks, failures = 0, 0
local function check(cond, label)
	checks += 1
	if cond then
		print("PASS " .. label)
	else
		failures += 1
		print("FAIL " .. label)
	end
	return cond
end

local TEMPLATE = {
	Version = 1,
	CoinsCents = 0,
	Inventory = {},
	Settings = { Music = true, Assist = false },
	Stats = { PlaySeconds = 0 },
}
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

local function fakePlayer(userId, name)
	local p = { UserId = userId, Name = name, Parent = "game.Players", Kicks = {} }
	function p:Kick(message)
		table.insert(self.Kicks, message)
		self.Parent = nil
	end
	return p
end

local function makeService(storeName, opts)
	opts = opts or {}
	return ProfileService.New(
		{
			StoreName = storeName,
			Template = TEMPLATE,
			Prices = { Sword = 300, Shield = 500 },
			Migrate = Migrate,
			Validate = Validate,
			MockInStudio = opts.mockInStudio,
			LoadAttempts = opts.loadAttempts or 3,
		},
		{
			ProfileStore = opts.module or ProfileStore,
			Store = opts.store,
			RunService = {
				IsStudio = function()
					return opts.studio ~= false
				end,
			},
		}
	)
end

local function main()
	-- T0: vendored surface sanity (after a pump so the DS probe settles)
	task.wait(1)
	check(ProfileStore.DataStoreState == "Access", "T0 DataStoreState reaches Access against fake DS")
	check(type(ProfileStore.New) == "function", "T0 ProfileStore.New exists")

	-- T1: Mock load + template defaults
	local svcMock = makeService("SpecMock", {})
	check(svcMock:IsMock() == true, "T1 Studio service selects Mock")
	local pA = fakePlayer(111, "Alice")
	local profA = svcMock:HandlePlayerAdded(pA)
	task.wait(1)
	check(profA ~= nil and profA:IsActive(), "T1 profile loads and is active (Mock)")
	check(svcMock:GetData(pA).CoinsCents == 0 and svcMock:GetData(pA).Version == 1, "T1 template defaults applied")

	-- T2: intent purchase + validation/atomicity
	local okInsufficient = svcMock:TryPurchase(pA, "Sword")
	check(okInsufficient == false, "T2 purchase with insufficient funds rejected")
	local okTopup = svcMock:Update(pA, function(data)
		data.CoinsCents = 5000
	end)
	check(okTopup == true, "T2 server-side top-up via Update commits")
	local okBuy, buyErr = svcMock:TryPurchase(pA, "Sword")
	check(okBuy == true, "T2 TryPurchase(Sword) succeeds: " .. tostring(buyErr))
	local dA = svcMock:GetData(pA)
	check(dA.CoinsCents == 4700 and dA.Inventory.Sword == 1, "T2 balance debited + item granted atomically")
	local okNegative, negErr = svcMock:Update(pA, function(data)
		data.CoinsCents = -1
	end)
	check(okNegative == false and svcMock:GetData(pA).CoinsCents == 4700, "T2 negative-balance mutation rejected by Validate (" .. tostring(negErr) .. ")")
	local okBoom = svcMock:Update(pA, function(data)
		data.CoinsCents = 1
		error("boom")
	end)
	check(okBoom == false and svcMock:GetData(pA).CoinsCents == 4700, "T2 erroring mutator leaves data untouched (draft semantics)")
	local okUnknown = svcMock:TryPurchase(pA, "NoSuchItem")
	check(okUnknown == false, "T2 unknown item intent rejected")

	-- T3: autosave tick persists without EndSession
	task.wait(305)
	local view = svcMock:ViewProfile(111)
	check(view ~= nil and view.CoinsCents == 4700, "T3 periodic save reached the store while session still active")

	-- T4: leave + rejoin persistence (same Mock store object)
	svcMock:HandlePlayerRemoving(pA)
	check(not svcMock:IsLoaded(pA), "T4 profile released on leave")
	local pA2 = fakePlayer(111, "Alice")
	svcMock:HandlePlayerAdded(pA2)
	task.wait(1)
	local dA2 = svcMock:GetData(pA2)
	check(dA2 ~= nil and dA2.CoinsCents == 4700 and dA2.Inventory.Sword == 1, "T4 data survives leave/rejoin")

	-- T5: legacy migration through a shared store object
	local rawStore = ProfileStore.New("SpecLegacy", TEMPLATE)
	local seed = rawStore.Mock:StartSessionAsync("Player_777")
	seed.Data = { Version = 0, Coins = 50 }
	seed:EndSession()
	local svcLegacy = makeService("SpecLegacy", { store = rawStore })
	local p777 = fakePlayer(777, "Legacy")
	svcLegacy:HandlePlayerAdded(p777)
	task.wait(1)
	local d777 = svcLegacy:GetData(p777)
	check(
		d777 ~= nil and d777.CoinsCents == 5000 and d777.Coins == nil and d777.Version == 1,
		"T5 v0 Coins migrated to v1 CoinsCents (50 -> 5000)"
	)
	check(d777 ~= nil and type(d777.Settings) == "table" and d777.Settings.Music == true, "T5 Reconcile filled new fields after migration")

	-- T6: session takeover on the live (fake-DS) path kicks the displaced
	-- player. The second server loads WITHOUT {Steal = true} (the
	-- production path glue uses): ProfileStore publishes an EndSession
	-- message, the first server's profile releases, its OnSessionEnd
	-- fires, and the glue kicks the player. {Steal = true} would bypass
	-- messaging entirely (forcible takeover) — deliberately not used.
	local svcLiveA = makeService("SpecLive", { studio = false })
	local pB = fakePlayer(888, "Bob")
	svcLiveA:HandlePlayerAdded(pB)
	task.wait(2)
	check(svcLiveA:IsLoaded(pB), "T6 live-path profile loaded")
	local rawB = ProfileStoreB.New("SpecLive", TEMPLATE)
	local profSteal = rawB:StartSessionAsync("Player_888")
	task.wait(2)
	check(profSteal ~= nil and profSteal:IsActive(), "T6 second server acquired the profile via polite release")
	check(#pB.Kicks >= 1, "T6 displaced player kicked by glue OnSessionEnd handler (" .. tostring(pB.Kicks[1]) .. ")")
	check(not svcLiveA:IsLoaded(pB), "T6 displaced profile unloaded in first service")
	if profSteal then
		profSteal:EndSession()
	end

	-- T7: DataStore outage fails closed (kick, never template-only play)
	FAIL_STORES["SpecFail"] = true
	local svcFail = makeService("SpecFail", { studio = false, loadAttempts = 1 })
	local pC = fakePlayer(999, "Carol")
	local profC = svcFail:HandlePlayerAdded(pC)
	task.wait(200)
	FAIL_STORES["SpecFail"] = nil
	check(profC == nil, "T7 no profile handed out during outage")
	check(#pC.Kicks >= 1 and string.find(pC.Kicks[1], "failed to load", 1, true) ~= nil, "T7 player kicked fail-closed (" .. tostring(pC.Kicks[1]) .. ")")
	check(not svcFail:IsLoaded(pC), "T7 no half-loaded profile registered")

	-- T8: shutdown ends sessions, is idempotent, data survives
	svcMock:Shutdown()
	svcMock:Shutdown()
	check(not svcMock:IsLoaded(pA2), "T8 Shutdown released the active profile (idempotent)")
	local viewAfter = svcMock:ViewProfile(111)
	check(viewAfter ~= nil and viewAfter.CoinsCents == 4700, "T8 data intact after shutdown save")

	-- Phase 5 Milestone D outage scenarios (fake DataStore only, never live).
	-- D1: autosave outage mid-session — profile stays loaded in memory and the
	-- healed autosave persists the latest value without a rejoin.
	local svcD1 = makeService("SpecLiveD1", { studio = false })
	local pD1 = fakePlayer(4242, "Dana")
	svcD1:HandlePlayerAdded(pD1)
	task.wait(2)
	check(svcD1:IsLoaded(pD1), "D1 profile loads on live fake-DS path")
	svcD1:Update(pD1, function(data) data.CoinsCents = 5000 end)
	task.wait(305)
	check(svcD1:ViewProfile(4242).CoinsCents == 5000, "D1 healthy autosave persisted 5000")
	FAIL_STORES["SpecLiveD1"] = true
	svcD1:Update(pD1, function(data) data.CoinsCents = 6000 end)
	task.wait(400)
	check(svcD1:IsLoaded(pD1) and svcD1:GetData(pD1).CoinsCents == 6000, "D1 profile remains loaded with in-memory 6000 during save outage")
	FAIL_STORES["SpecLiveD1"] = nil
	task.wait(400)
	check(svcD1:ViewProfile(4242).CoinsCents == 6000, "D1 healed autosave persisted 6000 without rejoin")
	svcD1:HandlePlayerRemoving(pD1)
	-- D2: leave during outage — the final mutation must not silently vanish.
	local svcD2 = makeService("SpecLiveD2", { studio = false })
	local pD2 = fakePlayer(4343, "Eli")
	svcD2:HandlePlayerAdded(pD2)
	task.wait(2)
	svcD2:Update(pD2, function(data) data.CoinsCents = 5000 end)
	task.wait(305)
	FAIL_STORES["SpecLiveD2"] = true
	svcD2:Update(pD2, function(data) data.CoinsCents = 7000 end)
	svcD2:HandlePlayerRemoving(pD2)
	task.wait(10)
	FAIL_STORES["SpecLiveD2"] = nil
	task.wait(400)
	local pD2b = fakePlayer(4343, "Eli")
	svcD2:HandlePlayerAdded(pD2b)
	task.wait(2)
	check(svcD2:GetData(pD2b) ~= nil and svcD2:GetData(pD2b).CoinsCents == 7000, "D2 leave-during-outage mutation (7000) eventually persisted, not stale 5000")
	svcD2:HandlePlayerRemoving(pD2b)
	-- D3: steal during outage must FAIL CLOSED — the second server cannot
	-- acquire the session lock while the store is unreachable, so no split
	-- brain and no regression to a stale value; the original session keeps
	-- authority and persists its latest value once the store heals.
	local svcD3 = makeService("SpecLiveD3", { studio = false })
	local pD3 = fakePlayer(4444, "Fay")
	svcD3:HandlePlayerAdded(pD3)
	task.wait(2)
	svcD3:Update(pD3, function(data) data.CoinsCents = 5000 end)
	task.wait(305)
	svcD3:Update(pD3, function(data) data.CoinsCents = 9000 end)
	FAIL_STORES["SpecLiveD3"] = true
	local rawD3 = ProfileStoreB.New("SpecLiveD3", TEMPLATE)
	local profD3 = rawD3:StartSessionAsync("Player_4444")
	task.wait(10)
	check(profD3 == nil or not profD3:IsActive(), "D3 steal during outage fails closed (no session acquired)")
	check(#pD3.Kicks == 0, "D3 no player kicked — original session retains authority during outage")
	FAIL_STORES["SpecLiveD3"] = nil
	task.wait(400)
	check(svcD3:ViewProfile(4444).CoinsCents == 9000, "D3 after heal, original session persisted latest 9000 (no stale regress)")
	if profD3 ~= nil and profD3:IsActive() then profD3:EndSession() end
	svcD3:HandlePlayerRemoving(pD3)
	-- D4: Mock sessions must never touch the (fake) live DataStore.
	local mockKeys = 0
	local mockPref = "SpecMock\0"
	for k in pairs(fakeData) do if string.sub(k, 1, #mockPref) == mockPref then mockKeys += 1 end end
	check(mockKeys == 0, "D4 Mock sessions never wrote to fake live DataStore (SpecMock keys=" .. mockKeys .. ")")

	print(string.format("SPEC RESULT: %d/%d checks passed", checks - failures, checks))
	if failures > 0 then
		error(string.format("ProfileService.spec FAILED: %d/%d checks failed", failures, checks))
	end
end

local co = coroutine.create(main)
resumeThread(co, true) -- drive(): resumes now and re-queues on every yield
local guard = 0
local emptyStreak = 0
while coroutine.status(co) == "suspended" do
	guard += 1
	if guard > 100000 then
		error("spec pump runaway (possible deadlock)")
	end
	local nextT = nil
	for _, item in ipairs(VO.queue) do
		if not nextT or item.time < nextT then
			nextT = item.time
		end
	end
	if nextT then
		emptyStreak = 0
		local delta = math.max(0.05, nextT - VO.now)
		advance(delta)
	else
		emptyStreak += 1
		if emptyStreak > 3 then
			error("spec deadlock: test coroutine suspended with an empty scheduler queue")
		end
		advance(1) -- heartbeat-driven progress only
	end
end
