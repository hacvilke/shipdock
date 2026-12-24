// Tool registry: merges local tools (web, roblox, project) with the active
// Studio tier (bridge or MCP). Same contract everywhere:
//   { name, description, inputSchema, execute(args, ctx) -> string, requiresApproval? }
// Errors are returned as "ERROR: ..." strings the model can adapt to.
import { webTools } from "./web.js";
import { robloxTools } from "./roblox.js";
import { projectTools } from "./project.js";
import { bridgeTools, mcpToolsFromList, mcpCaptureNames } from "./studio.js";
import { skillTools } from "./skills.js";
import { shipdockTools, hasShipdockConfig } from "./shipdock.js";
import { placeTools, taskTools } from "./place.js";
import { transactionTools } from "./transactions.js";
import { syncTools } from "./sync.js";
import { intelTools } from "./intel.js";
import { profileStoreTools } from "./profilestore.js";
import { contextTools } from "./context.js";
import { McpClient } from "../mcp.js";
import { loadPlugins, DEFAULT_ALLOWED_COMMANDS } from "../plugins.js";
import { configDir } from "../config.js";

export async function buildTools({ cfg, cwd, bridgeServer, luauAnalyzePath }) {
  const tools = [];
  const seen = new Set();
  const add = (list) => {
    for (const t of list) {
      if (!t || seen.has(t.name)) continue;
      seen.add(t.name);
      tools.push(t);
    }
  };

  add(webTools());
  add(robloxTools());
  add(projectTools({ cwd, luauAnalyzePath }));
  add(placeTools({ cwd }));
  add(taskTools({ cwd }));
  add(transactionTools({ cwd }));
  add(syncTools({ cwd, bridgeServer }));
  add(intelTools({ cwd }));
  add(profileStoreTools({ cwd }));
  add(contextTools({ cwd }));
  add(skillTools());
  if (bridgeServer) add(bridgeTools(bridgeServer));
  if (hasShipdockConfig(cfg)) add(shipdockTools());

  // Strict declarative plugins (JSON only — no code fields, ever).
  const pcfg = (cfg && cfg.plugins) || {};
  const allowedCommands =
    Array.isArray(pcfg.allowedCommands) && pcfg.allowedCommands.length
      ? pcfg.allowedCommands.filter((c) => typeof c === "string" && /^[a-z0-9._-]{1,32}$/i.test(c))
      : DEFAULT_ALLOWED_COMMANDS;
  const pluginInfo =
    pcfg.enabled === false
      ? { tools: [], plugins: [], pluginErrors: [] }
      : loadPlugins({ cwd, configDirBase: configDir(), allowedCommands });
  add(pluginInfo.tools);

  // MCP tier (official, built into Studio)
  if (cfg.studioMode === "mcp" || cfg.studioMode === "auto") {
    try {
      const client = new McpClient(cfg.mcpUrl, { timeoutMs: cfg.studioMode === "mcp" ? 30000 : 4000 });
      await client.connect();
      const raw = await client.listTools();
      if (raw.length) {
        add(mcpToolsFromList(client, raw));
        cfg._mcpClient = client;
        cfg._mcpConnected = true;
        return {
          tools,
          mcp: true,
          bridge: Boolean(bridgeServer),
          mcpToolCount: raw.length,
          mcpCapture: mcpCaptureNames(raw),
          plugins: pluginInfo.plugins,
          pluginErrors: pluginInfo.errors,
        };
      }
    } catch {
      /* fall through to bridge-only */
    }
  }

  return {
    tools,
    mcp: false,
    bridge: Boolean(bridgeServer),
    mcpToolCount: 0,
    mcpCapture: [],
    plugins: pluginInfo.plugins,
    pluginErrors: pluginInfo.errors,
  };
}

