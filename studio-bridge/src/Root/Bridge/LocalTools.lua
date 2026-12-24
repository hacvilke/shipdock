-- Local tools: run entirely inside Studio. No network, no backend.
--
-- These are the "hands" of the agent: inspect the DataModel, read/write
-- scripts, create/delete instances, run diagnostic Luau, take screenshots.
--
-- Every run(args) returns a STRING (success or "ERROR: ..."). The model sees
-- that string as the tool result and adapts.

local Selection = game:GetService("Selection")
local RunService = game:GetService("RunService")
local Png = require(script.Parent.PngEncoder)

local LocalTools = {}

local SCRIPT_CLASSES = {
	Script = true,
	LocalScript = true,
	ModuleScript = true,
}

-- Root services the agent may address by name.
local ROOT_NAMES = {}
do
	local roots = {
		workspace,
		game:GetService("ServerStorage"),
		game:GetService("ServerScriptService"),
		game:GetService("ReplicatedStorage"),
		game:GetService("Lighting"),
		game:GetService("SoundService"),
		game:GetService("StarterGui"),
		game:GetService("StarterPlayer"),
		game:GetService("StarterPack"),
	}
	for _, inst in ipairs(roots) do
		ROOT_NAMES[inst.Name:lower()] = inst
	end
end

-- Coerces model-supplied values (JSON: strings / tables) into what Roblox
-- property setters accept: numbers, booleans, Vector3 / UDim2 / Color3 /
-- CFrame from "x, y, z" strings or {x=,y=,z=}-style tables.
local function coerceValue(v)
	if type(v) == "string" then
		local n = tonumber(v)
		if n then
			return n
		end
		if v == "true" then
			return true
		end
		if v == "false" then
			return false
		end
		local t = v:gsub("^%s*", ""):gsub("%s*$", "")
		if t:sub(1, 1) == "{" then
			t = t:sub(2):gsub("}$", "")
		end
		local num = "[%d%.%-%e]+"
		local sep = "%s*,%s*"
		local x, y, z = t:match("^(" .. num .. ")" .. sep .. "(" .. num .. ")" .. sep .. "(" .. num .. ")$")
		if x then
			return Vector3.new(tonumber(x), tonumber(y), tonumber(z))
		end
		local a, b, c, d = t:match("^(" .. num .. ")" .. sep .. "(" .. num .. ")" .. sep .. "(" .. num .. ")" .. sep .. "(" .. num .. ")$")
		if a then
			return UDim2.new(tonumber(a), tonumber(b), tonumber(c), tonumber(d))
		end
		if t:find(" ", 1, true) and t:match("^%d") then
			local ok, cf = pcall(CFrame.new, t)
			if ok then
				return cf
			end
		end
	end
	if type(v) == "table" then
		local pick = function(l, u)
			if v[l] ~= nil then
				return v[l]
			end
			return v[u]
		end
		if pick("x", "X") ~= nil or pick("y", "Y") ~= nil or pick("z", "Z") ~= nil then
			return Vector3.new(tonumber(pick("x", "X")) or 0, tonumber(pick("y", "Y")) or 0, tonumber(pick("z", "Z")) or 0)
		end
		local r = pick("R", "r")
		local g = pick("G", "g")
		local b = pick("B", "b")
		if r ~= nil or g ~= nil or b ~= nil then
			r, g, b = tonumber(r) or 0, tonumber(g) or 0, tonumber(b) or 0
			local scale = (r > 1 or g > 1 or b > 1) and 1 or 255
			return Color3.fromRGB(math.floor(r * scale + 0.5), math.floor(g * scale + 0.5), math.floor(b * scale + 0.5))
		end
		if pick("ScaleX", "sx") ~= nil or pick("OffsetX", "ox") ~= nil then
			return UDim2.new(tonumber(pick("ScaleX", "sx")) or 0, tonumber(pick("OffsetX", "ox")) or 0,
				tonumber(pick("ScaleY", "sy")) or 0, tonumber(pick("OffsetY", "oy")) or 0)
		end
	end
	return v
end

local function splitPath(pathStr)
	local parts = {}
	for part in string.gmatch(tostring(pathStr or ""), "[^%.]+") do
		table.insert(parts, part)
	end
	return parts
end

-- Resolves "ServerScriptService.Game.Main" to an Instance.
local function resolvePath(pathStr)
	if type(pathStr) ~= "string" or pathStr == "" then
		return nil, "path is required"
	end
	local parts = splitPath(pathStr)
	if #parts == 0 then
		return nil, "path is required"
	end
	local root = ROOT_NAMES[parts[1]:lower()]
	if not root then
		local valid = {}
		for name in pairs(ROOT_NAMES) do
			table.insert(valid, name)
		end
		table.sort(valid)
		return nil, "unknown root '" .. parts[1] .. "' (valid roots: " .. table.concat(valid, ", ") .. ")"
	end
	local inst = root
	for i = 2, #parts do
		local child = inst:FindFirstChild(parts[i])
		if not child then
			return nil, "no child named '" .. parts[i] .. "' under " .. inst:GetFullName()
		end
		inst = child
	end
	return inst
end

local function createMissing(pathStr, finalClass)
	local parts = splitPath(pathStr)
	if #parts < 2 then
		return nil
	end
	local root = ROOT_NAMES[parts[1]:lower()]
	if not root then
		return nil
	end
	local inst = root
	for i = 2, #parts do
		local child = inst:FindFirstChild(parts[i])
		if not child then
			local class = if i == #parts then (finalClass or "Script") else "Folder"
			local okNew, newInst = pcall(Instance.new, class)
			if not okNew then
				return nil
			end
			newInst.Name = parts[i]
			newInst.Parent = inst
			child = newInst
		end
		inst = child
	end
	return inst
end

local MAX_NODES = 1500
local function walk(inst, depth, maxDepth, lines, state)
	if state.reached then
		return
	end
	table.insert(lines, string.rep("  ", depth) .. inst.Name .. " [" .. inst.ClassName .. "]")
	state.n = state.n + 1
	if state.n >= MAX_NODES then
		state.reached = true
		table.insert(lines, string.rep("  ", depth + 1) .. "... (truncated at " .. MAX_NODES .. " nodes)")
		return
	end
	if depth < maxDepth then
		for _, child in ipairs(inst:GetChildren()) do
			walk(child, depth + 1, maxDepth, lines, state)
			if state.reached then
				break
			end
		end
	end
end

local function forgeSelected()
	local sel = Selection:Get()
	if #sel == 0 then
		return "Nothing is selected in Studio."
	end
	local out = { ("Selected instances (%d):"):format(#sel) }
	for _, inst in ipairs(sel) do
		table.insert(out, "  - " .. inst:GetFullName() .. " (" .. inst.ClassName .. ")")
	end
	return table.concat(out, "\n")
end

local function forgeTree(args)
	local rootName = tostring(args.root or "workspace")
	local maxDepth = math.clamp(tonumber(args.max_depth) or 3, 1, 10)
	local root = ROOT_NAMES[rootName:lower()]
	if not root then
		return "ERROR: unknown root '" .. rootName .. "'"
	end
	local lines = {}
	walk(root, 0, maxDepth, lines, { n = 0, reached = false })
	return table.concat(lines, "\n")
end

local function forgeRead(args)
	local inst, err = resolvePath(args.path)
	if not inst then
		return "ERROR: " .. err
	end
	if SCRIPT_CLASSES[inst.ClassName] then
		local src = tostring(inst.Source or "")
		if #src > 20000 then
			return ("-- %s (%s, %d chars total, truncated)\n%s\n... [truncated]"):format(
				inst:GetFullName(),
				inst.ClassName,
				#src,
				src:sub(1, 20000)
			)
		end
		return ("-- %s (%s)\n%s"):format(inst:GetFullName(), inst.ClassName, src)
	end
	local out = { inst:GetFullName() .. " [" .. inst.ClassName .. "]" }
	local props = {}
	local propList = inst:GetProperties()
	for _, p in ipairs(propList) do
		local okReq, isRequired = pcall(p.IsRequiredProperty, p)
		if p.Name ~= "Parent" and not (okReq and isRequired) then
			local ok, val = pcall(p.GetValue, p)
			if ok and type(val) ~= "userdata" then
				table.insert(props, "  " .. p.Name .. " = " .. tostring(val))
			end
		end
	end
	table.sort(props)
	if #props > 40 then
		local head = { table.unpack(props, 1, 40) }
		table.insert(head, "  ... (" .. (#props - 40) .. " more properties)")
		props = head
	end
	table.insert(out, table.concat(props, "\n"))
	return table.concat(out, "\n")
end

local function forgeWrite(args)
	local scriptClass = "Script"
	if args.class ~= nil then
		scriptClass = tostring(args.class)
		if not SCRIPT_CLASSES[scriptClass] then
			return "ERROR: class must be Script, LocalScript, or ModuleScript"
		end
	end
	local inst, err = resolvePath(args.path)
	if not inst then
		if args.create == false then
			return "ERROR: " .. err
		end
		inst = createMissing(args.path, scriptClass)
		if not inst then
			return "ERROR: could not create " .. tostring(args.path)
		end
	else
		if not SCRIPT_CLASSES[inst.ClassName] then
			return "ERROR: " .. inst:GetFullName() .. " is a " .. inst.ClassName
				.. ", not a script (Script/LocalScript/ModuleScript)"
		end
	end
	if type(args.source) ~= "string" then
		return "ERROR: source (string) is required"
	end
	inst.Source = args.source
	return ("Wrote %d chars of %s to %s"):format(#args.source, inst.ClassName, inst:GetFullName())
end

-- Human-readable value for tool output (real Studio userdata via
-- ToHumanReadableString; harness tagged tables via their _t tag).
local function describeValue(v)
	local t = type(v)
	if t == "string" then
		return v
	end
	if t == "number" or t == "boolean" then
		return tostring(v)
	end
	if t == "table" then
		local tag = rawget(v, "_t")
		if tag == "Vector3" then
			return ("%.3g, %.3g, %.3g"):format(v.x, v.y, v.z)
		end
		if tag == "Vector2" then
			return ("%.3g, %.3g"):format(v.x, v.y)
		end
		if tag == "Color3" then
			return ("%.3g, %.3g, %.3g"):format(v.r, v.g, v.b)
		end
	end
	local okHR, hr = pcall(function()
		return v:ToHumanReadableString()
	end)
	if okHR and type(hr) == "string" then
		return hr
	end
	return tostring(v)
end

local function forgeCreate(args)
	local parent, err = resolvePath(args.parent_path)
	if not parent then
		return "ERROR: " .. err
	end
	local class = tostring(args.class_name or "")
	if class == "" then
		return "ERROR: class_name is required"
	end
	local okNew, inst = pcall(Instance.new, class)
	if not okNew then
		return "ERROR: cannot create instance: " .. tostring(inst)
	end
	inst.Name = tostring(args.name or class)
	inst.Parent = parent
	local out = ("Created %s at %s"):format(class, inst:GetFullName())
	local props = args.properties
	if type(props) == "table" then
		local setLines = {}
		for propName, propVal in pairs(props) do
			local okSet, setErr = pcall(function()
				inst[propName] = coerceValue(propVal)
			end)
			if okSet then
				local okGet, after = pcall(function()
					return describeValue(inst[propName])
				end)
				table.insert(setLines, ("  %s = %s"):format(propName, okGet and after or "set"))
			else
				table.insert(setLines, "  FAILED " .. propName .. ": " .. tostring(setErr))
			end
		end
		if #setLines > 0 then
			out = out .. "\n" .. table.concat(setLines, "\n")
		end
	end
	return out
end

local function forgeDelete(args)
	local inst, err = resolvePath(args.path)
	if not inst then
		return "ERROR: " .. err
	end
	if not inst.Parent then
		return "ERROR: cannot delete a root service"
	end
	local name = inst:GetFullName()
	inst:Destroy()
	return "Destroyed " .. name
end

local function forgeRun(args)
	if type(args.code) ~= "string" or args.code == "" then
		return "ERROR: code (string) is required"
	end
	local okL, first, second = pcall(loadstring, args.code)
	if not okL then
		return "ERROR: loadstring is unavailable in this context: " .. tostring(first)
	end
	if type(first) ~= "function" then
		return "ERROR: compile: " .. tostring(second)
	end
	local rets = table.pack(pcall(first))
	if rets[1] then
		local parts = {}
		for i = 2, rets.n do
			table.insert(parts, tostring(rets[i]))
		end
		if #parts > 0 then
			return "Ran OK | returned: " .. table.concat(parts, ", ")
		end
		return "Ran OK (no return values)"
	else
		return "Ran with error: " .. tostring(rets[2])
	end
end

local PNG_SIG = string.char(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
-- Modern Studio builds removed DataModel:Screenshot; the plugin capture API
-- is StudioCaptureService (added ~0.714). Returns PNG bytes, or nil + reason.
local function studioCaptureBytes(w, h)
	local okSvc, svc = pcall(function()
		return game:GetService("StudioCaptureService")
	end)
	if not okSvc or not svc then
		return nil, "StudioCaptureService unavailable"
	end
	local okCan, can = pcall(svc.CanCaptureScreenshot, svc)
	if okCan and can == false then
		pcall(svc.RequestScreenshotPermissionAsync, svc)
	end
	local cap
	local okCap, capRet = pcall(function()
		return svc:CaptureScreenshot({
			Width = w,
			Height = h,
			BufferFormat = Enum.StudioCaptureScreenshotFormat.PNG,
			UICaptureMode = Enum.UICaptureMode.All,
		})
	end)
	if okCap and capRet then
		cap = capRet
	end
	if not cap then
		local okRetry, retryRet = pcall(function()
			return svc:CaptureScreenshot({})
		end)
		if okRetry and retryRet then
			cap = retryRet
		else
			return nil, "CaptureScreenshot failed: " .. tostring(retryRet)
		end
	end
	-- bounded wait for the render buffer
	for _ = 1, 50 do
		local okSt, st = pcall(function()
			return cap.BufferStatus
		end)
		if okSt then
			local okReady, isReady = pcall(function()
				return st == Enum.StudioCaptureBufferStatus.Ready
			end)
			if okReady and isReady then
				break
			end
			local okErr, isErr = pcall(function()
				return st == Enum.StudioCaptureBufferStatus.Error
			end)
			if okErr and isErr then
				local okGe, errs = pcall(cap.GetErrors, cap)
				return nil, "capture error: " .. tostring(okGe and table.concat(errs, "; ") or "unknown")
			end
		end
		task.wait(0.1)
	end
	local okBuf, buf = pcall(cap.GetBuffer, cap)
	if not okBuf or not buf then
		return nil, "GetBuffer failed: " .. tostring(buf)
	end
	local okStr, bytes = pcall(function()
		return tostring(buf)
	end)
	if not okStr or type(bytes) ~= "string" or #bytes < 8 then
		return nil, "could not read the capture buffer"
	end
	return bytes
end

-- Render workspace.CurrentCamera to an offscreen surface. Returns PNG bytes
-- or nil + reason. This is the screenshot fallback for builds where
-- StudioCaptureService is unavailable or not permitted.
local function cameraScreenshot(w, h)
	local camera = workspace.CurrentCamera
	if not camera then
		return nil, "no current camera"
	end
	local holder = Instance.new("Folder")
	holder.Name = "ShipDockCapture"
	holder.Parent = game:GetService("Lighting")
	local rts = Instance.new("RenderSurfaceTexture")
	rts.Name = "View"
	rts.Width = w
	rts.Height = h
	rts.CanvasSize = Vector2.new(w, h)
	rts.Face = Enum.NormalId.Front
	rts.Parent = holder
	rts.CameraSubject = camera
	pcall(function()
		rts.FocusMode = Enum.CameraFocusMode.Locks
	end)
	task.wait(0.6) -- let the texture render at least one frame
	local okRead, pixels = pcall(function()
		return rts.Image:Read()
	end)
	holder:Destroy()
	if not okRead or type(pixels) ~= "string" then
		return nil, "camera render read failed"
	end
	if #pixels ~= w * h * 4 and #pixels ~= w * h * 3 then
		return nil, ("unexpected pixel byte length %d"):format(#pixels)
	end
	if #pixels == w * h * 3 then
		pixels = Png.rgbToRgba(pixels)
	end
	local okEnc, png = pcall(Png.encode, w, h, pixels)
	if not okEnc or type(png) ~= "string" then
		return nil, "PNG encode failed"
	end
	return png
end

local function forgeScreenshot(args)
	local name = tostring(args.name or ("shipdock_" .. tostring(os.time()))):gsub("[^%w%-_]", "_")
	local w = tonumber(args.width) or 1280
	local h = tonumber(args.height) or 720
	local tail = " To make the model actually SEE the viewport, use forge_viewport instead."
	local function saveBytes(imgBytes)
		local okW = pcall(function()
			plugin:WriteFile("Screenshots/" .. name .. ".png", imgBytes)
		end)
		return okW
	end
	local bytes, capErr = studioCaptureBytes(w, h)
	if bytes and bytes:sub(1, 8) == PNG_SIG and saveBytes(bytes) then
		return ("Screenshot saved to the ShipDock plugin storage folder (Screenshots/%s.png) — open it via Manage Plugins → the ShipDock plugin → folder icon."):format(name) .. tail
	end
	if bytes and bytes:sub(1, 8) == PNG_SIG then
		return "ERROR: screenshot captured but could not be saved to plugin storage"
	end
	-- Fallback: render the current camera (works even when
	-- StudioCaptureService is unavailable or not permitted).
	local camBytes, camErr = cameraScreenshot(w, h)
	if camBytes and camBytes:sub(1, 8) == PNG_SIG and saveBytes(camBytes) then
		return ("Screenshot saved to the ShipDock plugin storage folder (Screenshots/%s.png) via camera render — open it via Manage Plugins → the ShipDock plugin → folder icon."):format(name) .. tail
	end
	local why = "StudioCapture: " .. tostring(capErr or "returned nil — if Studio showed a screenshot permission prompt, accept it")
	if camErr then
		why = why .. " | camera: " .. tostring(camErr)
	end
	return "ERROR: screenshot failed — " .. why
end

-- RunService has no IsPaused in current Studio builds (it crashes); a
-- paused game still reports IsRunning() = true, so the paused sub-state is
-- not reported.
local function studioMode()
	local ok, isRunning = pcall(function()
		return RunService:IsRunning()
	end)
	if ok and isRunning then
		return "Play"
	end
	return "Edit"
end

local function forgeGameInfo()
	local mode = studioMode()
	local jobId = "unknown"
	pcall(function()
		jobId = job.get("id")
	end)
	return ("Place ID: %d\nJob ID: %s\nStudio mode: %s\nSelected: %d instance(s)\nPlace name: %s"):format(
		game.PlaceId,
		tostring(jobId),
		mode,
		#Selection:Get(),
		tostring(game.Name)
	)
end

local TOOLS = {
	{
		name = "forge_selected",
		description = "List the instances currently selected in Studio (full path + class).",
		input_schema = { type = "object", properties = {}, additionalProperties = false },
		run = forgeSelected,
	},
	{
		name = "forge_tree",
		description = "Show an indented tree of instances (default root: workspace). Use to discover names before reading or editing.",
		input_schema = {
			type = "object",
			properties = {
				root = {
					type = "string",
					description = "Root service: workspace, ServerStorage, ServerScriptService, ReplicatedStorage, Lighting, SoundService, StarterGui, StarterPlayer, StarterPack. Default workspace.",
				},
				max_depth = { type = "integer", description = "How deep to go (1-6, 1-10 with ShipDock Pro). Default 3." },
			},
			additionalProperties = false,
		},
		run = forgeTree,
	},
	{
		name = "forge_read",
		description = "Read a script's source by dotted path (e.g. 'ServerScriptService.Game.Main'), or dump an instance's properties if it is not a script.",
		input_schema = {
			type = "object",
			properties = { path = { type = "string", description = "Dotted instance path" } },
			required = { "path" },
			additionalProperties = false,
		},
		run = forgeRead,
	},
	{
		name = "forge_write",
		description = "Write COMPLETE source to a script by path. Use after forge_read; always send the full new source, never partial edits. Creates the script (and missing Folders) if it does not exist.",
		input_schema = {
			type = "object",
			properties = {
				path = { type = "string", description = "Dotted path ending in the Script/LocalScript/ModuleScript" },
				source = { type = "string", description = "The full new source" },
				create = { type = "boolean", description = "Create missing script/folders if absent. Default true." },
				class = { type = "string", description = "Script, LocalScript, or ModuleScript (only when creating). Default Script." },
			},
			required = { "path", "source" },
			additionalProperties = false,
		},
		run = forgeWrite,
	},
	{
		name = "forge_create",
		description = "Create an instance under a parent path, optionally setting simple properties.",
		input_schema = {
			type = "object",
			properties = {
				parent_path = { type = "string", description = "Dotted path of the parent" },
				class_name = { type = "string", description = "e.g. Part, Folder, Script, Model, Part" },
				name = { type = "string", description = "Instance name" },
				properties = { type = "object", description = "Simple property values to set, e.g. { Anchored: true }" },
			},
			required = { "parent_path", "class_name" },
			additionalProperties = false,
		},
		run = forgeCreate,
	},
	{
		name = "forge_delete",
		description = "Delete an instance by path. Destructive — use with care.",
		input_schema = {
			type = "object",
			properties = { path = { type = "string" } },
			required = { "path" },
			additionalProperties = false,
		},
		run = forgeDelete,
	},
	{
		name = "forge_run",
		description = "Run a snippet of Luau in Studio and report return values or the error. For tests and diagnostics only — use forge_write for permanent code.",
		input_schema = {
			type = "object",
			properties = { code = { type = "string", description = "Luau code to run" } },
			required = { "code" },
			additionalProperties = false,
		},
		run = forgeRun,
	},
	{
		name = "forge_screenshot",
		description = "Save a screenshot of the 3D viewport to the user's computer.",
		input_schema = {
			type = "object",
			properties = {
				name = { type = "string", description = "File base name" },
				width = { type = "integer" },
				height = { type = "integer" },
			},
			additionalProperties = false,
		},
		run = forgeScreenshot,
	},
	{
		name = "forge_game_info",
		description = "Basic facts about the current place: place id, job id, Studio mode, selection count.",
		input_schema = { type = "object", properties = {}, additionalProperties = false },
		run = forgeGameInfo,
	},
}

function LocalTools.all()
	return TOOLS
end

-- Exported for the bridge-only tools (ExtraTools.lua).
LocalTools.resolvePath = resolvePath
LocalTools.coerceValue = coerceValue

return LocalTools
