// ShipDock project intelligence — the index that lets the AI (and the
// developer) understand a whole game before touching it: scripts with
// requires/remote-ops/services, a relationship graph, remote cross-links
// (who fires, who listens, who is dangling), UI structure, heuristic game
// systems, and conflict/missing-reference warnings.
//
// Evidence discipline (important): everything in a file-derived index is
// STATIC analysis of literal names/paths in source code. Relationships
// carry `evidence: "static"` and a `confidence` ("static-literal" when the
// name/path was written literally in code, "static-heuristic" when inferred
// from variable names or naming patterns). "runtime-confirmed" is reserved
// for facts merged from live Studio inspection (mergeRuntimeEvidence) —
// ShipDock never upgrades static guesses to runtime claims on its own.
import crypto from "node:crypto";
import { walkAll, walk, isScript, scriptSource, findByPath, buildPathMap, propValue } from "./model.js";

export function hashSource(src) {
  return crypto.createHash("sha256").update(src || "").digest("hex").slice(0, 12);
}

const REMOTE_CLASSES = new Set(["RemoteEvent", "RemoteFunction", "BindableEvent", "BindableFunction"]);

const KNOWN_SERVICES = new Set([
  "AnalyticsService", "BodyForceService", "Chat", "CollectionService", "ContextActionService",
  "CoreGui", "DataStoreService", "Debris", "HSRDataContentProvider", "HttpService",
  "Lighting", "MarketplaceService", "MemoryStoreService", "Players", "ReplicatedFirst",
  "ReplicatedStorage", "RunService", "ServerScriptService", "ServerStorage", "SoundService",
  "StarterGui", "StarterPack", "StarterPlayer", "Teams", "TeleportService", "TextChatService",
  "TweenService", "UserInputService", "VoiceChatService", "Workspace",
]);

// Segments that are signals/properties, not child instances — a ref chain
// ending in one of these is legitimate code, not a missing instance.
const MEMBER_SEGMENTS = new Set([
  "LocalPlayer", "PlayerAdded", "PlayerRemoving", "CharacterAdded", "CharacterRemoving",
  "ChildAdded", "ChildRemoved", "DescendantAdded", "DescendantRemoving", "Name", "Parent",
  "CurrentCamera", "Terrain", "Mouse", "Position", "CFrame", "Health", "WaitForChild",
]);

// ---------------------------------------------------------------- sources ---

function varAssignments(src) {
  // local X = <rhs to end of line>  (first declarator only — good enough for
  // the overwhelmingly common `local remote = path:WaitForChild("X")` shape)
  const vars = new Map(); // name -> {rhs, lookupName?, createdClass?, dottedBase?}
  for (const m of src.matchAll(/\blocal\s+(?:\w+\s*,\s*)*(\w+)\s*=\s*([^\n;]+)/g)) {
    vars.set(m[1], { rhs: m[2].trim() });
  }
  for (const [name, v] of vars) {
    const lookup = v.rhs.match(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)/);
    if (lookup) v.lookupName = lookup[1];
    const created = v.rhs.match(/Instance\.new\(\s*["'](RemoteEvent|RemoteFunction|BindableEvent|BindableFunction)["']\s*\)/);
    if (created) v.createdClass = created[1];
  }
  // var.Name = "X" assignments give created instances their real names.
  for (const m of src.matchAll(/\b(\w+)\.Name\s*=\s*["']([^"']+)["']/g)) {
    const v = vars.get(m[1]);
    if (v && v.createdClass) v.createdName = m[2];
    else if (v && !v.lookupName) v.assignedName = m[2];
  }
  return vars;
}

function resolveVarName(varName, vars) {
  const v = vars.get(varName);
  if (!v) return null;
  if (v.lookupName) return v.lookupName;
  if (v.createdName) return v.createdName;
  if (v.assignedName) return v.assignedName;
  // local x = SomeTable.ShopBuy  → last segment is the best static guess.
  const dotted = v.rhs.match(/([\w]+)\s*$/);
  if (dotted && /[:.]/.test(v.rhs)) return dotted[1];
  return null;
}

const OP_METHODS = {
  FireServer: "fire-to-server", FireClient: "fire-to-client",
  InvokeServer: "invoke-to-server", InvokeClient: "invoke-to-client",
  Fire: "fire-bindable", Invoke: "invoke-bindable",
};

// Extract simple facts from one script's source. Conservative regexes over
// literals — enough to build a navigable graph, never claimed as a full
// Luau AST analysis.
export function analyzeScriptSource(src, selfPath, roots, pathMap = null) {
  const facts = {
    requires: [], // {expr, resolved: path|null, kind}
    remotesUsed: [], // names passed to WaitForChild/FindFirstChild (literal)
    dataStores: [],
    createsRemote: [], // class names from Instance.new("RemoteEvent"|…)
    creates: [], // {className, name|null}
    playerService: false,
    httpService: false,
    servicesUsed: [],
    remoteOps: [], // {name, op, method, signal?, via: "literal-name"|"variable", confidence}
    instanceRefs: [], // {expr, resolved}
    connects: 0,
    waits: 0,
  };
  if (!src) return facts;

  facts.connects = (src.match(/:Connect\s*\(/g) || []).length + (src.match(/\.Connect\s*\(/g) || []).length;
  facts.waits = (src.match(/WaitForChild/g) || []).length;
  facts.playerService = /GetService\(\s*["']Players["']/.test(src) || /game\.Players\b/.test(src);
  facts.httpService = /GetService\(\s*["']HttpService["']/.test(src) || /game\.HttpService\b/.test(src) || /HttpService:/.test(src);

  const services = new Set();
  for (const m of src.matchAll(/GetService\(\s*["']([\w]+)["']\s*\)/g)) services.add(m[1]);
  for (const m of src.matchAll(/\bgame\.([A-Z][\w]*)\b/g)) if (KNOWN_SERVICES.has(m[1])) services.add(m[1]);
  facts.servicesUsed = [...services].sort();

  for (const m of src.matchAll(/GetDataStore\(\s*["']([^"']+)["']/g)) facts.dataStores.push(m[1]);

  const vars = varAssignments(src);

  // Variable bases for require(): local RS = game:GetService("ReplicatedStorage")
  // then require(RS.ShopModule) resolves via the variable's literal base path.
  const varBases = new Map();
  for (const [varName, v] of vars) {
    const svc = v.rhs.match(/^game[:.]GetService\(\s*["']([\w]+)["']\s*\)((?:\.[\w]+)*)/);
    const dotted = v.rhs.match(/^game\.([\w.]+)/);
    if (svc) varBases.set(varName, [svc[1], ...segmentNames(svc[2] || "")]);
    else if (dotted) varBases.set(varName, dotted[1].split("."));
  }

  // require(...) expressions: allow one level of nested parens (GetService("X")).
  for (const m of src.matchAll(/\brequire\s*\(\s*((?:[^()]|\([^()]*\)){1,300})\)/g)) {
    const expr = m[1].trim();
    let resolved = resolveRequire(expr, selfPath, roots, pathMap);
    if (!resolved) {
      const vm = expr.match(/^(\w+)((?:\.[\w]+)+)$/);
      if (vm && varBases.has(vm[1])) {
        const parts = [...varBases.get(vm[1]), ...segmentNames(vm[2])];
        if (pathMap ? pathMap.has(parts.join(".")) : findByPath(roots, parts.join("."))) resolved = parts.join(".");
      }
    }
    facts.requires.push({ expr, resolved, kind: requireKind(expr) });
  }

  // Instance.new("RemoteEvent"|…) creations (class + best-known name).
  for (const m of src.matchAll(/Instance\.new\(\s*["'](RemoteEvent|RemoteFunction|BindableEvent|BindableFunction)["']\s*\)/g)) {
    facts.createsRemote.push(m[1]);
  }
  for (const [varName, v] of vars) {
    if (v.createdClass) facts.creates.push({ className: v.createdClass, name: v.createdName || null, via: varName });
  }

  // Literal lookups.
  for (const m of src.matchAll(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']/g)) {
    facts.remotesUsed.push(m[1]);
  }

  // Direct chains: …WaitForChild("X"):FireServer( / :InvokeServer( …
  for (const m of src.matchAll(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)\s*:\s*(FireServer|FireClient|InvokeServer|InvokeClient|Fire|Invoke)\s*\(/g)) {
    facts.remoteOps.push({ name: m[1], op: OP_METHODS[m[2]], method: m[2], via: "literal-chain", confidence: "static-literal" });
  }

  // Variable ops: X:FireServer( / X:Invoke( / X.Fire( …
  for (const m of src.matchAll(/\b(\w+)\s*[:.](FireServer|FireClient|InvokeServer|InvokeClient|Fire|Invoke)\s*\(/g)) {
    if (["Instance", "game", "script"].includes(m[1])) continue;
    const fromVar = resolveVarName(m[1], vars);
    // Not a tracked variable? Then this is a dotted chain (Remotes.ShopBuy:FireServer)
    // and the identifier itself is the remote name (heuristic confidence).
    const name = fromVar || m[1];
    facts.remoteOps.push({ name, op: OP_METHODS[m[2]], method: m[2], via: fromVar ? `variable:${m[1]}` : "dotted-chain", confidence: vars.get(m[1])?.lookupName ? "static-literal" : "static-heuristic" });
  }

  // Signal listens: X.OnServerEvent:Connect / X.Event:Connect
  for (const m of src.matchAll(/\b(\w+)\.(On\w+|Event)\s*[:.]\s*Connect\s*\(/g)) {
    const name = resolveVarName(m[1], vars);
    if (name) facts.remoteOps.push({ name, op: "listen", method: m[2], signal: m[2], via: `variable:${m[1]}`, confidence: vars.get(m[1])?.lookupName ? "static-literal" : "static-heuristic" });
  }
  // Signal assigns: X.OnServerInvoke = function … / X.OnInvoke = …
  for (const m of src.matchAll(/\b(\w+)\.(On\w+)\s*=\s*function/g)) {
    const name = resolveVarName(m[1], vars);
    if (name) facts.remoteOps.push({ name, op: "listen", method: m[2], signal: m[2], via: `variable:${m[1]}`, confidence: vars.get(m[1])?.lookupName ? "static-literal" : "static-heuristic" });
  }
  // Direct literal listens on chains: Remotes.ShopBuy.OnServerEvent:Connect
  for (const m of src.matchAll(/\.([\w]+)\.(On\w+)\s*[:.]\s*Connect\s*\(/g)) {
    facts.remoteOps.push({ name: m[1], op: "listen", method: m[2], signal: m[2], via: "dotted-chain", confidence: "static-literal" });
  }

  // Literal instance-path references: game.A.B.C and game:GetService("A").B.C
  const refSeen = new Set();
  const refPatterns = [
    /\bgame:GetService\(\s*["'][\w]+["']\s*\)(?:\.[\w]+)+/g,
    /\bgame(?:\.[\w]+){2,}/g,
  ];
  for (const re of refPatterns) {
    for (const m of src.matchAll(re)) {
      const expr = m[0].trim();
      if (refSeen.has(expr)) continue;
      refSeen.add(expr);
      facts.instanceRefs.push({ expr, resolved: resolveRequire(expr, selfPath, roots, pathMap) });
    }
  }

  // Dedup identical ops (same name+op+method).
  const seenOps = new Set();
  facts.remoteOps = facts.remoteOps.filter((o) => {
    const k = `${o.name}\0${o.op}\0${o.method || ""}\0${o.signal || ""}`;
    if (seenOps.has(k)) return false;
    seenOps.add(k);
    return true;
  });

  return facts;
}

function requireKind(expr) {
  if (/^game[:.]/.test(expr) || /GetService/.test(expr)) return "absolute";
  if (/^script[:.]/.test(expr)) return "relative-to-script";
  if (/^["']/.test(expr)) return "asset-id-or-string";
  return "dynamic";
}

// Resolve literal require paths we can prove: game:GetService("S").A.B,
// game.S.A.B, script.Parent.A.B, script.A.B (relative to this script).
export function resolveRequire(expr, selfPath, roots, pathMap = null) {
  try {
    let parts = null;
    const svc = expr.match(/^game[:.]GetService\(\s*["']([^"']+)["']\s*\)((?:\s*[:.]\s*[\w]+)*)$/);
    const dotted = expr.match(/^game\.([\w.]+)$/);
    const scriptRel = expr.match(/^script((?:\.[\w]+)+)$/);
    if (svc) {
      parts = [svc[1], ...segmentNames(svc[2])];
    } else if (dotted) {
      parts = dotted[1].split(".");
    } else if (scriptRel) {
      const segs = segmentNames(scriptRel[1]);
      const selfParts = selfPath.split(".");
      let base = selfParts.slice(0, -1); // script's parent
      let i = 0;
      if (segs[0] === "Parent") {
        i = 1;
        // one Parent per leading segment
        while (segs[i] === "Parent") {
          i++;
          base = base.slice(0, -1);
        }
      }
      parts = [...base, ...segs.slice(i)];
    }
    if (!parts || !parts.length) return null;
    // E-01: bulk callers pass a prebuilt pathMap — existence via Map.has is
    // equivalent to findByPath(...) !== null and O(1) instead of O(siblings).
    return (pathMap ? pathMap.has(parts.join(".")) : findByPath(roots, parts.join("."))) ? parts.join(".") : null;
  } catch {
    return null;
  }
}

function segmentNames(s) {
  return (s.match(/[\w]+/g) || []).filter((x) => x !== "GetService");
}

// Placement lint: small, high-confidence rules only.
const PLACEMENT_RULES = [
  {
    test: (n, parentPath) => n.className === "LocalScript" && parentPath.startsWith("ServerScriptService"),
    msg: "LocalScript under ServerScriptService will never run (move it to StarterPlayer/StarterGui/ReplicatedFirst).",
  },
  {
    test: (n, parentPath) => n.className === "Script" && /StarterPlayerScripts|StarterGui|StarterCharacterScripts/.test(parentPath),
    msg: "server Script in a client container (StarterPlayerScripts/StarterGui) — its server identity differs; use a LocalScript or move it server-side.",
  },
  {
    test: (n) => isScript(n) && !scriptSource(n).trim(),
    msg: "script has empty Source.",
  },
];

function executionContextOf(script) {
  if (script.className === "LocalScript") return "client";
  if (script.className === "Script") return "server";
  // ModuleScript: infer from container, labelled heuristic at use sites.
  const p = script.path;
  if (/^(StarterPlayer|StarterGui|ReplicatedFirst)\b/.test(p)) return "client-module";
  if (/^(ServerScriptService|ServerStorage)\b/.test(p)) return "server-module";
  return "shared-module";
}

const TOKEN_STOPWORDS = new Set([
  "service", "script", "client", "server", "main", "handler", "controller", "module",
  "remote", "remotes", "event", "function", "system", "scripts", "starter", "utils", "util", "shared", "game", "player",
  "object", "value", "data", "gui", "ui", "the", "and", "for",
]);

export function nameTokens(text) {
  if (!text) return [];
  const parts = String(text)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/);
  return parts
    .map((p) => p.toLowerCase())
    .filter((p) => p.length >= 3 && !TOKEN_STOPWORDS.has(p));
}

// Build the full intelligence index for a parsed place model.
export function buildPlaceIndex(model, { sourceLabel = "" } = {}) {
  const roots = model.roots;
  const pathMap = buildPathMap(roots); // E-01: one O(n) map for all per-script lookups
  const scripts = [];
  const remotes = [];
  const ui = [];
  const warnings = [];
  const byClass = {};
  let instances = 0;

  const allNames = new Map(); // instance name -> [paths]
  walkAll(roots, (node, path) => {
    instances++;
    byClass[node.className] = (byClass[node.className] || 0) + 1;
    if (node.name) {
      if (!allNames.has(node.name)) allNames.set(node.name, []);
      allNames.get(node.name).push(path);
    }
  });

  walkAll(roots, (node, path) => {
    if (REMOTE_CLASSES.has(node.className)) {
      remotes.push({
        path, className: node.className, name: node.name,
        referencedBy: [], createdInCode: false,
        serverHandlers: [], clientHandlers: [], serverFires: [], clientFires: [],
        invokesToServer: [], invokesToClient: [], bindableFires: [], bindableInvokes: [], bindableListens: [],
        evidence: "static",
      });
    }
    if (node.className === "ScreenGui" || node.className === "SurfaceGui" || node.className === "BillboardGui") {
      const entry = {
        path, className: node.className, name: node.name,
        buttons: [], labels: [], scriptsInside: [], descendantCount: 0,
        evidence: "static",
      };
      walk(node, (d, p2) => {
        if (d === node) return;
        entry.descendantCount++;
        const rel = p2.slice(path.length + 1);
        if (d.className === "TextButton" || d.className === "ImageButton") {
          entry.buttons.push({ path: p2, name: d.name, className: d.className, text: propValue(d, "Text") || "" });
          void rel;
        } else if (d.className === "TextLabel") {
          entry.labels.push({ path: p2, name: d.name, className: d.className, text: propValue(d, "Text") || "" });
        }
        if (isScript(d)) entry.scriptsInside.push(p2);
      }, path.split(".").slice(0, -1).join("."));
      entry.buttons = entry.buttons.slice(0, 40);
      entry.labels = entry.labels.slice(0, 40);
      ui.push(entry);
    }
    // Duplicate sibling names make path-based edits ambiguous.
    const seen = new Map();
    for (const c of node.children) {
      if (seen.has(c.name)) {
        warnings.push({
          level: "warn", path: `${path}.${c.name}`, evidence: "static", confidence: "static-literal",
          message: `duplicate sibling name "${c.name}" (${seen.get(c.name)} and ${c.className}) — dotted-path lookups bind the first match`,
        });
      } else seen.set(c.name, c.className);
    }
    for (const rule of PLACEMENT_RULES) {
      const parentPath = path.split(".").slice(0, -1).join(".");
      if (rule.test(node, parentPath)) warnings.push({ level: "warn", path, evidence: "static", confidence: "static-literal", message: rule.msg });
    }
    if (isScript(node)) {
      const src = scriptSource(node);
      const facts = analyzeScriptSource(src, path, roots, pathMap);
      const script = {
        path,
        className: node.className,
        name: node.name,
        parentPath: path.split(".").slice(0, -1).join("."),
        lines: src ? src.split("\n").length : 0,
        chars: src.length,
        hash: hashSource(src),
        disabled: propValue(node, "Disabled") === true,
        ...facts,
      };
      script.executionContext = executionContextOf(script);
      script.evidence = "static"; // script facts never become runtime-confirmed from a GUI overlay
      scripts.push(script);
    }
  });

  const remoteByName = new Map();
  for (const r of remotes) {
    if (!remoteByName.has(r.name)) remoteByName.set(r.name, []);
    remoteByName.get(r.name).push(r);
  }

  // Cross-link remotes by name using every script's ops.
  const relationships = [];
  const addRel = (from, to, kind, confidence, extra = {}) =>
    relationships.push({ from, to, kind, evidence: "static", confidence, ...extra });

  for (const s of scripts) {
    for (const req of s.requires) {
      if (req.resolved) addRel(s.path, req.resolved, "requires", req.kind === "dynamic" ? "static-heuristic" : "static-literal", { expr: req.expr });
    }
    for (const created of s.creates || []) {
      addRel(s.path, null, "creates-in-code", "static-literal", { className: created.className, name: created.name });
    }
    for (const op of s.remoteOps) {
      const targets = remoteByName.get(op.name) || [];
      const target = targets[0] || null;
      if (target) {
        if (op.op === "listen") addRel(s.path, target.path, op.signal === "OnServerEvent" || op.signal === "OnServerInvoke" ? "remote-listen-server" : op.signal === "OnClientEvent" || op.signal === "OnClientInvoke" ? "remote-listen-client" : "bindable-listen", op.confidence, { signal: op.signal });
        else addRel(s.path, target.path, op.op, op.confidence, { method: op.method });
      }
      // Bucket the op onto every instance with that name (first is primary).
      for (const r of targets) {
        if (op.op === "listen") {
          if (op.signal === "OnServerInvoke" || op.signal === "OnServerEvent") r.serverHandlers.push({ script: s.path, signal: op.signal });
          else if (op.signal === "OnClientEvent" || op.signal === "OnClientInvoke") r.clientHandlers.push({ script: s.path, signal: op.signal });
          else r.bindableListens.push({ script: s.path, signal: op.signal });
        } else if (op.op === "fire-to-server") r.clientFires.push(s.path);
        else if (op.op === "fire-to-client") r.serverFires.push(s.path);
        else if (op.op === "invoke-to-server") r.invokesToServer.push(s.path);
        else if (op.op === "invoke-to-client") r.invokesToClient.push(s.path);
        else if (op.op === "fire-bindable") r.bindableFires.push(s.path);
        else if (op.op === "invoke-bindable") r.bindableInvokes.push(s.path);
      }
    }
    if (s.parentPath) addRel(s.path, s.parentPath, "contained-in", "static-literal");
  }

  for (const r of remotes) {
    for (const s of scripts) {
      if (s.remotesUsed.includes(r.name)) r.referencedBy.push(s.path);
    }
    r.referencedBy = [...new Set(r.referencedBy)];
    r.createdInCode = scripts.some((s) => (s.creates || []).some((c) => c.className === r.className && c.name === r.name)) ||
      scripts.some((s) => s.createsRemote.includes(r.className));
    const touched = r.serverHandlers.length + r.clientHandlers.length + r.clientFires.length + r.serverFires.length +
      r.invokesToServer.length + r.invokesToClient.length + r.bindableFires.length + r.bindableListens.length;
    if (!touched && !r.createdInCode) {
      warnings.push({ level: "info", path: r.path, evidence: "static", confidence: "static-literal", message: `${r.className} "${r.name}" has no statically-found handlers, fires, or code-creators (dynamic names may still use it)` });
    }
    // Dangling / deadlock-prone configurations (static findings).
    if (r.className === "RemoteEvent" && r.clientFires.length && !r.serverHandlers.length) {
      warnings.push({ level: "warn", path: r.path, evidence: "static", confidence: "static-literal", message: `clients fire "${r.name}" (${r.clientFires.join(", ")}) but no server handler (OnServerEvent) was found in any script — calls go nowhere` });
    }
    if (r.className === "RemoteFunction" && !r.serverHandlers.some((h) => h.signal === "OnServerInvoke")) {
      warnings.push({ level: "warn", path: r.path, evidence: "static", confidence: "static-literal", message: `RemoteFunction "${r.name}" has no OnServerInvoke handler in any script — InvokeServer/InvokeClient calls will wait forever` });
    }
    if (r.className === "RemoteEvent" && r.clientHandlers.length && !r.serverFires.length && !r.serverHandlers.length) {
      warnings.push({ level: "info", path: r.path, evidence: "static", confidence: "static-literal", message: `clients listen on "${r.name}" but no server fire (FireClient) was found` });
    }
  }

  // Duplicate remote instances with the same name are ambiguous for
  // WaitForChild-based lookups from other containers.
  for (const [name, list] of remoteByName) {
    if (list.length > 1) {
      warnings.push({ level: "warn", path: list[0].path, evidence: "static", confidence: "static-literal", message: `${list.length} ${list[0].className} instances named "${name}" (${list.map((r) => r.path).join(", ")}) — name-based lookups are ambiguous` });
    }
  }

  // Code-created duplicates + client/server responsibility mistakes.
  const createdByName = new Map();
  for (const s of scripts) {
    for (const c of s.creates || []) {
      if (!c.name) continue;
      if (!createdByName.has(c.name)) createdByName.set(c.name, []);
      createdByName.get(c.name).push({ script: s.path, className: c.className });
    }
    for (const ds of s.dataStores) {
      if (s.executionContext === "client") {
        warnings.push({ level: "error", path: s.path, evidence: "static", confidence: "static-literal", message: `DataStore "${ds}" accessed from a LocalScript — DataStoreService is server-only; route this through a RemoteEvent/RemoteFunction` });
      }
    }
    for (const c of s.creates || []) {
      if (s.executionContext === "client" && (c.className === "RemoteEvent" || c.className === "RemoteFunction")) {
        warnings.push({ level: "warn", path: s.path, evidence: "static", confidence: "static-literal", message: `creates a ${c.className}${c.name ? ` named "${c.name}"` : ""} on the client — remotes must be created server-side (or pre-placed) for both sides to agree on the instance` });
      }
    }
  }
  for (const s of scripts) {
    for (const c of s.creates || []) {
      if (c.name && allNames.has(c.name)) {
        warnings.push({ level: "warn", path: s.path, evidence: "static", confidence: "static-literal", message: `creates ${c.className} "${c.name}" in code, but an instance with that name already exists (${allNames.get(c.name).join(", ")}) — runtime duplicate` });
      }
    }
  }
  for (const [name, list] of createdByName) {
    const distinctScripts = [...new Set(list.map((x) => x.script))];
    if (distinctScripts.length > 1) {
      warnings.push({ level: "warn", path: distinctScripts[0], evidence: "static", confidence: "static-literal", message: `${distinctScripts.length} scripts create an instance named "${name}" in code (${distinctScripts.join(", ")}) — likely conflicting implementations; keep one owner` });
    }
  }

  // Missing references: literal lookups/paths that resolve nowhere.
  // E-01: createdNames is loop-invariant — hoisted out of the per-script
  // loop (was a full flatMap over all scripts per script: O(n^2)).
  const createdNames = new Set(scripts.flatMap((x) => (x.creates || []).map((c) => c.name).filter(Boolean)));
  for (const s of scripts) {
    for (const req of s.requires) {
      if (req.kind !== "dynamic" && req.kind !== "asset-id-or-string" && !req.resolved) {
        warnings.push({ level: "warn", path: s.path, evidence: "static", confidence: "static-literal", message: `require(${req.expr}) does not resolve to an instance in this file` });
      }
    }
    const missingLookups = [...new Set(s.remotesUsed.filter((n) => !allNames.has(n)))];
    for (const n of missingLookups) {
      const suffix = createdNames.has(n) ? " (a script creates it in code at runtime, so it may exist live)" : "";
      warnings.push({ level: "warn", path: s.path, evidence: "static", confidence: "static-literal", message: `looks up "${n}" (WaitForChild/FindFirstChild) but no instance with that name exists in this file${suffix}` });
    }
    for (const ref of s.instanceRefs) {
      if (!ref.resolved && !MEMBER_SEGMENTS.has(ref.expr.split(".").pop())) {
        warnings.push({ level: "warn", path: s.path, evidence: "static", confidence: "static-literal", message: `instance reference ${ref.expr} does not resolve in this file` });
      }
    }
    if (s.createsRemote.length) {
      warnings.push({ level: "info", path: s.path, evidence: "static", confidence: "static-literal", message: `creates ${[...new Set(s.createsRemote)].join(", ")} in code — give them stable names/parents so clients and servers agree on the path` });
    }
  }

  const systems = identifySystems({ scripts, remotes, ui, relationships });

  return {
    format: model.format,
    sourceLabel,
    evidenceNote: "All relationships are STATIC (literal code/file analysis) unless marked runtime-confirmed via a Studio overlay.",
    counts: { instances, scripts: scripts.length, remotes: remotes.length, systems: systems.length, relationships: relationships.length, byClass },
    roots: roots.map((r) => ({ name: r.name || r.className, className: r.className })),
    scripts,
    remotes,
    uiRoots: ui.map((u) => u.path),
    ui,
    relationships,
    systems,
    warnings,
  };
}

// Heuristic game-system identification: union-find over scripts/remotes/UI
// joined by (a) static relationships and (b) shared significant name
// tokens. Always labelled heuristic — the AI should treat a system as
// "likely related, verify by reading", never as proven architecture.
export function identifySystems({ scripts, remotes, ui, relationships }) {
  const nodes = new Map(); // path -> {kind, tokens:Set}
  const addNode = (path, kind, nameText) => {
    if (nodes.has(path)) return;
    // Tokens from the service/root segment ("ReplicatedStorage.…") describe
    // WHERE a node lives, not which game system it belongs to — exclude them.
    const rest = path.split(".").slice(1).join(".");
    nodes.set(path, { path, kind, tokens: new Set(nameTokens(rest).concat(nameTokens(nameText))) });
  };
  for (const s of scripts) addNode(s.path, "script", s.name);
  for (const r of remotes) addNode(r.path, "remote", r.name);
  for (const u of ui) addNode(u.path, "ui", u.name);

  const parent = new Map([...nodes.keys()].map((k) => [k, k]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    if (nodes.has(a) && nodes.has(b) && find(a) !== find(b)) parent.set(find(a), find(b));
  };
  for (const rel of relationships) {
    if (rel.to) union(rel.from, rel.to);
  }
  // Shared-token union: nodes whose names share a significant token.
  const byToken = new Map();
  for (const [p, n] of nodes) {
    for (const t of n.tokens) {
      if (!byToken.has(t)) byToken.set(t, []);
      byToken.get(t).push(p);
    }
  }
  const maxDf = Math.max(2, Math.floor(nodes.size * 0.4));
  for (const [token, members] of byToken) {
    if (members.length < 2 || members.length > maxDf) continue; // ubiquitous tokens aren't systems
    for (let i = 1; i < members.length; i++) union(members[0], members[i]);
  }

  const groups = new Map();
  for (const p of nodes.keys()) {
    const root = find(p);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p);
  }

  const scriptByPath = new Map(scripts.map((s) => [s.path, s]));
  const systems = [];
  for (const members of groups.values()) {
    const gScripts = members.filter((p) => nodes.get(p).kind === "script");
    const gRemotes = members.filter((p) => nodes.get(p).kind === "remote");
    const gUi = members.filter((p) => nodes.get(p).kind === "ui");
    const qualifies = gScripts.length >= 1 && (gRemotes.length + gUi.length + gScripts.length >= 3);
    if (!qualifies) continue;
    // Dominant token = the token shared by the most members.
    const counts = new Map();
    for (const p of members) for (const t of nodes.get(p).tokens) counts.set(t, (counts.get(t) || 0) + 1);
    const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "unnamed";
    const services = new Set();
    const stores = new Set();
    for (const p of gScripts) {
      for (const sv of scriptByPath.get(p)?.servicesUsed || []) services.add(sv);
      for (const ds of scriptByPath.get(p)?.dataStores || []) stores.add(ds);
    }
    systems.push({
      name: dominant,
      scripts: gScripts,
      remotes: gRemotes,
      uiRoots: gUi,
      servicesUsed: [...services].sort(),
      dataStores: [...stores].sort(),
      identification: "heuristic: shared name tokens + static relationships (verify by reading the members)",
    });
  }
  systems.sort((a, b) => (a.name < b.name ? -1 : 1));
  return systems;
}

export function renderIndexText(index, { scriptLimit = 80 } = {}) {
  const lines = [];
  const c = index.counts;
  lines.push(`Place index${index.sourceLabel ? ` — ${index.sourceLabel}` : ""} (${index.format})`);
  lines.push(`  instances: ${c.instances} · scripts: ${c.scripts} · remotes/bindables: ${c.remotes} · systems: ${c.systems ?? 0} · relationships: ${c.relationships ?? 0} (static)`);
  const top = Object.entries(c.byClass).sort((x, y) => y[1] - x[1]).slice(0, 12);
  if (top.length) lines.push(`  classes: ${top.map(([k, v]) => `${k}×${v}`).join(", ")}`);
  lines.push(`  roots: ${index.roots.map((r) => r.name).join(", ")}`);

  if (index.systems && index.systems.length) {
    lines.push("", "Systems (heuristic grouping — verify by reading members):");
    for (const sys of index.systems) {
      lines.push(`  ${sys.name}: ${sys.scripts.length} script(s), ${sys.remotes.length} remote(s), ${sys.uiRoots.length} UI root(s)${sys.dataStores.length ? ` · DataStore(${sys.dataStores.join(", ")})` : ""}${sys.servicesUsed.length ? ` · services: ${sys.servicesUsed.join(", ")}` : ""}`);
      for (const p of sys.scripts) lines.push(`      script ${p}`);
      for (const p of sys.remotes) lines.push(`      remote ${p}`);
      for (const p of sys.uiRoots) lines.push(`      ui ${p}`);
    }
  }

  if (index.scripts.length) {
    lines.push("", `Scripts (${index.scripts.length}${index.scripts.length > scriptLimit ? `, first ${scriptLimit} shown` : ""}):`);
    for (const s of index.scripts.slice(0, scriptLimit)) {
      const flags = [
        s.disabled ? "disabled" : null,
        s.executionContext ? `${s.executionContext}` : null,
        s.requires.length ? `${s.requires.length} require(s)` : null,
        s.remoteOps && s.remoteOps.length ? `${s.remoteOps.length} remote op(s)` : null,
        s.dataStores.length ? `DataStore(${s.dataStores.join(",")})` : null,
        s.connects ? `${s.connects} Connect(s)` : null,
      ].filter(Boolean).join(" · ");
      lines.push(`  ${s.path} [${s.className}] ${s.lines} lines #${s.hash}${flags ? ` — ${flags}` : ""}`);
      for (const r of s.requires) {
        lines.push(`      require ${r.expr} → ${r.resolved || "(unresolved)"}`);
      }
      for (const op of s.remoteOps || []) {
        lines.push(`      remote ${op.method || op.op} → "${op.name}" (${op.evidence || "static"}${op.confidence ? `, ${op.confidence}` : ""})`);
      }
    }
  }
  if (index.remotes.length) {
    lines.push("", "Remotes & bindables:");
    for (const r of index.remotes) {
      const flow = [
        r.clientFires.length ? `client fires: ${r.clientFires.join(", ")}` : null,
        r.serverHandlers.length ? `server handles: ${r.serverHandlers.map((h) => `${h.signal} in ${h.script}`).join("; ")}` : null,
        r.serverFires.length ? `server fires: ${r.serverFires.join(", ")}` : null,
        r.clientHandlers.length ? `client handles: ${r.clientHandlers.map((h) => `${h.signal} in ${h.script}`).join("; ")}` : null,
        r.invokesToServer.length ? `invoke→server: ${r.invokesToServer.join(", ")}` : null,
        r.invokesToClient.length ? `invoke→client: ${r.invokesToClient.join(", ")}` : null,
        r.bindableFires.length ? `bindable fires: ${r.bindableFires.join(", ")}` : null,
        r.bindableListens.length ? `bindable listens: ${r.bindableListens.map((h) => h.script).join(", ")}` : null,
      ].filter(Boolean).join(" · ");
      lines.push(`  ${r.path} [${r.className}]${r.createdInCode ? " (also created in code)" : ""}${flow ? `\n      ${flow}` : ""}`);
    }
  }
  if (index.ui && index.ui.length) {
    lines.push("", "UI:");
    for (const u of index.ui) {
      lines.push(`  ${u.path} [${u.className}]${u.evidence === "runtime-confirmed" ? " (runtime-confirmed)" : ""} — ${u.descendantCount} descendants, ${u.buttons.length} button(s), ${u.labels.length} label(s)${u.scriptsInside.length ? `, scripts: ${u.scriptsInside.join(", ")}` : ""}`);
    }
  } else if (index.uiRoots && index.uiRoots.length) {
    lines.push("", `UI roots: ${index.uiRoots.join(", ")}`);
    const liveUi = (index.ui || []).filter((u) => u.evidence === "runtime-confirmed");
    if (liveUi.length) lines.push(`  runtime-confirmed (live Studio overlay): ${liveUi.map((u) => u.path).join(", ")}`);
  }
  if (index.warnings.length) {
    lines.push("", `Warnings (${index.warnings.length}):`);
    for (const w of index.warnings.slice(0, 30)) lines.push(`  [${w.level}] ${w.path}: ${w.message}`);
    if (index.warnings.length > 30) lines.push(`  …and ${index.warnings.length - 30} more`);
  }
  if (index.evidenceNote) lines.push("", `Evidence: ${index.evidenceNote}`);
  return lines.join("\n");
}

// ------------------------------------------------------------ context query ---

// Rank the parts of a game relevant to a natural-language query and return
// each top script's dependency closure (requires, requirers, same-remote
// peers) so the agent reads the RIGHT files first and edits consistently.
export function queryContext(model, index, query, { limit = 12 } = {}) {
  const words = [...new Set(String(query || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3))];
  const sources = new Map();
  walkAll(model.roots, (n, p) => {
    if (isScript(n)) sources.set(p, scriptSource(n).toLowerCase());
  });
  const scored = new Map(); // key path -> {kind,path,score,reasons:Set}
  const bump = (kind, path, pts, reason) => {
    const key = `${kind}\0${path}`;
    if (!scored.has(key)) scored.set(key, { kind, path, score: 0, reasons: new Set() });
    const e = scored.get(key);
    e.score += pts;
    e.reasons.add(reason);
  };
  const tokenHit = (text, w) => nameTokens(text).includes(w) || text.toLowerCase().includes(w);

  for (const s of index.scripts) {
    for (const w of words) {
      if (s.path.toLowerCase().split(".").some((seg) => nameTokens(seg).includes(w))) bump("script", s.path, 25, `name matches "${w}"`);
      else if (tokenHit(s.path, w)) bump("script", s.path, 10, `path contains "${w}"`);
      const src = sources.get(s.path) || "";
      if (new RegExp(`\\b${w}\\b`).test(src)) bump("script", s.path, 4, `source mentions "${w}"`);
      for (const r of s.remotes || []) void r;
      for (const op of s.remoteOps || []) if (op.name.toLowerCase().includes(w)) bump("script", s.path, 8, `uses remote "${op.name}"`);
      for (const req of s.requires) if (req.resolved && nameTokens(req.resolved).includes(w)) bump("script", s.path, 10, `requires ${req.resolved}`);
    }
  }
  for (const r of index.remotes) {
    for (const w of words) {
      if (nameTokens(r.path).includes(w)) bump("remote", r.path, 30, `name matches "${w}"`);
    }
  }
  for (const u of index.ui || []) {
    for (const w of words) {
      if (nameTokens(u.path).includes(w)) bump("ui", u.path, 20, `name matches "${w}"`);
    }
  }
  for (const sys of index.systems || []) {
    if (words.includes(sys.name)) {
      for (const p of sys.scripts) bump("script", p, 12, `member of system "${sys.name}"`);
      for (const p of sys.remotes) bump("remote", p, 12, `member of system "${sys.name}"`);
      for (const p of sys.uiRoots) bump("ui", p, 12, `member of system "${sys.name}"`);
    }
  }

  const results = [...scored.values()]
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({ ...e, reasons: [...e.reasons] }));

  // Dependency closure for the top scripts.
  const byPath = new Map(index.scripts.map((s) => [s.path, s]));
  for (const r of results) {
    if (r.kind !== "script") continue;
    const s = byPath.get(r.path);
    if (!s) continue;
    const requiredBy = index.scripts.filter((x) => (x.requires || []).some((q) => q.resolved === s.path)).map((x) => x.path);
    const myRemoteNames = new Set((s.remoteOps || []).map((o) => o.name));
    const peers = index.scripts
      .filter((x) => x.path !== s.path && (x.remoteOps || []).some((o) => myRemoteNames.has(o.name)))
      .map((x) => x.path);
    r.context = {
      executionContext: s.executionContext,
      requires: (s.requires || []).map((q) => ({ expr: q.expr, resolved: q.resolved })),
      requiredBy,
      remoteNames: [...myRemoteNames],
      sameRemoteScripts: peers,
      parentPath: s.parentPath,
      servicesUsed: s.servicesUsed || [],
      dataStores: s.dataStores || [],
    };
  }

  return {
    query,
    words,
    results,
    suggestedReads: results.filter((r) => r.kind === "script").slice(0, 5).map((r) => r.path),
    evidenceNote: "Ranking is static (names + literal source mentions). Read suggestedReads before editing; dynamic references may be missed.",
  };
}

export function renderContextText(ctx) {
  const lines = [`Context for "${ctx.query}" (words: ${ctx.words.join(", ") || "(none)"}):`];
  if (!ctx.results.length) lines.push("  (no matches — try broader terms from place_inspect systems/scripts)");
  for (const r of ctx.results) {
    lines.push(`  [${r.score}] ${r.kind} ${r.path} — ${r.reasons.join("; ")}`);
    if (r.context) {
      const c = r.context;
      if (c.requires.length) lines.push(`      requires: ${c.requires.map((q) => q.resolved || `?${q.expr}`).join(", ")}`);
      if (c.requiredBy.length) lines.push(`      required by: ${c.requiredBy.join(", ")}`);
      if (c.remoteNames.length) lines.push(`      remotes: ${c.remoteNames.join(", ")}${c.sameRemoteScripts.length ? ` · peers: ${c.sameRemoteScripts.join(", ")}` : ""}`);
      if (c.servicesUsed.length) lines.push(`      services: ${c.servicesUsed.join(", ")}`);
      if (c.dataStores.length) lines.push(`      DataStores: ${c.dataStores.join(", ")}`);
    }
  }
  if (ctx.suggestedReads.length) lines.push(`\nSuggested first reads: ${ctx.suggestedReads.join(", ")}`);
  lines.push(`\n${ctx.evidenceNote}`);
  return lines.join("\n");
}

// Merge live Studio GUI observations (from forge_gui) into a file index.
// Matched UI entries become runtime-confirmed; live-only GUIs are appended
// as runtime-confirmed with their observed structure. Static facts about
// scripts/remotes are never upgraded by this merge.
export function mergeRuntimeEvidence(index, observations = {}) {
  const liveGui = Array.isArray(observations.guiRoots) ? observations.guiRoots : [];
  const byPath = new Map((index.ui || []).map((u) => [u.path, u]));
  let matched = 0;
  let added = 0;
  for (const g of liveGui) {
    const existing = byPath.get(g.path);
    if (existing) {
      existing.evidence = "runtime-confirmed";
      if (Array.isArray(g.buttons) && g.buttons.length) existing.buttons = g.buttons;
      if (Array.isArray(g.labels) && g.labels.length) existing.labels = g.labels;
      if (typeof g.descendantCount === "number") existing.descendantCount = g.descendantCount;
      matched++;
    } else {
      index.ui = index.ui || [];
      index.ui.push({
        path: g.path, className: g.className || "ScreenGui", name: g.name || "",
        buttons: g.buttons || [], labels: g.labels || [], scriptsInside: [],
        descendantCount: g.descendantCount || 0, evidence: "runtime-confirmed",
      });
      added++;
    }
  }
  if (!index.uiRoots) index.uiRoots = [];
  index.uiRoots = [...new Set([...(index.uiRoots || []), ...(index.ui || []).map((u) => u.path)])];
  return { matched, added, liveGuiRoots: liveGui.length };
}

// Compare two indexes (e.g. before/after an AI edit session).
export function diffIndexes(a, b) {
  const byPath = (idx) => new Map(idx.scripts.map((s) => [s.path, s]));
  const A = byPath(a);
  const B = byPath(b);
  const addedScripts = [...B.keys()].filter((p) => !A.has(p));
  const removedScripts = [...A.keys()].filter((p) => !B.has(p));
  const changedScripts = [...B.keys()].filter((p) => A.has(p) && A.get(p).hash !== B.get(p).hash);
  return {
    instancesBefore: a.counts.instances,
    instancesAfter: b.counts.instances,
    addedScripts,
    removedScripts,
    changedScripts,
    remotesBefore: a.counts.remotes,
    remotesAfter: b.counts.remotes,
    warningsBefore: a.warnings.length,
    warningsAfter: b.warnings.length,
  };
}

export function renderDiffText(d) {
  const lines = [
    `instances: ${d.instancesBefore} → ${d.instancesAfter} · remotes: ${d.remotesBefore} → ${d.remotesAfter} · warnings: ${d.warningsBefore} → ${d.warningsAfter}`,
  ];
  for (const p of d.addedScripts) lines.push(`  + script ${p}`);
  for (const p of d.removedScripts) lines.push(`  − script ${p}`);
  for (const p of d.changedScripts) lines.push(`  ~ script ${p} changed`);
  if (!d.addedScripts.length && !d.removedScripts.length && !d.changedScripts.length) lines.push("  (no script changes)");
  return lines.join("\n");
}
