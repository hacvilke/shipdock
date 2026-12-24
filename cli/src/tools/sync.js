// Studio sync tools (Phase 3, Milestone D) — script-source sync between a
// place file and live Studio over the ShipDock Bridge tier.
//
// The bridge adapter talks to the plugin via bridgeServer.submit():
//   • enumeration: one fixed READ-ONLY Luau snippet via forge_run that
//     walks the plugin's addressable roots and returns JSON (path,
//     className, full source). forge_run passes a returned string through
//     verbatim after the "Ran OK | returned: " prefix, so sources survive
//     exactly (unlike forge_read, which decorates output with a header
//     line and truncates at 20k chars — used here only as a fallback read
//     with truncation detection).
//   • writes: forge_write (creates missing scripts/Folders plugin-side),
//     deletes: forge_delete, safety: forge_checkpoint before push batches.
// Plugin-level failures come back as "ERROR: ..." result strings with
// ok:true at the bridge layer — the adapter treats that prefix as failure.
//
// MCP tier has no guaranteed script enumeration/write contract, so sync is
// bridge-only by design; tools fail with explicit guidance otherwise.
import path from "node:path";
import {
  planSync,
  applySync,
  recoverSync,
  loadSyncState,
  renderSyncPlan,
  renderSyncResult,
  renderSyncStatus,
} from "../sync.js";

// Fixed read-only enumeration snippet (mirrors the plugin's ROOT_NAMES).
const ENUMERATE_SNIPPET = [
  'local HttpService = game:GetService("HttpService")',
  "local roots = {",
  "  workspace,",
  '  game:GetService("ServerStorage"),',
  '  game:GetService("ServerScriptService"),',
  '  game:GetService("ReplicatedStorage"),',
  '  game:GetService("Lighting"),',
  '  game:GetService("SoundService"),',
  '  game:GetService("StarterGui"),',
  '  game:GetService("StarterPlayer"),',
  '  game:GetService("StarterPack"),',
  "}",
  "local out = {}",
  "local function visit(inst)",
  "  for _, child in ipairs(inst:GetChildren()) do",
  "    local cn = child.ClassName",
  '    if cn == "Script" or cn == "LocalScript" or cn == "ModuleScript" then',
  '      table.insert(out, { path = child:GetFullName(), className = cn, source = child.Source or "" })',
  "    end",
  "    visit(child)",
  "  end",
  "end",
  "for _, root in ipairs(roots) do visit(root) end",
  "return HttpService:JSONEncode(out)",
].join("\n");

export function createBridgeAdapter(bridgeServer) {
  if (!bridgeServer || typeof bridgeServer.submit !== "function") {
    throw new Error("no bridge server available for sync");
  }
  const call = async (tool, args) => {
    // F-02: sync keeps its 120s floor for bulk transfers, but a larger
    // operator-configured job timeout wins.
    const out = await bridgeServer.submit(tool, args, { timeoutMs: Math.max(120000, bridgeServer.jobTimeoutMs || 0) });
    if (!out.ok) throw new Error(out.error || `${tool} failed`);
    const text = typeof out.result === "string" ? out.result : String(out.result?.text ?? out.result ?? "");
    if (text.startsWith("ERROR:")) throw new Error(text);
    return text;
  };
  return {
    name: "bridge",
    async listScripts() {
      const text = await call("forge_run", { code: ENUMERATE_SNIPPET });
      const prefix = "Ran OK | returned: ";
      if (!text.startsWith(prefix)) {
        throw new Error(`unexpected enumeration output from Studio (expected the script JSON): ${text.slice(0, 160)}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(text.slice(prefix.length));
      } catch {
        throw new Error("Studio script enumeration returned unparsable output (possibly truncated — very large places may exceed one bridge response; sync per-service in a future version)");
      }
      if (!Array.isArray(parsed)) throw new Error("Studio script enumeration did not return an array");
      return parsed.map((e) => ({ path: String(e.path), className: String(e.className || "Script"), source: String(e.source ?? "") }));
    },
    async readScript(p) {
      const text = await call("forge_read", { path: p });
      const nl = text.indexOf("\n");
      const header = nl >= 0 ? text.slice(0, nl) : text;
      if (/truncated/.test(header) || text.endsWith("... [truncated]")) {
        throw new Error(`${p}: source exceeds forge_read's 20k-char limit (truncated) — refusing to sync a partial source`);
      }
      if (!/^-- .* \((Script|LocalScript|ModuleScript)\)$/.test(header)) {
        throw new Error(`${p}: forge_read did not return a script source (got: ${header.slice(0, 120)})`);
      }
      return text.slice(nl + 1);
    },
    async writeScript(p, source, opts = {}) {
      await call("forge_write", {
        path: p,
        source: String(source),
        create: opts.create !== false,
        ...(opts.className ? { class: opts.className } : {}),
      });
    },
    async deleteScript(p) {
      await call("forge_delete", { path: p });
    },
    async checkpoint(label) {
      await call("forge_checkpoint", { name: label });
    },
  };
}

export function syncTools({ cwd, bridgeServer }) {
  const root = path.resolve(cwd);
  const adapterOrError = () => {
    if (!bridgeServer) {
      return { error: "ERROR: script sync needs the ShipDock Bridge tier (forge_* tools). The built-in MCP tier has no guaranteed script enumeration/write contract. Start Studio with the Bridge plugin active (`shipdock studio` prints the token/port), or work file-side with place_inspect / txn_apply." };
    }
    if (!bridgeServer.connected) {
      return { error: "ERROR: Studio bridge is not connected (the plugin has not polled recently). Open Roblox Studio with the ShipDock Bridge plugin active and the dock connected, then retry. Disk-side state is still available via studio_sync_status." };
    }
    return { adapter: createBridgeAdapter(bridgeServer) };
  };

  return [
    {
      name: "studio_sync_status",
      description:
        "Show the disk-side sync journal for a place file: last completed sync, tracked script count, and whether a sync was left interrupted (syncing). Needs no Studio connection (reads .shipdock/sync/ only).",
      inputSchema: {
        type: "object",
        properties: { place: { type: "string", description: "Place file, relative to the project root" } },
        required: ["place"],
        additionalProperties: false,
      },
      execute: async (args) => renderSyncStatus(loadSyncState(root, String(args.place)), String(args.place)),
    },
    {
      name: "studio_sync_plan",
      description:
        "Preview script-source sync between a place file and live Studio WITHOUT changing anything: three-way classification (file=static disk snapshot, Studio=runtime-observed now) — pushes, pulls, creates, and conflicts (both-changed / deletions / first-sync divergence). Conflicts are never auto-resolved. Read-only; needs the bridge tier.",
      inputSchema: {
        type: "object",
        properties: {
          place: { type: "string", description: "Place file, relative to the project root" },
          direction: { type: "string", enum: ["push", "pull", "both"], description: "Default both" },
        },
        required: ["place"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { adapter, error } = adapterOrError();
        if (error) return error;
        const planned = await planSync(root, { placePath: String(args.place), adapter, direction: args.direction || "both" });
        if (!planned.ok) return `ERROR: sync plan failed:\n${planned.problems.map((p) => `  - ${p}`).join("\n")}`;
        return renderSyncPlan(planned.plan);
      },
    },
    {
      name: "studio_sync_apply",
      description:
        "Execute a script sync: pushes file-changed scripts to Studio (after a Studio checkpoint) and pulls Studio-changed scripts into the file through one transaction (backup + verify + rollback). Conflicts (both-changed, deletions, first-sync divergence) abort the whole sync unless on_conflict explicitly resolves them ('file-wins' | 'studio-wins') — get user approval before choosing a winner. Interrupted applies are journaled; studio_sync_recover rolls them forward. Approval-gated. Script sources only — instance/property drift is not synced.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          place: { type: "string", description: "Place file, relative to the project root" },
          direction: { type: "string", enum: ["push", "pull", "both"], description: "Default both" },
          on_conflict: { type: "string", enum: ["file-wins", "studio-wins"], description: "Explicit conflict resolution policy (omit = refuse on any conflict)" },
        },
        required: ["place"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { adapter, error } = adapterOrError();
        if (error) return error;
        const r = await applySync(root, {
          placePath: String(args.place),
          adapter,
          direction: args.direction || "both",
          onConflict: args.on_conflict || null,
        });
        return r.ok ? renderSyncResult(r, String(args.place)) : `ERROR: ${renderSyncResult(r, String(args.place))}`;
      },
    },
    {
      name: "studio_sync_recover",
      description:
        "Recover a sync interrupted mid-apply (journal status 'syncing'): re-plans from fresh snapshots with the pending operation's recorded options — completed transfers classify unchanged, the rest roll forward. Approval-gated (writes).",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: { place: { type: "string", description: "Place file, relative to the project root" } },
        required: ["place"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { adapter, error } = adapterOrError();
        if (error) return error;
        const r = await recoverSync(root, { placePath: String(args.place), adapter });
        if (!r.recovered) return `No interrupted sync for ${args.place} — nothing to recover.`;
        return r.ok
          ? `Recovered interrupted sync for ${args.place}.\n${renderSyncResult(r, String(args.place))}`
          : `ERROR: recovery of ${args.place} did not complete:\n${renderSyncResult(r, String(args.place))}`;
      },
    },
  ];
}
