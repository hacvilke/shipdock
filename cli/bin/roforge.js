#!/usr/bin/env node
// ShipDock (formerly RoForge) — local AI development environment for Roblox.
// Zero dependencies, zero backend. Your key goes only to the model provider.
// Both names work: `shipdock …` and `roforge …` run this same entry point.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { resolveConfig, apiKeyFor, modelFor, CONFIG_FILE, loadFileConfig, saveFileConfig, PROVIDERS, providerHasKey, effectiveProvider } from "../src/config.js";
import { promptHidden } from "../src/hiddenPrompt.js";
import {
  CREDENTIAL_NAMESPACES, VAULT_PASSPHRASE_ENV, credentialsPath, vaultStatus, vaultPassphraseFromEnv,
  setCredential, removeCredential, listCredentials, listLegacyConfigSecrets,
  migrateLegacyCredentials, readVault, writeVault, secretFieldFor,
} from "../src/credentials.js";
import { describeProvider, capabilitySummary, listModelsFor, resolveRoute } from "../src/providers/index.js";
import { Session } from "../src/session.js";
import { BridgeServer } from "../src/bridge/server.js";
import { probeMcp } from "../src/mcp.js";
import { TUI } from "../src/tui/tui.js";
import { bold, dim, red, green, cyan, yellow, gray, magenta } from "../src/tui/ansi.js";
import { stripTerminalEscapes } from "../src/util.js";

const argv = process.argv.slice(2);
const command = argv[0] || "tui";
const flags = parseFlags(argv.slice(1));

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (a.startsWith("-") && a.length === 2) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[a.slice(1)] = next;
        i++;
      } else {
        flags[a.slice(1)] = true;
      }
    } else {
      flags._pos = (flags._pos || []).concat(a);
    }
  }
  return flags;
}

// Decide how a vault WRITE should be protected (Phase 4E): an existing
// encrypted vault stays encrypted (passphrase from env, else a hidden
// prompt); a plain/new vault upgrades to encrypted when
// SHIPDOCK_VAULT_PASSPHRASE is set, otherwise plain — callers warn the
// user loudly about plain mode, it is never silent.
async function vaultWritePassphrase() {
  let status;
  try {
    status = vaultStatus();
  } catch (e) {
    console.error(red(e.message));
    process.exit(1);
  }
  const envPassphrase = vaultPassphraseFromEnv();
  if (status.mode === "encrypted") {
    if (envPassphrase) return { mode: "encrypted", passphrase: envPassphrase };
    const typed = await promptHidden("Vault passphrase to unlock (hidden): ");
    if (!typed) {
      console.error(red("no vault passphrase entered — vault left unchanged"));
      process.exit(1);
    }
    return { mode: "encrypted", passphrase: typed };
  }
  if (envPassphrase) return { mode: "encrypted", passphrase: envPassphrase };
  return { mode: "plain", passphrase: "" };
}

// Publishing LIVE replaces the game for every player — it requires a
// typed "yes" at an interactive prompt. Non-interactive shells must pass
// --yes explicitly: scriptable WITH authorization, never silent or
// live-by-default (Phase 4F).
async function confirmLivePublish() {
  if (!process.stdin.isTTY) {
    console.error(
      red("refusing to publish LIVE from a non-interactive shell without explicit authorization: pass --yes to publish live, or --saved to stage a private version instead")
    );
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(yellow("Publish LIVE to Roblox now? Type 'yes' to confirm: "));
    if (answer.trim().toLowerCase() !== "yes") {
      console.error(dim("aborted — nothing was published"));
      process.exit(1);
    }
  } finally {
    rl.close();
  }
}

function findLuauAnalyze() {
  const candidates = [
    process.env.ROFORGE_LUAU_ANALYZE,
    "luau-analyze",
    path.resolve(process.cwd(), "luau-analyze"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ["--help"], { stdio: "ignore" });
      return c;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

async function main() {
  const cfg = resolveConfig();
  if (flags.provider && PROVIDERS[flags.provider]) cfg.provider = flags.provider;
  cfg._apiKeyPresent = Boolean(apiKeyFor(cfg));

  switch (command) {
    case "version":
    case "--version":
    case "-v": {
      const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(process.argv[1]), "../package.json"), "utf8"));
      console.log(`shipdock ${pkg.version}` + dim("  (formerly roforge — both names work)"));
      return;
    }

    case "login": {
      const provider =
        flags.provider || (cfg.provider !== "auto" && PROVIDERS[cfg.provider] ? cfg.provider : null);
      if (!provider || !PROVIDERS[provider]) {
        console.error(red(`usage: shipdock login --provider <${Object.keys(PROVIDERS).join("|")}>`));
        process.exit(1);
      }
      const providerMeta = PROVIDERS[provider];
      const keyIsOptional = Boolean(providerMeta.keyless || providerMeta.baseRequired);
      const hint = {
        gemini: "Gemini API key (free at aistudio.google.com)",
        groq: "Groq API key (console.groq.com)",
        openrouter: "OpenRouter API key (openrouter.ai)",
        anthropic: "Anthropic API key",
        openai: "OpenAI API key",
        local: "Local server key (OPTIONAL — just press Enter if none)",
        compatible: "Custom endpoint key (OPTIONAL — just press Enter if none)",
      }[provider];
      const val = await promptHidden(hint);
      if (!val && !keyIsOptional) {
        console.error(red("no key entered"));
        process.exit(1);
      }
      if (!val) {
        // Keyless providers (local / custom compatible): pressing Enter on
        // an empty key is a valid choice — explain the next step instead
        // of failing.
        if (provider === "local") {
          console.error(
            green(`local provider selected (endpoint ${cfg.localBaseUrl}) — no key needed.`) +
              dim(" Next: `shipdock providers --models local` lists pulled models; pin one with /model local:<id> (or set provider=local + model in config).")
          );
        } else if (provider === "compatible" && !cfg.compatibleBaseUrl) {
          console.error(
            yellow("compatible provider needs a base URL first:") +
              dim(" set SHIPDOCK_COMPAT_BASE_URL (e.g. https://my-gateway.example/v1), then `shipdock providers --models compatible`.")
          );
        } else {
          console.error(green(`${provider} selected without a key.`) + dim(` Pin a model with /model ${provider}:<id>.`));
        }
        return;
      }
      // Keys go to the credentials vault (Phase 4E), not config.json —
      // encrypted at rest when a passphrase is available, otherwise
      // plaintext 0600 WITH a loud warning. Any legacy plaintext copy of
      // this provider's key in config.json is scrubbed.
      const writeOpts = await vaultWritePassphrase();
      setCredential("ai", provider, val, writeOpts);
      if (loadFileConfig()[providerMeta.keyField]) {
        saveFileConfig({ [providerMeta.keyField]: "" });
        console.error(dim(`(removed the legacy plaintext ${providerMeta.keyField} from ${CONFIG_FILE})`));
      }
      if (writeOpts.mode === "encrypted") {
        console.error(green(`saved ${provider} key to credentials vault ${credentialsPath()} (encrypted at rest)`));
      } else {
        console.error(
          yellow(`saved ${provider} key to credentials vault ${credentialsPath()} — PLAINTEXT (0600 perms only, unencrypted)`) +
            dim(` · set ${VAULT_PASSPHRASE_ENV} before login, or run \`shipdock credentials encrypt\``)
        );
      }
      return;
    }

    case "credentials": {
      const sub = (flags._pos || [])[0] || "list";
      const credArgs = (flags._pos || []).slice(1);
      const credUsage = () =>
        console.error(
          red("usage: shipdock credentials <list|set|remove|encrypt|decrypt|migrate> [namespace name]") +
            dim("\n  namespaces: ai (provider keys, by provider id) | roblox | generic\n  e.g. shipdock credentials set roblox openCloudApiKey")
        );
      const requireNsAndName = () => {
        const [ns, name] = credArgs;
        if (!ns || !name || !CREDENTIAL_NAMESPACES.includes(ns)) {
          credUsage();
          process.exit(1);
        }
        return [ns, name];
      };
      const plainModeWarning = (mode) =>
        mode === "plain" ? yellow(" (vault is PLAINTEXT 0600 — run `shipdock credentials encrypt` to encrypt at rest)") : "";
      try {
        if (sub === "list") {
          const status = vaultStatus();
          console.log(bold("credentials") + dim(`  vault: ${credentialsPath()}`));
          if (!status.exists) {
            console.log(dim("  (no vault yet — `shipdock login` creates one; `shipdock credentials migrate` imports config.json keys)\n"));
          } else if (status.mode === "encrypted" && status.locked) {
            console.log(yellow(`  mode: encrypted (locked — set ${VAULT_PASSPHRASE_ENV} to list entries)\n`));
          } else {
            console.log(
              status.mode === "encrypted"
                ? green("  mode: encrypted at rest\n")
                : yellow("  mode: plain (unencrypted, 0600 perms — run `shipdock credentials encrypt`)\n")
            );
            const { entries } = listCredentials();
            if (entries.length === 0) console.log(dim("  (vault is empty)\n"));
            for (const entry of entries) console.log(`  ${green("●")} ${entry.namespace}/${entry.name} ${dim("(vault)")}`);
            if (entries.length > 0) console.log("");
          }
          const legacy = listLegacyConfigSecrets();
          if (legacy.length > 0) {
            console.log(yellow("  still plaintext in config.json:"));
            for (const entry of legacy) {
              console.log(`  ${yellow("○")} ${entry.namespace}/${entry.name} ${dim(`(config field ${entry.field} — run \`shipdock credentials migrate\`)`)}`);
            }
            console.log("");
          }
        } else if (sub === "set") {
          const [ns, name] = requireNsAndName();
          const value = await promptHidden(`Paste ${ns}/${name} value (hidden): `);
          if (!value) {
            console.error(red("no value entered — nothing saved"));
            process.exit(1);
          }
          const writeOpts = await vaultWritePassphrase();
          setCredential(ns, name, value, writeOpts);
          console.error(green(`saved ${ns}/${name} to credentials vault${writeOpts.mode === "encrypted" ? " (encrypted at rest)" : ""}`) + plainModeWarning(writeOpts.mode));
        } else if (sub === "remove") {
          const [ns, name] = requireNsAndName();
          const writeOpts = await vaultWritePassphrase();
          const removedFromVault = removeCredential(ns, name, writeOpts);
          const fieldEntry = secretFieldFor(ns, name);
          let scrubbedLegacy = false;
          if (fieldEntry && loadFileConfig()[fieldEntry.field]) {
            saveFileConfig({ [fieldEntry.field]: "" });
            scrubbedLegacy = true;
          }
          if (removedFromVault || scrubbedLegacy) {
            console.error(green(`removed ${ns}/${name}`) + (scrubbedLegacy && !removedFromVault ? dim(" (from config.json)") : ""));
          } else {
            console.error(dim(`${ns}/${name} not found — nothing removed`));
          }
        } else if (sub === "encrypt") {
          const status = vaultStatus();
          let namespaces;
          if (status.mode === "encrypted") {
            const current = vaultPassphraseFromEnv() || (await promptHidden("Current vault passphrase (hidden): "));
            if (!current) {
              console.error(red("no current passphrase entered — vault unchanged"));
              process.exit(1);
            }
            namespaces = readVault({ passphrase: current }).namespaces;
            console.log(dim("vault is already encrypted — this rotates the passphrase"));
          } else {
            namespaces = readVault().namespaces;
          }
          const next = await promptHidden("New vault passphrase (hidden): ");
          if (!next) {
            console.error(red("no passphrase entered — vault unchanged"));
            process.exit(1);
          }
          const confirm = await promptHidden("Repeat new passphrase (hidden): ");
          if (next !== confirm) {
            console.error(red("passphrases do not match — vault unchanged"));
            process.exit(1);
          }
          writeVault(namespaces, { mode: "encrypted", passphrase: next });
          console.error(
            green(`credentials vault encrypted at rest (${credentialsPath()})`) +
              dim(` — unlock via ${VAULT_PASSPHRASE_ENV} or the login/credentials prompts`)
          );
        } else if (sub === "decrypt") {
          const status = vaultStatus();
          if (status.mode !== "encrypted") {
            console.error(dim("vault is not encrypted — nothing to do"));
            return;
          }
          const current = vaultPassphraseFromEnv() || (await promptHidden("Vault passphrase (hidden): "));
          if (!current) {
            console.error(red("no passphrase entered — vault unchanged"));
            process.exit(1);
          }
          const { namespaces } = readVault({ passphrase: current });
          writeVault(namespaces, { mode: "plain" });
          console.error(yellow(`credentials vault decrypted to PLAINTEXT (${credentialsPath()}, 0600 perms only, unencrypted)`));
        } else if (sub === "migrate") {
          const writeOpts = await vaultWritePassphrase();
          const result = migrateLegacyCredentials(writeOpts);
          if (result.migrated.length === 0 && result.alreadyInVault.length === 0) {
            console.log(dim("nothing to migrate — no secrets found in config.json"));
          } else {
            if (result.migrated.length > 0) {
              console.log(green(`migrated ${result.migrated.length} secret(s) from config.json into the vault: ${result.migrated.join(", ")}`));
            }
            if (result.alreadyInVault.length > 0) {
              console.log(dim(`already in vault (plaintext copies scrubbed from config.json): ${result.alreadyInVault.join(", ")}`));
            }
            console.log(dim(`vault mode: ${result.mode}`) + plainModeWarning(result.mode));
          }
        } else {
          credUsage();
          process.exit(1);
        }
      } catch (e) {
        console.error(red(e.message));
        process.exit(1);
      }
      return;
    }

    case "studio": {
      const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
      try {
        await bridge.start();
      } catch (e) {
        console.error(red(`bridge could not start on port ${cfg.bridge.port}: ${e.message}`));
        process.exit(1);
      }
      const mcp = await probeMcp(cfg.mcpUrl);
      console.log(bold("RoForge — Studio connection") + "\n");
      if (mcp.ok) {
        console.log(`${green("●")} studio MCP (built into Studio): ${mcp.toolCount} tools @ ${cfg.mcpUrl}`);
      } else {
        console.log(`${red("○")} studio MCP: not reachable @ ${cfg.mcpUrl}`);
        console.log(dim("  enable: Roblox Studio → File → Studio Settings → Beta Features → 'MCP Server'"));
      }
      console.log(`${yellow("○")} bridge plugin: waiting for Studio @ http://${bridge.host}:${bridge.port}`);
      console.log(dim(`  bridge token: ${cfg.bridge.token}`));
      console.log(dim("  (paste the token into the RoForge Bridge plugin's settings in Studio)"));
      console.log(dim("\nthis process stays running as the bridge — Ctrl+C to stop"));
      const stop = () => {
        bridge.stop();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }

    case "tools": {
      const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
      await bridge.start();
      const session = new Session({ cfg, cwd: process.cwd(), bridgeServer: bridge, luauAnalyzePath: null, ui: {} });
      await session.init();
      console.log(bold(`tools (${session.tools.length})`));
      for (const t of session.tools) {
        const tier = t.tier ? gray(` [${t.tier}]`) : "";
        const appr = t.requiresApproval ? gray(" (approve)") : "";
        console.log(`  ${cyan(t.name)}${tier}${appr} — ${dim(t.description.split(".")[0])}`);
      }
      bridge.stop();
      return;
    }

    case "chat": {
      const prompt = flags.m || flags.message;
      if (!prompt) {
        console.error(red('usage: roforge chat -m "your prompt"  (or just run `roforge` for the TUI)'));
        process.exit(1);
      }
      await oneShot(cfg, prompt);
      return;
    }

    case "analyze": {
      const files = flags._pos || [];
      if (!files.length) {
        console.error(red("usage: roforge analyze <file.lua ...>"));
        process.exit(1);
      }
      const luau = findLuauAnalyze();
      if (!luau) {
        console.error(red("luau-analyze not found. Install it (https://github.com/luau-lang/luau/releases) or set ROFORGE_LUAU_ANALYZE."));
        process.exit(1);
      }
      for (const f of files) {
        let stdout = "";
        let failed = false;
        try {
          stdout = execFileSync(luau, [f], { stdio: "pipe" }).toString();
        } catch (e) {
          // luau-analyze reports on stderr
          const buf = (e.stderr && e.stderr.length ? e.stderr : e.stdout) || Buffer.alloc(0);
          stdout = buf.toString();
          failed = true;
        }
        // The standalone analyzer doesn't know Roblox's built-in globals
        // (game, script, Instance, task, …). Those are expected noise; only
        // real problems (syntax, type, undefined locals) should fail.
        const issues = stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .filter((l) => !/Unknown global|consider assigning to it first/i.test(l));
        if (failed && issues.length) {
          console.log(`${red("FAIL")} ${f}\n${stdout}`);
          process.exitCode = 1;
        } else if (failed && !issues.length) {
          console.log(`${green("ok  ")} ${f}` + (stdout.trim() ? dim("  (only expected Roblox-global notes)") : ""));
        } else {
          console.log(`${green("ok  ")} ${f}`);
        }
      }
      return;
    }

    case "config": {
      const sub = flags._pos && flags._pos[0];
      if (sub === "set" && flags._pos[1] && flags._pos[2]) {
        const key = flags._pos[1];
        const value = flags._pos[2];
        saveFileConfig({ [key]: value });
        console.log(`${key} = ${value}`);
      } else {
        console.log(JSON.stringify(cfg, (k, v) => (/Key$/.test(k) ? (v ? "•••set•••" : "") : v), 2));
      }
      return;
    }

    case "providers": {
      const route = resolveRoute(cfg);
      if (flags.models) {
        const requested = typeof flags.models === "string" && PROVIDERS[flags.models] ? flags.models : null;
        const target = requested || (route && route.providerId) || effectiveProvider(cfg);
        if (!target) {
          console.error(red("no provider configured to discover models for. Set a key first (`shipdock login --provider <name>`) or pin one (/model <provider>:<id>)."));
          process.exit(1);
        }
        try {
          const models = await listModelsFor(cfg, target);
          console.log(bold(`${target} models`) + dim(`  (${models.length} discovered live — nothing hardcoded)\n`));
          for (const m of models.slice(0, 200)) {
            console.log(`  ${m.id}${m.label && m.label !== m.id ? dim(`  (${m.label})`) : ""}${m.contextLength ? dim(`  · ctx ${m.contextLength.toLocaleString()}`) : ""}`);
          }
          if (models.length > 200) console.log(dim(`  … and ${models.length - 200} more`));
          const withContextWindow = models.filter((m) => m.contextLength);
          if (withContextWindow.length) {
            try {
              const patch = { modelContextLengths: {} };
              for (const m of withContextWindow) patch.modelContextLengths[m.id] = m.contextLength;
              saveFileConfig(patch);
              console.log(dim(`  (saved ${withContextWindow.length} provider-reported context window(s) for the token dashboard)`));
            } catch {
              /* best effort — discovery output above is the source of truth */
            }
          }
        } catch (e) {
          console.error(red(e.message));
          process.exit(1);
        }
        return;
      }
      console.log(bold("providers") + dim("  (provider → serving model · capabilities)\n"));
      for (const name of Object.keys(PROVIDERS)) {
        const info = describeProvider(cfg, name);
        const marker = route && route.providerId === name ? green("◀ active") : info.configured ? green("configured") : dim("not configured");
        const modelText = info.model || (info.explicitOnly ? dim(`model via /model ${name}:<id>`) : dim("(no model)"));
        const free = info.hasFreeTier && info.freeModel ? dim(` · free: ${info.freeModel}`) : "";
        const explicit = info.explicitOnly ? dim(" · explicit only") : "";
        const keySource = info.configured && info.keySource && info.keySource !== "none" ? dim(` · key: ${info.keySource}`) : "";
        console.log(`  ${info.configured ? green("●") : dim("○")} ${name.padEnd(11)} ${marker.padEnd(13)} ${modelText}${free}${explicit}${keySource}`);
        console.log(`      ${dim(capabilitySummary(info.capabilities))}${info.hasListModels ? dim(` · discovery: shipdock providers --models ${name}`) : ""}`);
      }
      if (route) console.log(dim(`\nactive route: ${route.providerId}:${route.model} (${route.reason})`));
      const taskModelEntries = cfg.taskModels && typeof cfg.taskModels === "object" ? Object.entries(cfg.taskModels) : [];
      if (taskModelEntries.length) console.log(dim(`task models: ${taskModelEntries.map(([kind, ref]) => `${kind}=${ref}`).join("  ")}`));
      if (Array.isArray(cfg.fallbacks) && cfg.fallbacks.length) console.log(dim(`fallbacks: ${cfg.fallbacks.join(" → ")}`));
      console.log(dim("\nset a key: shipdock login --provider <name>   ·   pin a model: /model <provider>:<slug>   ·   live models: shipdock providers --models <name>"));
      console.log(dim("auto mode picks the first configured provider (free tiers first unless freeFirst=false). Fallback switches are announced, never silent."));
      return;
    }

    case "install-plugin": {
      const { PLUGINS, findPluginSource, installPlugin, pluginsDir } = await import("../src/install.js");
      const which = (flags._pos && flags._pos[0]) || "bridge";
      if (flags.list || flags.l) {
        console.log(bold("Roblox Studio plugins folder:") + ` ${pluginsDir()}`);
        return;
      }
      if (!PLUGINS[which]) {
        // People copy-paste doc lines with the shell comment included (cmd
        // treats "::" as an argument, not a comment). Catch that specifically.
        const looksPasted = /^[:;#]/.test(which) || which.includes("\u2192") || which.includes(" ");
        if (looksPasted) {
          console.error(red(`it looks like a shell comment or extra text got pasted in: "${which}"`));
          console.error("run just this (nothing after it):");
          console.log(bold("  roforge install-plugin"));
          process.exit(1);
        }
        console.error(red(`unknown plugin: ${which} (expected: ${Object.keys(PLUGINS).join(" | ")})`));
        process.exit(1);
      }
      const src = findPluginSource(which);
      if (!src) {
        console.error(red("no built plugin found in this install."));
        console.error(dim("  from a git clone: rojo build -o studio-bridge/dist/RoForgeBridge.rbxm studio-bridge/default.project.json"));
        process.exit(1);
      }
      const { dest } = installPlugin(which, { destName: flags.name });
      console.log(bold("RoForge plugin installed") + dim(" — " + PLUGINS[which].desc + "\n"));
      const { stalePluginFiles } = await import("../src/install.js");
      const stale = stalePluginFiles(undefined, path.basename(dest));
      if (stale.length) {
        console.log(yellow("\nwarning: other RoForge plugin files are still in the plugins folder:"));
        for (const f of stale) console.log("  - " + f);
        console.log(dim("  Studio loads every file in that folder — you'd run two plugin versions at once."));
        console.log(dim("  delete the old ones (keep only " + path.basename(dest) + " for " + which + "), then restart Studio."));
      }
      console.log(`  ${green("✓")} ${src}\n  →  ${dest}\n`);
      console.log(bold("Next:"));
      console.log("  1. start (or restart) Roblox Studio and open a place");
      console.log("  2. Plugins tab → Manage Plugins — " + which + " is now listed");
      console.log("  3. run `roforge studio` (or the TUI) and paste the printed token into the plugin dock");
      return;
    }

    case "pro": {
      const { queryProStatus, renderProStatus, probeBridge, startOwnBridge } = await import("../src/pro.js");
      const port = flags.port ? Number(flags.port) : cfg.bridge.port;
      const host = cfg.bridge.host;
      const token = cfg.bridge.token;
      const base = `http://${host}:${port}`;
      console.log(bold("RoForge Pro") + dim(" — license status\n"));
      // Attach to an already-running bridge (e.g. `roforge studio`);
      // otherwise start a throwaway one for the plugin to connect to.
      const health = await probeBridge(base);
      if (health) {
        const res = await queryProStatus(null, { port, token, baseUrl: base });
        console.log(renderProStatus(res, { bold, dim, red, green, magenta, yellow }) + "\n");
        return;
      }
      const bridge = startOwnBridge({ port, host, token });
      try {
        await bridge.start();
      } catch (e) {
        console.error(red(`bridge could not start on port ${port}: ${e.message}`));
        process.exit(1);
      }
      // The plugin pings every ~1s; give it a moment to show up if it's up.
      const deadline = Date.now() + 6000;
      while (!bridge.connected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const res = await queryProStatus(bridge, { port, token });
      console.log(renderProStatus(res, { bold, dim, red, green, magenta, yellow }) + "\n");
      bridge.stop();
      return;
    }

    case "demo": {
      const which = flags._pos && flags._pos[0];
      if (which !== "house") {
        console.error(red("usage: roforge demo house"));
        process.exit(1);
      }
      const housePath = path.resolve(path.dirname(process.argv[1]), "../src/demo/house.json");
      const house = JSON.parse(fs.readFileSync(housePath, "utf8"));
      const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
      try {
        await bridge.start();
      } catch (e) {
        console.error(red(`bridge could not start on port ${cfg.bridge.port}: ${e.message}`));
        process.exit(1);
      }
      const { stalePluginFiles, pluginsDir } = await import("../src/install.js");
      const stale = stalePluginFiles(undefined, "RoForgeBridge.rbxm");
      if (stale.length) {
        console.log(yellow("warning: multiple RoForge plugins installed — the demo may flap between versions:"));
        for (const f of stale) console.log("  - " + path.join(pluginsDir(), f));
        console.log(dim("  delete the extras, restart Studio, and re-run `roforge demo house`."));
        console.log();
      }
      console.log(bold("RoForge demo — building a house in your open place") + "\n");
      console.log(dim(`waiting for the RoForge Bridge plugin @ http://${cfg.bridge.host}:${cfg.bridge.port} ...`));
      const deadline = Date.now() + 60_000;
      while (!bridge.connected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!bridge.connected) {
        console.error(red("timed out waiting for the bridge plugin."));
        console.error(dim("  is Studio open with a place loaded and the RoForge Bridge plugin active?"));
        console.error(dim(`  is the bridge token pasted into the plugin dock? (token: ${cfg.bridge.token})`));
        bridge.stop();
        process.exit(1);
      }
      console.log(green("bridge connected — importing the house") + "\n");
      const rImport = await bridge.submit("forge_import", { json: JSON.stringify(house), parent: "workspace" }, { timeoutMs: 60_000 });
      if (!rImport.ok) {
        console.error(red(`forge_import failed: ${rImport.error}`));
        bridge.stop();
        process.exit(1);
      }
      console.log(green(rImport.result) + "\n");
      const rTree = await bridge.submit("forge_tree", { root: "workspace", max_depth: 2 }, { timeoutMs: 30_000 });
      if (rTree.ok) {
        console.log(dim("workspace now contains:"));
        console.log(rTree.result + "\n");
      }
      const rShot = await bridge.submit("forge_screenshot", { name: "roforge_demo_house" }, { timeoutMs: 30_000 });
      if (rShot.ok) {
        console.log(green(rShot.result));
      } else {
        console.log(dim(`(screenshot skipped: ${rShot.error})`));
      }
      console.log("\n" + dim("done — rotate the camera and look for 'RoForgeHouse' in workspace."));
      bridge.stop();
      return;
    }

    case "scaffold": {
      const which = flags._pos && flags._pos[0];
      if (which !== "obby") {
        console.error(red("usage: roforge scaffold obby"));
        process.exit(1);
      }
      const base = path.resolve(path.dirname(process.argv[1]), "../src/scaffold/obby");
      const scene = JSON.parse(fs.readFileSync(path.join(base, "scene.json"), "utf8"));
      const readScript = (name) => fs.readFileSync(path.join(base, "scripts", name), "utf8");
      const scripts = [
        { file: "ObbyData.lua", path: "ServerScriptService.ObbyScripts.ObbyData" },
        { file: "ObbyGameplay.lua", path: "ServerScriptService.ObbyScripts.ObbyGameplay" },
        { file: "ObbyShop.lua", path: "ServerScriptService.ObbyScripts.ObbyShop" },
        { file: "ObbyHUD.lua", path: "StarterPlayer.StarterPlayerScripts.ObbyHUD", class: "LocalScript" },
      ];
      const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
      try {
        await bridge.start();
      } catch (e) {
        console.error(red(`bridge could not start on port ${cfg.bridge.port}: ${e.message}`));
        process.exit(1);
      }
      const { stalePluginFiles } = await import("../src/install.js");
      const stale = stalePluginFiles(undefined, "RoForgeBridge.rbxm");
      if (stale.length) {
        console.log(yellow("warning: multiple RoForge plugins installed — results may flap between versions. Delete the extras and restart Studio."));
      }
      console.log(bold("RoForge scaffold — building a playable obby in your open place") + "\n");
      console.log(dim(`waiting for the RoForge Bridge plugin @ http://${cfg.bridge.host}:${cfg.bridge.port} ...`));
      const deadline = Date.now() + 60_000;
      while (!bridge.connected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!bridge.connected) {
        console.error(red("timed out waiting for the bridge plugin."));
        console.error(dim("  is Studio open with a place loaded and the RoForge Bridge plugin active?"));
        console.error(dim(`  is the bridge token pasted into the plugin dock? (token: ${cfg.bridge.token})`));
        bridge.stop();
        process.exit(1);
      }
      const steps = [];
      const runStep = async (label, tool, args, opts) => {
        const r = await bridge.submit(tool, args, opts || { timeoutMs: 60_000 });
        if (!r.ok) {
          console.error(red(`${label} failed: ${r.error}`));
          bridge.stop();
          process.exit(1);
        }
        steps.push(label);
        console.log(`${green("  \u2713")} ${label}`);
        return r;
      };
      console.log(green("bridge connected") + "\n");
      await runStep("imported the obby scene (workspace.Obby)", "forge_import", { json: JSON.stringify(scene), parent: "workspace" });
      for (const sc of scripts) {
        const args = { path: sc.path, source: readScript(sc.file), class: sc.class || "Script" };
        await runStep(`wrote ${sc.file} \u2192 ${sc.path}`, "forge_write", args);
      }
      const rTree = await bridge.submit("forge_tree", { root: "workspace", max_depth: 2 }, { timeoutMs: 30_000 });
      if (rTree.ok) {
        console.log(dim("\nworkspace now contains:"));
        console.log(rTree.result + "\n");
      }
      console.log(bold("Setup before playing:"));
      console.log("  1. Play the place (F5) and run the obby — coins, checkpoints, lava, the moving platform and the HUD already work.");
      console.log("  2. DataStore saves: File > Game Settings > Security > enable Studio Access to API Services (until then, coins are in-memory).");
      console.log("  3. Shop: create a gamepass in Creator (Economy > Passes), paste its id into ServerScriptService > ObbyScripts > ObbyShop (PASS_ID).");
      console.log(dim("\nNow tell the agent what to change — 'add a second floor', 'make stage 3 harder', 'add a speedrun timer' — it works on the live place."));
      bridge.stop();
      return;
    }

    case "inspect": {
      const file = (flags._pos || [])[0] || flags.file;
      if (!file) {
        console.error(red("usage: shipdock inspect <place.rbxl|place.rbxlx|model.rbxm|model.rbxmx> [--json]"));
        process.exit(1);
      }
      const { parsePlaceFile, ZstdUnsupportedError, partialBinaryInfo } = await import("../src/place/build.js");
      const { buildPlaceIndex, renderIndexText } = await import("../src/place/index.js");
      try {
        const model = parsePlaceFile(path.resolve(file));
        const index = buildPlaceIndex(model, { sourceLabel: file });
        if (flags.json) console.log(JSON.stringify(index, null, 2));
        else console.log(renderIndexText(index, { scriptLimit: flags.all ? 100000 : 80 }));
        for (const w of model.warnings || []) console.log(yellow(`  [warn] ${w}`));
      } catch (e) {
        if (e instanceof ZstdUnsupportedError || e.code === "ZSTD_UNSUPPORTED") {
          const inv = e.inventory || partialBinaryInfo(path.resolve(file));
          if (flags.json) {
            console.log(JSON.stringify({ unsupported: "zstd-binary", file, ...inv }, null, 2));
          } else {
            console.log(red(e.message));
            if (inv) {
              console.log(dim(`  header: ${inv.classCount} classes, ${inv.instanceCount} instances, version ${inv.version}`));
              console.log(dim(`  chunks: ${inv.chunks.map((c) => `${c.name}(${c.compression})`).join(" ")}`));
            }
          }
          process.exit(2);
        }
        console.error(red(`inspect failed: ${e.message}`));
        process.exit(1);
      }
      return;
    }

    case "extract": {
      const [place, dir] = flags._pos || [];
      if (!place || !dir) {
        console.error(red("usage: shipdock extract <place file> <output dir>"));
        process.exit(1);
      }
      const { parsePlaceFile } = await import("../src/place/build.js");
      const { extractPlace } = await import("../src/place/extract.js");
      const model = parsePlaceFile(path.resolve(place));
      const summary = extractPlace(model, path.resolve(dir));
      console.log(bold(`ShipDock extract — ${place}`));
      console.log(`  roots: ${summary.roots.join(", ")}`);
      console.log(`  ${summary.instances} instances → ${summary.scripts} script files in ${dir}`);
      console.log(dim("  edit the .lua / .shipdock.json / .instance.json files, then:"));
      console.log(dim(`  shipdock build ${dir} --base ${place} -o <out.rbxlx>`));
      return;
    }

    case "build": {
      const target = (flags._pos || [])[0];
      const out = flags.o || flags.out;
      if (!target || !out) {
        console.error(red("usage: shipdock build <place file | extracted dir> -o <out.rbxlx|out.rbxl> [--base <place file>] [--prune] [--compress lz4|zstd|none]"));
        process.exit(1);
      }
      const { parsePlaceFile, buildPlaceFile } = await import("../src/place/build.js");
      const targetAbs = path.resolve(target);
      let model;
      let projectDir = null;
      if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isDirectory()) {
        const base = flags.base;
        if (!base) {
          console.error(red("building from a directory needs --base <original place file> (untouched content is preserved from it)"));
          process.exit(1);
        }
        const { packWorkdir } = await import("../src/place/extract.js");
        model = parsePlaceFile(path.resolve(base));
        const packed = packWorkdir(model, targetAbs, { prune: Boolean(flags.prune) });
        console.log(dim(`  packed: ${packed.created.length} created, ${packed.updated.length} updated, ${packed.stats.scriptsWritten} script(s) written, ${packed.keptMissing.length} kept-missing${packed.pruned.length ? `, ${packed.pruned.length} pruned` : ""}`));
        projectDir = targetAbs;
      } else {
        model = parsePlaceFile(targetAbs);
      }
      const compression = flags.compress || "lz4";
      if (!["lz4", "zstd", "none"].includes(compression)) {
        console.error(red(`--compress must be lz4|zstd|none, got "${compression}"`));
        process.exit(1);
      }
      const built = await buildPlaceFile(model, path.resolve(out), {
        projectDir,
        compression,
        sharedStrings: flags["shared-strings"] ? "shared" : "string",
      });
      for (const w of built.report.warnings) console.log(yellow(`  [warn] ${w}`));
      if (!built.ok) {
        for (const e of built.report.errors) console.error(red(`  ${e}`));
        process.exit(1);
      }
      console.log(green(`✓ built ${out}`) + dim(`  via ${built.report.via}, ${built.report.instances} instances, output re-parsed and verified`));
      return;
    }

    case "diff": {
      const [aFile, bFile] = flags._pos || [];
      if (!aFile || !bFile) {
        console.error(red("usage: shipdock diff <before.place> <after.place>"));
        process.exit(1);
      }
      const { parsePlaceFile } = await import("../src/place/build.js");
      const { buildPlaceIndex, diffIndexes, renderDiffText } = await import("../src/place/index.js");
      const a = buildPlaceIndex(parsePlaceFile(path.resolve(aFile)), { sourceLabel: aFile });
      const b = buildPlaceIndex(parsePlaceFile(path.resolve(bFile)), { sourceLabel: bFile });
      console.log(renderDiffText(diffIndexes(a, b)));
      return;
    }

    case "lint": {
      const file = (flags._pos || [])[0] || flags.file;
      if (!file) {
        console.error(red("usage: shipdock lint <place file> [--json] [--luau-analyze <bin>]"));
        process.exit(1);
      }
      const { lintPlaceFile } = await import("../src/place/build.js");
      try {
        const r = lintPlaceFile(path.resolve(file), { luauAnalyzeBin: flags["luau-analyze"] || null });
        if (flags.json) {
          console.log(JSON.stringify(r, null, 2));
        } else {
          console.log(`${r.ok ? green("PASS") : red("FAIL")} ${file} (${r.format}) — ${r.instances} instances, ${r.scripts} scripts`);
          console.log(`luau-analyze: ${r.luau.available ? `ran (${r.luau.files} files, ${r.luau.diagnostics.length} diagnostic(s))` : dim("not found (skipped)")}`);
          for (const e of r.errors) console.log(red(`  [error] ${e}`));
          for (const w of r.warnings) console.log(yellow(`  [${w.level}] ${w.path}: ${w.message}`));
          console.log(dim("  remains unverified:"));
          for (const u of r.unverified) console.log(dim(`    - ${u}`));
        }
        process.exit(r.ok ? 0 : 1);
      } catch (e) {
        console.error(red(`lint failed: ${e.message}`));
        process.exit(1);
      }
      return;
    }

    case "context": {
      const [file, ...queryWords] = flags._pos || [];
      const query = queryWords.join(" ") || flags.query || "";
      if (!file || !query) {
        console.error(red('usage: shipdock context <place file> "<request words>" — e.g. shipdock context game.rbxlx "shop buy flow"'));
        process.exit(1);
      }
      const { parsePlaceFile } = await import("../src/place/build.js");
      const { buildPlaceIndex, queryContext, renderContextText } = await import("../src/place/index.js");
      const model = parsePlaceFile(path.resolve(file));
      const index = buildPlaceIndex(model, { sourceLabel: file });
      const ctx = queryContext(model, index, query, { limit: flags.limit ? Number(flags.limit) : 8 });
      console.log(flags.json ? JSON.stringify(ctx, null, 2) : renderContextText(ctx, index));
      return;
    }

    case "merge": {
      const [place, modelFile] = flags._pos || [];
      if (!place || !modelFile) {
        console.error(red("usage: shipdock merge <place> <model.rbxmx|model.rbxm> [-o out.rbxlx] [--into ServerStorage.Models] [--on-clash error|suffix|replace]"));
        process.exit(1);
      }
      const { parsePlaceFile, buildPlaceFile } = await import("../src/place/build.js");
      const { mergeModelIntoPlace } = await import("../src/place/merge.js");
      try {
        const base = parsePlaceFile(path.resolve(place));
        const incoming = parsePlaceFile(path.resolve(modelFile));
        const report = mergeModelIntoPlace(base, incoming, {
          intoPath: flags.into || "",
          onClash: flags["on-clash"] || "error",
        });
        const out = flags.o || flags.out || place;
        const built = await buildPlaceFile(base, path.resolve(out));
        if (!built.ok) {
          console.error(red(`merge failed at build: ${built.report.errors.join("; ")}`));
          process.exit(1);
        }
        console.log(green(`merged ${modelFile} into ${place} under "${report.intoPath}" → ${out} (verified ${built.report.instances} instances via ${built.report.via})`));
        for (const cp of report.createdParents) console.log(`  created container ${cp} (Folder)`);
        for (const m of report.merged) console.log(`  + ${m}`);
        for (const r of report.replaced) console.log(`  replaced ${r}`);
        for (const m of report.renamed) console.log(`  renamed ${m.from} -> ${m.to}`);
      } catch (e) {
        console.error(red(`merge failed: ${e.message}`));
        process.exit(1);
      }
      return;
    }

    case "doctor": {
      const { execFileSync: ex } = await import("node:child_process");
      const { configDir } = await import("../src/config.js");
      const { hasPublishConfig: hasPub } = await import("../src/place/publish.js");
      const { hasShipdockConfig } = await import("../src/tools/shipdock.js");
      const probe = (cmd, args) => {
        try {
          return ex(cmd, args, { stdio: "pipe", timeout: 8000 }).toString().split("\n")[0];
        } catch {
          return null;
        }
      };
      const mark = (ok, label, extra = "") => console.log(`${ok ? green("●") : yellow("○")} ${label}${extra ? dim(` — ${extra}`) : ""}`);
      console.log(bold("ShipDock doctor") + "\n");
      const provName = effectiveProvider(cfg);
      mark(Boolean(provName), `AI provider: ${provName ? `${provName} (${modelFor(cfg)})` : "none configured"}`, provName ? "" : "run `shipdock login --provider gemini` (free tier) or set GEMINI_API_KEY");
      mark(true, `config: ${configDir()}`, `bridge port ${cfg.bridge.port}`);
      try {
        const vault = vaultStatus();
        if (!vault.exists) {
          mark(false, "credentials vault: none yet", "run `shipdock login --provider <name>`");
        } else if (vault.mode === "encrypted" && vault.locked) {
          mark(false, "credentials vault: encrypted (locked)", `set ${VAULT_PASSPHRASE_ENV} to unlock`);
        } else {
          const stored = listCredentials().entries.length;
          if (vault.mode === "encrypted") {
            mark(true, `credentials vault: encrypted (${stored} stored)`, credentialsPath());
          } else {
            mark(false, `credentials vault: PLAIN (${stored} stored, unencrypted)`, "run `shipdock credentials encrypt`");
          }
        }
      } catch (e) {
        mark(false, "credentials vault: unreadable", e.message);
      }
      const mcp = await probeMcp(cfg.mcpUrl);
      mark(mcp.ok, `Studio MCP: ${mcp.ok ? `${mcp.toolCount} tools @ ${cfg.mcpUrl}` : "not reachable"}`, mcp.ok ? "" : "enable in Studio → Settings → Beta Features → MCP Server");
      mark(Boolean(cfg.bridge.token), "bridge token: saved locally", "paste into the ShipDock Bridge plugin (`shipdock studio` shows it)");
      const rojoV = probe(process.env.ROJO || "rojo", ["--version"]);
      mark(Boolean(rojoV), `rojo: ${rojoV || "not found"}`, rojoV ? "" : "needed only for .rbxl builds from a project (or build .rbxlx natively)");
      const luau = findLuauAnalyze();
      mark(Boolean(luau), `luau-analyze: ${luau || "not found"}`, luau ? "" : "optional; used by `shipdock analyze` / luau_analyze tool");
      mark(hasShipdockConfig(cfg), "ShipDock Cloud platform: " + (hasShipdockConfig(cfg) ? "configured" : "not configured"), hasShipdockConfig(cfg) ? "" : "set SHIPDOCK_URL + SHIPDOCK_MACHINE_TOKEN for cloud builds");
      mark(hasPub(cfg), "Roblox Open Cloud publish: " + (hasPub(cfg) ? "configured" : "not configured"), hasPub(cfg) ? "" : "set ROBLOX_OPEN_CLOUD_API_KEY or `shipdock credentials set roblox openCloudApiKey` (+ ROBLOX_UNIVERSE_ID / ROBLOX_PLACE_ID)");
      const { findZstdBin } = await import("../src/place/binary.js");
      console.log(dim(`\nlocal place engine: .rbxlx/.rbxmx full · .rbxl/.rbxm LZ4 read/write (native serializer) + ZSTD binary → ${findZstdBin() ? `decoded via ${findZstdBin()} CLI` : "inventory + guidance (install zstd CLI to decode)"}`));
      return;
    }

    case "publish": {
      const file = (flags._pos || [])[0];
      if (!file) {
        console.error(red("usage: shipdock publish <built.rbxl|built.rbxlx> [--universe <id>] [--place <id>] [--saved] [--yes]"));
        process.exit(1);
      }
      const { publishPlaceFile, validatePublishFile, publishConfig } = await import("../src/place/publish.js");
      const versionType = flags.saved ? "Saved" : "Published";
      try {
        const absFile = path.resolve(file);
        const resolved = publishConfig(cfg);
        const universeId = flags.universe || resolved.universeId;
        const placeId = flags.place || resolved.placeId;
        if (!resolved.apiKey) {
          console.error(red("no Roblox Open Cloud API key. Set ROBLOX_OPEN_CLOUD_API_KEY or run `shipdock credentials set roblox openCloudApiKey`."));
          process.exit(1);
        }
        if (!universeId || !placeId) {
          console.error(red("universeId and placeId are required: pass --universe/--place or set ROBLOX_UNIVERSE_ID / ROBLOX_PLACE_ID (config or env)."));
          process.exit(1);
        }
        if (!/^\d+$/.test(String(universeId)) || !/^\d+$/.test(String(placeId))) {
          console.error(red("universeId and placeId must be numeric ids (copy them from Creator Dashboard)."));
          process.exit(1);
        }
        // Validate locally and show exactly what will happen BEFORE any
        // confirmation prompt or network call.
        const validation = validatePublishFile(absFile);
        const instanceText = validation.instanceCount !== null ? dim(` · ${validation.instanceCount} instances`) : "";
        console.log(
          bold("publish") +
            dim(`  ${file} · ${(validation.bytes / 1024).toFixed(1)} KiB · ${validation.format}`) +
            instanceText +
            dim(` · universe ${universeId} · place ${placeId}`)
        );
        for (const warning of validation.warnings) console.log(yellow(`  warning: ${warning}`));
        if (versionType === "Saved") {
          console.log(dim("  versionType: Saved (staged private version — NOT live)"));
        } else {
          console.log(yellow("  versionType: Published — this replaces the LIVE game version immediately."));
          if (!flags.yes) await confirmLivePublish();
          else console.log(dim("  --yes given: publishing live (explicit authorization)"));
        }
        const r = await publishPlaceFile(absFile, { cfg, universeId: flags.universe, placeId: flags.place, versionType });
        for (const warning of r.warnings || []) console.log(yellow(`warning: ${warning}`));
        if (r.versionType === "Published") {
          console.log(
            green(`✓ published LIVE version ${r.versionNumber}`) +
              dim(` — universe ${r.universeId}, place ${r.placeId}, ${r.bytes} bytes (confirmed by Roblox)`)
          );
        } else {
          console.log(
            green(`✓ saved staged version ${r.versionNumber}`) +
              dim(` — universe ${r.universeId}, place ${r.placeId}, ${r.bytes} bytes (NOT live; confirmed by Roblox)`)
          );
        }
      } catch (e) {
        console.error(red(e.message));
        process.exit(1);
      }
      return;
    }

    case "tasks": {
      const [sub, arg1] = flags._pos || [];
      const { loadTasks, createTask, verifyTask, renderTask, renderTaskReport, resumeTask, renderResume, planTask, updateTaskItem } = await import("../src/tasks.js");
      const cwd = process.cwd();
      if (!sub) {
        const tasks = loadTasks(cwd);
        console.log(tasks.length ? tasks.map(renderTask).join("\n\n") : dim("no tasks yet — `shipdock tasks create \"title\" --place game.rbxlx`"));
        return;
      }
      if (sub === "create") {
        const title = [arg1, ...((flags._pos || []).slice(2))].filter(Boolean).join(" ") || flags.title;
        if (!title) {
          console.error(red('usage: shipdock tasks create "<title>" [--place <file>]'));
          process.exit(1);
        }
        const t = createTask(cwd, { title, placePath: flags.place || null });
        console.log(renderTask(t));
        return;
      }
      if (sub === "verify") {
        if (!arg1) {
          console.error(red("usage: shipdock tasks verify <id> [--place <file>]"));
          process.exit(1);
        }
        const { task, ok, problems } = verifyTask(cwd, arg1, { placePath: flags.place || null });
        console.log(renderTask(task));
        console.log(ok ? green("\nVERDICT: PASS") : red(`\nVERDICT: FAIL\n${problems.map((p) => `  - ${p}`).join("\n")}`));
        process.exit(ok ? 0 : 1);
      }
      if (sub === "update") {
        const idx = Number(arg1);
        const status = (flags._pos || [])[2] || flags.status;
        if (!Number.isInteger(idx) || !status) {
          console.error(red("usage: shipdock tasks update <index> <pending|doing|done|failed> --id <taskId> [--note ...]"));
          process.exit(1);
        }
        const id = flags.id;
        if (!id) { console.error(red("tasks update needs --id <taskId>")); process.exit(1); }
        const t = updateTaskItem(cwd, id, { itemIndex: idx, status, note: flags.note || null });
        console.log(renderTask(t));
        return;
      }
      if (sub === "report") {
        if (!arg1) { console.error(red("usage: shipdock tasks report <id>")); process.exit(1); }
        console.log(renderTaskReport(cwd, arg1, { placePath: flags.place || null }));
        return;
      }
      if (sub === "resume") {
        if (!arg1) { console.error(red("usage: shipdock tasks resume <id>")); process.exit(1); }
        console.log(renderResume(resumeTask(cwd, arg1)));
        return;
      }
      if (sub === "plan") {
        const title = [arg1, ...((flags._pos || []).slice(2))].filter(Boolean).join(" ") || flags.title;
        if (!title) {
          console.error(red('usage: shipdock tasks plan "<title>" [--place <file>] [--query "words"]'));
          process.exit(1);
        }
        const t = planTask(cwd, { title, placePath: flags.place || null, query: flags.query || "" });
        console.log(renderTask(t));
        return;
      }
      console.error(red(`unknown tasks subcommand: ${sub} (list | create | plan | update | verify | report | resume)`));
      process.exit(1);
    }

    case "txn": {
      const [sub, arg1] = flags._pos || [];
      const { listTransactions, loadTransaction, rollbackTransaction, recoverTransactions, renderTransaction } = await import("../src/transactions.js");
      const cwd = process.cwd();
      if (!sub || sub === "list") {
        const list = listTransactions(cwd);
        console.log(
          list.length
            ? list
                .map((t) => `${t.id} [${t.status}] ${t.title || "(untitled)"}${t.taskId ? ` (task ${t.taskId})` : ""} — ${t.files} file(s), ${t.createdAt}${t.interrupted ? "\n  INTERRUPTED mid-apply — run: shipdock txn recover " + t.id : ""}`)
                .join("\n")
            : dim("no transactions yet — batch edits with the agent's txn_apply tool (backups land in .shipdock/backups/)")
        );
        return;
      }
      if (sub === "show") {
        if (!arg1) { console.error(red("usage: shipdock txn show <id>")); process.exit(1); }
        const j = loadTransaction(cwd, arg1);
        if (!j) { console.error(red(`no such transaction: ${arg1}`)); process.exit(1); }
        console.log(renderTransaction(j));
        return;
      }
      if (sub === "rollback") {
        if (!arg1) { console.error(red("usage: shipdock txn rollback <id> [--force]")); process.exit(1); }
        const r = rollbackTransaction(cwd, arg1, { force: Boolean(flags.force) });
        if (r.ok) {
          console.log(green(`✓ transaction ${arg1} rolled back`) + dim(r.already ? " (was already rolled back)" : r.forced ? " (forced over post-commit changes)" : ""));
          return;
        }
        console.error(red(`rollback refused:\n${(r.problems || []).map((p) => `  - ${p}`).join("\n")}`));
        process.exit(1);
      }
      if (sub === "recover") {
        const reports = recoverTransactions(cwd, arg1 || null);
        if (!reports.length) { console.log(dim("no interrupted transactions to recover")); return; }
        for (const rep of reports) {
          console.log(`${green("✓ recovered")} ${rep.id}: restored [${rep.restored.join(", ") || "none"}], untouched [${rep.untouched.join(", ") || "none"}]`);
          for (const p of rep.problems) console.log(red(`  ! ${p}`));
        }
        return;
      }
      console.error(red(`unknown txn subcommand: ${sub} (list | show <id> | rollback <id> [--force] | recover [<id>])`));
      process.exit(1);
    }

    case "sync": {
      const [sub, arg1] = flags._pos || [];
      const { listSyncStates, loadSyncState, renderSyncStatus } = await import("../src/sync.js");
      const cwd = process.cwd();
      if (!sub || sub === "status") {
        const place = flags.place || arg1 || null;
        if (place) {
          console.log(renderSyncStatus(loadSyncState(cwd, place), place));
          return;
        }
        const list = listSyncStates(cwd);
        console.log(
          list.length
            ? list.map((s) => `${s.placePath}: [${s.status}] ${s.scripts} script(s)${s.lastSyncAt ? `, last ${s.lastSyncAt}` : ""}${s.interrupted ? "\n  INTERRUPTED mid-sync — recover with studio_sync_recover in the agent (needs the live bridge)" : ""}`).join("\n")
            : dim("no sync state yet — plan/apply a first sync with the agent's studio_sync_* tools (bridge tier; script sources only)")
        );
        return;
      }
      console.error(red(`unknown sync subcommand: ${sub} (status [--place f]) — plan/apply/recover run through the agent's studio_sync_* tools, which hold the live bridge connection`));
      process.exit(1);
    }

    case "help":
    case "--help":
    case "-h": {
      printHelp();
      return;
    }

    case "tui": {
      await runTUI(cfg);
      return;
    }

    default:
      console.error(red(`unknown command: ${command}`));
      printHelp();
      process.exit(1);
      return;
  }
}

async function runTUI(cfg) {
  const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
  try {
    await bridge.start();
  } catch (e) {
    console.error(yellow(`bridge disabled (port ${cfg.bridge.port} busy): ${e.message}`));
  }
  const session = new Session({
    cfg,
    cwd: process.cwd(),
    bridgeServer: bridge.server ? bridge : null,
    luauAnalyzePath: findLuauAnalyze(),
    ui: {},
  });
  try {
    await session.init();
  } catch (e) {
    console.error(red(`init: ${e.message}`));
  }
  const tui = new TUI(session);
  session.ui = tui; // wire the event sink
  const ok = await tui.start();
  if (!ok) {
    bridge.stop();
    return;
  }
  process.on("exit", () => bridge.stop());
  // keep the bridge alive while the TUI runs
  await new Promise(() => {
    /* stays until process exit */
  });
}

async function oneShot(cfg, prompt) {
  const bridge = new BridgeServer({ port: cfg.bridge.port, host: cfg.bridge.host, token: cfg.bridge.token });
  try {
    await bridge.start();
  } catch {
    /* bridge optional in one-shot */
  }
  const session = new Session({
    cfg,
    cwd: process.cwd(),
    bridgeServer: bridge.server ? bridge : null,
    luauAnalyzePath: findLuauAnalyze(),
    ui: {
      // A-12: model/tool text is untrusted — strip terminal escapes at
      // every write to stdout/stderr (same sinks as the TUI).
      onText: (d) => process.stdout.write(stripTerminalEscapes(d)),
      onToolStart: (tool, args) => {
        let a;
        try {
          a = JSON.stringify(args || {});
        } catch {
          a = "{}";
        }
        a = stripTerminalEscapes(a);
        if (a.length > 80) a = a.slice(0, 77) + "…";
        process.stderr.write(gray(`[tool] ${tool.name}(${a})\n`));
      },
      onToolEnd: (tool, args, result) => {
        const first = stripTerminalEscapes(result).split("\n")[0].slice(0, 120);
        process.stderr.write(String(result || "").startsWith("ERROR") ? red(`  ↳ ${first}\n`) : dim(`  ↳ ${first}\n`));
      },
      onWarn: (m) => process.stderr.write(red(stripTerminalEscapes(m) + "\n")),
      onInfo: (m) => process.stderr.write(gray(stripTerminalEscapes(m) + "\n")),
      onStatus: (m) => {
        if (String(m).includes("tok")) process.stderr.write(gray(m + "\n"));
      },
    },
  });
  await session.init();
  let out;
  try {
    out = await session.send(prompt);
  } catch (e) {
    console.error(red(`error: ${e.message || e}`) + "\n");
    bridge.stop();
    process.exit(1);
  }
  process.stdout.write("\n");
  bridge.stop();
  process.exit(out.ok ? 0 : 1);
}

function printHelp() {
  console.log(`
${bold("ShipDock")} — local AI development environment for Roblox games (formerly RoForge; both names work). BYOK, zero backend.

${bold("Usage")}
  shipdock (= roforge)        interactive TUI (starts the local bridge)
  shipdock chat -m "prompt"   one-shot mode (streams to stdout)
  shipdock studio             keep the Studio bridge running + show connection status
  shipdock tools              list all tools
  shipdock login --provider <p> store a key (gemini|groq|openrouter|anthropic|openai|local|compatible)
  shipdock credentials <list|set|remove|encrypt|decrypt|migrate> [ns name]
                                credential vault (ai|roblox|generic); set $SHIPDOCK_VAULT_PASSPHRASE to encrypt at rest
  shipdock providers [--models [provider]]  providers, keys, capabilities and routing; --models discovers live model ids
  shipdock install-plugin [bridge|client]   install a plugin into Studio (default: bridge)
                                          --name <file> installs under a different filename
  shipdock pro                show RoForge Pro license status (needs Studio bridge)
  shipdock demo house         build the demo house in your open place (needs the bridge plugin)
  shipdock scaffold obby      push a playable obby (checkpoints, coins, saves, shop, HUD) into your place
  shipdock analyze <file...>  run the official Luau analyzer on files
  shipdock config [set k v]   show / set configuration
  shipdock version

${bold("ShipDock place engine (works without Studio)")}
  shipdock inspect <place.rbxl|rbxlx|rbxm|rbxmx> [--json]
                                index a place file: scripts, require graph, remotes, warnings
  shipdock extract <place> <dir>
                                unpack a place into editable .lua/.meta.json files
  shipdock build <dir|place> -o <out.rbxlx|out.rbxl> [--base <place>] [--prune] [--compress lz4|zstd|none]
                                pack/validate/reserialize (output is re-parsed to verify)
  shipdock diff <before> <after>
                                script-level diff of two place files
  shipdock publish <built.rbxl|rbxlx> [--universe <id>] [--place <id>] [--saved] [--yes]
                                publish via Roblox Open Cloud (needs ROBLOX_OPEN_CLOUD_API_KEY etc.);
                                live publishes need a confirmation prompt or --yes; 10 MiB limit
  shipdock lint <place> [--json]      validation + intelligence warnings + luau-analyze gate
  shipdock context <place> "<words>"  ranked relevant scripts/remotes/UI + dependency closure
  shipdock merge <place> <model> [-o out] [--into path] [--on-clash error|suffix|replace]
  shipdock tasks [create "<title>" [--place f] | plan "<title>" --place f --query "..." | verify <id> | report <id> | resume <id>]
                                structured multi-step tasks with mechanical verification
  shipdock txn [list | show <id> | rollback <id> [--force] | recover [<id>]]
                                multi-file transaction journal: backups, rollback, crash recovery
  shipdock sync [status [--place f]]
                                Studio<->file script-sync journal (plan/apply/recover via agent tools)
  shipdock doctor               environment status: providers, Studio, bridge, rojo, publishing

${bold("How it connects to Studio")}
  1. Built-in MCP (recommended): Studio → File → Studio Settings → Beta Features →
     ${bold("MCP Server")} — roforge talks to it at http://localhost:3004/mcp automatically.
  2. RoForge Bridge plugin (not in the Roblox Toolbox — install from here):
     ${bold("roforge install-plugin")}  →  Studio: File → Plugins (it's now listed)
     then paste the bridge token (shown by ${bold("roforge studio")}) into the plugin dock.

${bold("Model providers (BYOK, zero backend)")}
  auto (default): first configured key wins, free tiers first:
  gemini → groq → openrouter → anthropic → openai
  free tiers: Gemini 2.5 Flash (~1,500 req/day), Groq Llama 3.3 70B (~1,000 req/day),
  OpenRouter ":free" models (e.g. nvidia/nemotron-3-super-120b-a12b:free)
  pin: --provider <p> or --model <provider>:<model> · ROFORGE_FREE_FIRST=0

${bold("Config & keys")}
  ~/.shipdock/config.json (legacy ~/.roforge honored if present) · env: GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY,
  ANTHROPIC_API_KEY, OPENAI_API_KEY, ROFORGE_MODEL, ROFORGE_PROVIDER,
  ROFORGE_MCP_URL, ROFORGE_BRIDGE_PORT, ROFORGE_STUDIO_MODE (auto|mcp|bridge)
  --no-color · ROFORGE_NO_COLOR / NO_COLOR=1   disable ANSI colors
`);
}

main().catch((e) => {
  console.error(red(`error: ${e.stack || e.message || e}`));
  process.exit(1);
});
