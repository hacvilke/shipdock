-- OutputLog — rolling buffer of recent Studio Output messages, so the
-- agent can read REAL runtime errors/warnings after running code instead
-- of trusting that generated code worked.
--
-- Fed by LogService.MessageAdded (connected once, lazily, on first use)
-- and seeded best-effort from LogService:GetLogHistory() when available.
-- Everything is pcall-guarded: on builds where LogService behaves
-- differently, the tool reports what it could capture rather than failing.

local LogService = game:GetService("LogService")

local MAX_LINES = 300

local OutputLog = {}

local buffer = {}
local started = false

local function push(message, messageType)
	local line = "[" .. tostring(messageType) .. "] " .. tostring(message)
	buffer[#buffer + 1] = line
	while #buffer > MAX_LINES do
		table.remove(buffer, 1)
	end
end

function OutputLog.ensureStarted()
	if started then
		return
	end
	started = true

	-- Seed from history when the API is usable in this context.
	local ok, history = pcall(function()
		return LogService:GetLogHistory()
	end)
	if ok and type(history) == "table" then
		for _, entry in ipairs(history) do
			if type(entry) == "table" and entry.message ~= nil then
				local t = entry.messageType
				push(entry.message, t ~= nil and tostring(t) or "MessageOutput")
			elseif type(entry) == "string" then
				push(entry, "MessageOutput")
			end
		end
	end

	-- MessageAdded exists in real Studio; guard anyway so unusual builds
	-- (or test stubs) degrade to history-only instead of crashing.
	local okConnect = pcall(function()
		local signal = LogService.MessageAdded
		if signal and signal.Connect then
			signal:Connect(function(message, messageType)
				push(message, messageType)
			end)
		end
	end)
	if not okConnect then
		-- leave buffer history-only; recent() still answers honestly
	end
end

-- Recent lines, oldest-first (chronological). opts: {limit=50, errorsOnly=false}
function OutputLog.recent(opts)
	OutputLog.ensureStarted()
	local limit = opts and opts.limit or 50
	if type(limit) ~= "number" or limit < 1 then
		limit = 50
	end
	limit = math.min(limit, 200)
	local errorsOnly = opts and opts.errorsOnly == true

	local matched = {}
	for _, line in ipairs(buffer) do
		if not errorsOnly or line:find("Warning") or line:find("Error") then
			matched[#matched + 1] = line
		end
	end
	local out = {}
	local first = math.max(1, #matched - limit + 1)
	for i = first, #matched do
		out[#out + 1] = matched[i]
	end
	return out, #buffer
end

return OutputLog
