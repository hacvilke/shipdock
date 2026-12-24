// Advanced project intelligence (Phase 3, Milestone E): function-level
// dependency graph, remote flow mapping, GUI↔script linkage, dead-code
// candidates, and impact analysis — every finding carrying evidence
// (script, line, snippet) and a confidence, on top of the Milestone-1/2
// static index (cli/src/place/index.js: requires/remotes/UI facts).
//
// Evidence rules (same discipline everywhere else in ShipDock):
//   • Everything here is STATIC (lexical analysis of literal source text).
//     Nothing is runtime-confirmed — this module never upgrades evidence.
//   • Confidence: high = literal, uniquely resolved; medium = resolved via
//     a tracked variable/indirection; low = name-based heuristic. Impact
//     propagates the WEAKEST link along a path.
//   • The scanner is lexical, not a parser: masked comments/strings never
//     produce phantom calls, but exotic shapes (multi-assign requires,
//     string-built names, _G dispatch) degrade to lower confidence or are
//     reported as caveats — never silently treated as proof.
import { buildPlaceIndex, queryContext, resolveRequire } from "./place/index.js";
import { walkAll, walk, findByPath, buildPathMap, scriptSource, isScript, propValue } from "./place/model.js";

export const CONF_RANK = { low: 1, medium: 2, high: 3 };
const rankName = ["", "low", "medium", "high"];
const minConf = (a, b) => rankName[Math.min(CONF_RANK[a] || 3, CONF_RANK[b] || 3)];

const KEYWORDS = new Set([
  "if", "then", "else", "elseif", "end", "do", "while", "for", "in", "repeat", "until",
  "function", "local", "return", "break", "continue", "and", "or", "not", "nil", "true", "false",
]);
const PLAIN_BUILTINS = new Set([
  "print", "warn", "error", "assert", "pcall", "xpcall", "select", "next", "pairs", "ipairs",
  "tostring", "tonumber", "type", "typeof", "setmetatable", "getmetatable", "rawget", "rawset",
  "rawequal", "rawlen", "unpack", "tick", "time", "wait", "spawn", "delay", "gcinfo",
]);
const DOTTED_BUILTIN_HEADS = new Set(["math", "string", "table", "task", "coroutine", "os", "debug", "utf8", "bit32", "buffer", "vector", "Instance"]);
const FIRE_METHODS = { FireServer: "fire-to-server", InvokeServer: "invoke-to-server", FireClient: "fire-to-client", InvokeClient: "invoke-to-client", FireAllClients: "fire-to-client", Fire: "fire-bindable", Invoke: "invoke-bindable" };
const SIGNAL_SIDE = { OnServerEvent: "server", OnServerInvoke: "server", OnClientEvent: "client", OnClientInvoke: "client", Event: "bindable" };

// ------------------------------------------------------------- masking ----

// Blank comments and string contents (same length, newlines preserved) so
// lexical scans never see phantom code inside comments/strings. Backtick
// interpolation { ... } stays visible as code.
export function maskLuau(src) {
  const out = String(src).split("");
  const blank = (i) => { if (out[i] !== "\n") out[i] = " "; };
  const n = src.length;
  let state = "code"; // code | lineComment | long | shortStr | backtick
  let level = 0;
  let quote = "";
  const longClose = () => "]" + "=".repeat(level) + "]";
  const interp = []; // brace depths of open backtick interpolations
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (state === "code") {
      if (c === "-" && src[i + 1] === "-") {
        const m = src.slice(i).match(/^--\[(=*)\[/);
        if (m) {
          level = m[1].length;
          state = "long";
          const head = 2 + level + 1;
          for (let k = i; k < i + head; k++) blank(k);
          i += head;
          continue;
        }
        state = "lineComment";
        blank(i); blank(i + 1); i += 2;
        continue;
      }
      if (c === '"' || c === "'") { state = "shortStr"; quote = c; blank(i); i++; continue; }
      if (c === "`") { state = "backtick"; blank(i); i++; continue; }
      if (c === "[") {
        const m = src.slice(i).match(/^\[(=*)\[/);
        if (m) {
          level = m[1].length;
          state = "long";
          const head = 2 + level;
          for (let k = i; k < i + head; k++) blank(k);
          i += head;
          continue;
        }
      }
      if (interp.length) {
        if (c === "{") { interp[interp.length - 1]++; blank(i); i++; continue; }
        if (c === "}") {
          if (interp[interp.length - 1] === 0) { interp.pop(); state = "backtick"; blank(i); i++; continue; }
          interp[interp.length - 1]--; blank(i); i++; continue;
        }
      }
      i++; continue;
    }
    if (state === "lineComment") {
      if (c === "\n") { state = "code"; continue; }
      blank(i); i++; continue;
    }
    if (state === "long") {
      const close = longClose();
      if (src.startsWith(close, i)) {
        for (let k = i; k < i + close.length; k++) blank(k);
        i += close.length;
        state = "code";
        continue;
      }
      blank(i); i++; continue;
    }
    if (state === "shortStr") {
      if (c === "\\") { blank(i); if (i + 1 < n) blank(i + 1); i += 2; continue; }
      if (c === quote) { blank(i); i++; state = "code"; continue; }
      if (c === "\n") { state = "code"; continue; } // unterminated — resync
      blank(i); i++; continue;
    }
    if (state === "backtick") {
      if (c === "\\") { blank(i); if (i + 1 < n) blank(i + 1); i += 2; continue; }
      if (c === "`") { blank(i); i++; state = "code"; continue; }
      if (c === "{") { interp.push(0); blank(i); i++; state = "code"; continue; }
      blank(i); i++; continue;
    }
  }
  return out.join("");
}

function lineIndexOf(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1; // 1-based
  };
}

// ------------------------------------------------------------- scanning ---

// Function-block spans via keyword stack (strings/comments already masked).
function functionSpans(clean) {
  const spans = [];
  const stack = [];
  let expectDo = false;
  for (const m of clean.matchAll(/[A-Za-z_]\w*/g)) {
    const w = m[0];
    if (w === "function") stack.push({ type: "function", start: m.index });
    else if (w === "if") stack.push({ type: "if", start: m.index });
    else if (w === "for" || w === "while") { stack.push({ type: w, start: m.index }); expectDo = true; }
    else if (w === "repeat") stack.push({ type: "repeat", start: m.index });
    else if (w === "do") { if (expectDo) expectDo = false; else stack.push({ type: "do", start: m.index }); }
    else if (w === "end") {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].type !== "repeat") {
          const [blk] = stack.splice(k, 1);
          if (blk.type === "function") spans.push({ start: blk.start, end: m.index + m[0].length });
          break;
        }
      }
    } else if (w === "until") {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].type === "repeat") { stack.splice(k, 1); break; }
      }
    }
  }
  for (const blk of stack) {
    if (blk.type === "function") spans.push({ start: blk.start, end: clean.length });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  return spans;
}

const enclosingSpan = (spans, offset) => {
  let best = null;
  for (const sp of spans) {
    if (offset >= sp.start && offset < sp.end) {
      if (!best || sp.end - sp.start < best.end - best.start) best = sp;
    }
  }
  return best;
};

// Lexical scan of one script's source. Returns defs (with spans), call
// sites (with enclosing function), require bindings, literal child
// lookups, and remote ops — all with 1-based line numbers.
export function scanScriptFacts(src) {
  const clean = maskLuau(src);
  const lineOf = lineIndexOf(src);
  const lines = src.split("\n");
  const snippetAt = (offset) => (lines[lineOf(offset) - 1] || "").trim().slice(0, 140);
  const spans = functionSpans(clean);

  const defs = [];
  const defSpans = [];
  const addDef = (name, kind, kwOffset, matchStart, matchEnd) => {
    defSpans.push([matchStart, matchEnd]);
    defs.push({ name, kind, line: lineOf(kwOffset), kwOffset, span: null, idName: name });
  };
  for (const m of clean.matchAll(/\blocal\s+function\s+([A-Za-z_]\w*)\s*\(/g)) {
    addDef(m[1], "local", m.index + m[0].indexOf("function"), m.index, m.index + m[0].length);
  }
  for (const m of clean.matchAll(/\bfunction\s+([A-Za-z_][\w.]*(?:[:.][A-Za-z_]\w*)*)\s*\(/g)) {
    if (/\blocal\s*$/.test(clean.slice(0, m.index))) continue; // already recorded as a local def
    const name = m[1];
    const kind = name.includes(":") ? "method" : name.includes(".") ? "table" : "global";
    addDef(name, kind, m.index, m.index, m.index + m[0].length);
  }
  for (const m of clean.matchAll(/(?<![\w.])([A-Za-z_][\w.]*)\s*=\s*function\s*\(/g)) {
    const name = m[1];
    addDef(name, name.includes(".") ? "table" : "assigned", m.index + m[0].indexOf("function"), m.index, m.index + m[0].length);
  }
  // Bind defs to spans; leftover function spans are anonymous functions.
  const spanByStart = new Map(spans.map((s) => [s.start, s]));
  for (const d of defs) {
    const sp = spanByStart.get(d.kwOffset);
    d.span = sp ? [sp.start, sp.end] : [d.kwOffset, clean.length];
    delete d.kwOffset;
  }
  const boundStarts = new Set(defs.map((d) => d.span[0]));
  for (const sp of spans) {
    if (!boundStarts.has(sp.start)) {
      defs.push({ name: "<anonymous>", kind: "anonymous", line: lineOf(sp.start), span: [sp.start, sp.end], idName: `<anonymous:${lineOf(sp.start)}>` });
    }
  }
  defs.sort((a, b) => a.span[0] - b.span[0]);
  const inDefMatch = (o) => defSpans.some(([a, b]) => o >= a && o < b);
  // Exact-span lookup map (first def wins, matching the previous .find).
  const defBySpan = new Map();
  for (const d of defs) {
    const k = `${d.span[0]}:${d.span[1]}`;
    if (!defBySpan.has(k)) defBySpan.set(k, d);
  }
  const enclosingName = (offset) => {
    const sp = enclosingSpan(spans, offset);
    if (!sp) return "<top-level>";
    const d = defBySpan.get(`${sp.start}:${sp.end}`);
    return d ? d.idName : "<anonymous>";
  };

  // Call sites.
  const calls = [];
  const pushCall = (m, style, extra) => {
    if (inDefMatch(m.index)) return;
    calls.push({ ...extra, style, line: lineOf(m.index), offset: m.index, enclosing: enclosingName(m.index), text: m[0].trim() });
  };
  for (const m of clean.matchAll(/\b([A-Za-z_][\w.]*):([A-Za-z_]\w*)\s*\(/g)) {
    pushCall(m, "colon", { head: m[1].split(".")[0], chain: m[1], method: m[2] });
  }
  for (const m of clean.matchAll(/\b([A-Za-z_][\w.]*)\.([A-Za-z_]\w*)\s*\(/g)) {
    if (clean[m.index + m[0].length - 1] !== "(") continue;
    // Dotted regex also matches the tail of a colon call's chain — the
    // colon pass already claimed those offsets; dedup by offset below.
    pushCall(m, "dotted", { head: m[1], chain: m[1], method: m[2] });
  }
  const colonOffsets = new Set(calls.filter((c) => c.style === "colon").map((c) => c.offset));
  for (const m of clean.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const name = m[1];
    if (KEYWORDS.has(name)) continue;
    if (inDefMatch(m.index)) continue;
    const before = clean.slice(0, m.index).trimEnd();
    if (before.endsWith(".") || before.endsWith(":")) continue; // dotted/colon tail
    if (/\bfunction\s*$/.test(before)) continue;
    if (colonOffsets.has(m.index)) continue;
    calls.push({ head: name, chain: name, method: null, style: "plain", line: lineOf(m.index), offset: m.index, enclosing: enclosingName(m.index), text: m[0].trim() });
  }
  // Drop dotted matches that are actually colon-call chains (same method '(').
  const colonKeys = new Set(calls.filter((c) => c.style === "colon").map((c) => `${c.offset}:${c.method}`));
  const finalCalls = calls.filter((c) => c.style !== "dotted" || !colonKeys.has(`${c.offset}:${c.method}`));
  finalCalls.sort((a, b) => a.offset - b.offset);

  // require bindings: NAME = require(EXPR) — expr read back from src.
  const requireVars = [];
  const matchParen = (openIdx) => {
    let depth = 0;
    for (let i = openIdx; i < clean.length; i++) {
      if (clean[i] === "(") depth++;
      else if (clean[i] === ")") { depth--; if (depth === 0) return i; }
    }
    return -1;
  };
  for (const m of clean.matchAll(/\b(?:local\s+)?([A-Za-z_]\w*)\s*=\s*require\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(open);
    if (close < 0) continue;
    requireVars.push({ varName: m[1], expr: src.slice(open + 1, close).trim(), line: lineOf(m.index), offset: m.index });
  }
  // All require() calls (for dynamic-require accounting).
  const requireCalls = [];
  for (const m of clean.matchAll(/\brequire\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(open);
    requireCalls.push({ expr: close >= 0 ? src.slice(open + 1, close).trim() : "", line: lineOf(m.index) });
  }

  // Variable -> literal lookup name (local X = ...:WaitForChild("Name")).
  const varLookups = new Map();
  for (const m of src.matchAll(/\blocal\s+(?:\w+\s*,\s*)*(\w+)\s*=\s*([^\n;]+)/g)) {
    const lk = m[2].match(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)/);
    if (lk) varLookups.set(m[1], lk[1]);
  }

  // Literal child lookups with attribution (literals live in src; offsets
  // are identical in clean).
  const lookups = [];
  for (const m of src.matchAll(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)/g)) {
    lookups.push({ name: m[1], line: lineOf(m.index), offset: m.index, enclosing: enclosingName(m.index) });
  }

  // Remote ops from call sites + signal connects/assigns.
  const resolveReceiver = (head, chain) => {
    if (varLookups.has(head)) return { name: varLookups.get(head), confidence: "high", via: `variable:${head}` };
    const segs = chain.split(".");
    if (segs.length > 1) return { name: segs[segs.length - 1], confidence: "medium", via: "dotted-chain" };
    return { name: head, confidence: "low", via: "bare-variable" };
  };
  const remoteOps = [];
  for (const call of finalCalls) {
    if (call.method && FIRE_METHODS[call.method] && call.style !== "plain") {
      const r = resolveReceiver(call.head, call.chain);
      remoteOps.push({ ...r, op: FIRE_METHODS[call.method], method: call.method, line: call.line, enclosing: call.enclosing, snippet: snippetAt(call.offset) });
    }
  }
  // Literal chains: X:WaitForChild("Name"):InvokeServer( / .OnClientEvent:Connect(
  // (literals live in src; offsets align with clean for attribution).
  for (const m of src.matchAll(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)\s*:\s*(FireServer|FireClient|FireAllClients|InvokeServer|InvokeClient|Fire|Invoke)\s*\(/g)) {
    remoteOps.push({ name: m[1], op: FIRE_METHODS[m[2]], method: m[2], via: "literal-chain", confidence: "high", line: lineOf(m.index), enclosing: enclosingName(m.index), snippet: snippetAt(m.index) });
  }
  for (const m of src.matchAll(/(?:WaitForChild|FindFirstChild)\(\s*["']([^"']+)["']\s*\)\s*\.(On\w+)\s*[:.]\s*Connect\s*\(/g)) {
    if (!SIGNAL_SIDE[m[2]]) continue;
    remoteOps.push({ name: m[1], op: `listen-${SIGNAL_SIDE[m[2]]}`, method: m[2], signal: m[2], via: "literal-chain", confidence: "high", line: lineOf(m.index), enclosing: enclosingName(m.index), snippet: snippetAt(m.index) });
  }
  for (const m of src.matchAll(/\b(\w+)\.(On\w+)\s*[:.]\s*Connect\s*\(/g)) {
    if (!SIGNAL_SIDE[m[2]]) continue;
    const r = resolveReceiver(m[1], m[1]);
    remoteOps.push({ ...r, op: `listen-${SIGNAL_SIDE[m[2]]}`, method: m[2], signal: m[2], line: lineOf(m.index), enclosing: enclosingName(m.index), snippet: snippetAt(m.index) });
  }
  for (const m of clean.matchAll(/\b(\w+)\.(On\w+)\s*=\s*function/g)) {
    if (!SIGNAL_SIDE[m[2]]) continue;
    const r = resolveReceiver(m[1], m[1]);
    remoteOps.push({ ...r, op: `listen-${SIGNAL_SIDE[m[2]]}`, method: m[2], signal: m[2], line: lineOf(m.index), enclosing: enclosingName(m.index), snippet: snippetAt(m.index) });
  }

  // Word-occurrence counts in clean code (for dead-local detection).
  const wordCounts = new Map();
  for (const m of clean.matchAll(/[A-Za-z_]\w*/g)) wordCounts.set(m[0], (wordCounts.get(m[0]) || 0) + 1);

  return { defs, calls: finalCalls, requireVars, requireCalls, varLookups, lookups, remoteOps, wordCounts, clean };
}

function lastSegment(name) {
  const parts = name.split(/[.:]/).filter(Boolean);
  return parts[parts.length - 1] || name;
}

// Mirror of the index's service-var base logic for require resolution.
function serviceVarBases(src) {
  const bases = new Map();
  for (const m of src.matchAll(/\blocal\s+(?:\w+\s*,\s*)*(\w+)\s*=\s*([^\n;]+)/g)) {
    const rhs = m[2].trim();
    const svc = rhs.match(/^game[:.]GetService\(\s*["']([\w]+)["']\s*\)((?:\.[\w]+)*)/);
    const dotted = rhs.match(/^game\.([\w.]+)/);
    if (svc) bases.set(m[1], [svc[1], ...segmentNames(svc[2] || "")]);
    else if (dotted) bases.set(m[1], dotted[1].split("."));
  }
  return bases;
}
function segmentNames(s) {
  return (s.match(/[\w]+/g) || []).filter((x) => x !== "GetService");
}

function resolveRequireVar(rv, selfPath, roots, src, indexScript, pathMap = null) {
  let resolved = resolveRequire(rv.expr, selfPath, roots, pathMap);
  if (!resolved) {
    const vm = rv.expr.match(/^(\w+)((?:\.[\w]+)+)$/);
    if (vm) {
      const bases = serviceVarBases(src);
      if (bases.has(vm[1])) {
        const parts = [...bases.get(vm[1]), ...segmentNames(vm[2])];
        if (pathMap ? pathMap.has(parts.join(".")) : findByPath(roots, parts.join("."))) resolved = parts.join(".");
      }
    }
  }
  if (!resolved && indexScript) {
    const hit = (indexScript.requires || []).find((q) => q.expr === rv.expr && q.resolved);
    if (hit) resolved = hit.resolved;
  }
  return resolved;
}

// --------------------------------------------------------------- graph ----

const fnId = (scriptPath, def) => `${scriptPath}#${def.idName}`;

export function buildIntelGraph(model, { sourceLabel = "" } = {}) {
  const roots = model.roots;
  const pathMap = buildPathMap(roots); // E-01: shared O(1) existence lookups
  const index = buildPlaceIndex(model, { sourceLabel });
  const indexByPath = new Map(index.scripts.map((s) => [s.path, s]));
  const remoteByName = new Map();
  for (const r of index.remotes) {
    if (!remoteByName.has(r.name)) remoteByName.set(r.name, []);
    remoteByName.get(r.name).push(r);
  }

  const scripts = new Map(); // path -> intel record
  walkAll(roots, (node, p) => {
    if (!isScript(node)) return;
    const src = scriptSource(node);
    const scan = scanScriptFacts(src);
    const idx = indexByPath.get(p);
    const requireVars = scan.requireVars.map((rv) => ({
      ...rv,
      resolved: resolveRequireVar(rv, p, roots, src, idx, pathMap),
    }));
    const requireVarMap = new Map(requireVars.filter((r) => r.varName).map((r) => [r.varName, r]));
    scripts.set(p, {
      path: p, className: node.className, name: node.name,
      executionContext: idx?.executionContext || "?",
      source: src, scan, requireVars, requireVarMap,
      indexFacts: idx || null,
    });
  });

  const edges = [];
  const fnNodes = new Map(); // id -> {id, script, name, kind, line}
  for (const s of scripts.values()) {
    for (const d of s.scan.defs) {
      if (d.kind === "anonymous") continue;
      fnNodes.set(fnId(s.path, d), { id: fnId(s.path, d), script: s.path, name: d.name, kind: d.kind, line: d.line });
    }
  }
  const defByScriptName = new Map(); // script -> Map plainName -> def (last wins, lexical)
  for (const s of scripts.values()) {
    const mm = new Map();
    for (const d of s.scan.defs) {
      if (d.kind === "local" || d.kind === "assigned" || d.kind === "global") mm.set(d.name, d);
    }
    defByScriptName.set(s.path, mm);
  }

  const ev = (script, line, snippet) => ({ script, line, snippet: String(snippet || "").slice(0, 140) });

  // requires edges (reuse index relationships; evidence from the requireVar site when known)
  for (const rel of index.relationships) {
    if (rel.kind !== "requires") continue;
    const s = scripts.get(rel.from);
    const rv = s?.requireVars.find((r) => r.resolved === rel.to);
    edges.push({
      from: rel.from, to: rel.to, kind: "requires",
      confidence: rel.confidence === "static-literal" ? "high" : "medium",
      evidence: rv ? ev(rel.from, rv.line, (s.source.split("\n")[rv.line - 1] || "").trim()) : ev(rel.from, 0, `require(${rel.expr || ""})`),
      via: rel.expr || "",
    });
  }

  // Function calls. Anonymous-handler callers also roll up to their script
  // node, so impact traversal can reach the containing script.
  const pushCallEdge = (edge, scriptPath) => {
    edges.push(edge);
    if (edge.from && edge.from.includes("#<anonymous")) {
      edges.push({ ...edge, from: scriptPath, via: `${edge.via || edge.kind} (via anonymous handler in same script)` });
    }
  };
  for (const s of scripts.values()) {
    const lines = s.source.split("\n");
    for (const call of s.scan.calls) {
      const snippet = (lines[call.line - 1] || "").trim();
      const fromFn = call.enclosing && call.enclosing !== "<top-level>" ? `${s.path}#${call.enclosing}` : null;
      if (call.style === "plain") {
        if (PLAIN_BUILTINS.has(call.head) || call.head === "require") continue;
        const def = defByScriptName.get(s.path)?.get(call.head);
        if (def) {
          pushCallEdge({
            from: fromFn || s.path, to: fnId(s.path, def), kind: "calls", confidence: "high",
            evidence: ev(s.path, call.line, snippet), via: call.head,
          }, s.path);
        }
        continue;
      }
      // dotted / colon
      if (DOTTED_BUILTIN_HEADS.has(call.head)) continue;
      const rv = s.requireVarMap.get(call.head);
      if (rv && rv.resolved && scripts.has(rv.resolved)) {
        const target = scripts.get(rv.resolved);
        const wanted = call.method;
        const matches = target.scan.defs.filter((d) => d.kind !== "anonymous" && lastSegment(d.name) === wanted);
        if (matches.length === 1) {
          pushCallEdge({
            from: fromFn || s.path, to: fnId(rv.resolved, matches[0]), kind: "calls-module", confidence: "medium",
            evidence: ev(s.path, call.line, snippet), via: `${call.chain}.${wanted}`,
          }, s.path);
        } else {
          pushCallEdge({
            from: fromFn || s.path, to: rv.resolved, kind: "calls-module", confidence: "low",
            evidence: ev(s.path, call.line, snippet),
            via: `${call.chain}.${wanted}`,
            caveat: matches.length === 0
              ? `no function named ${wanted} found in ${rv.resolved} (may be a returned-table field built dynamically)`
              : `${matches.length} functions named ${wanted} in ${rv.resolved} — ambiguous by name`,
          }, s.path);
        }
        continue;
      }
      if (rv && !rv.resolved) {
        edges.push({
          from: fromFn || s.path, to: s.path, kind: "calls-module-unresolved", confidence: "low",
          evidence: ev(s.path, call.line, snippet), via: `${call.chain}.${call.method}`,
          caveat: `require variable ${rv.varName} (${rv.expr}) did not resolve to an instance in this file`,
        });
      }
    }
  }

  // Remote ops (scanner-attributed) → instance nodes + unresolved records.
  const remoteFlow = new Map(); // remote path -> {senders:[], listeners:[], invokers...}
  const unresolvedRemoteOps = [];
  for (const s of scripts.values()) {
    for (const op of s.scan.remoteOps) {
      const targets = remoteByName.get(op.name) || [];
      const rec = { script: s.path, fn: op.enclosing, op: op.op, method: op.method, signal: op.signal || null, line: op.line, confidence: op.confidence, via: op.via, snippet: op.snippet };
      if (targets.length === 1) {
        edges.push({
          from: s.path, to: targets[0].path, kind: "remote-op", confidence: op.confidence,
          evidence: ev(s.path, op.line, op.snippet), via: `${op.method || op.signal || op.op} (${op.op})`,
          fn: op.enclosing,
        });
        if (!remoteFlow.has(targets[0].path)) remoteFlow.set(targets[0].path, []);
        remoteFlow.get(targets[0].path).push(rec);
      } else if (targets.length > 1) {
        for (const t of targets) {
          edges.push({
            from: s.path, to: t.path, kind: "remote-op", confidence: "low",
            evidence: ev(s.path, op.line, op.snippet), via: `${op.method || op.signal || op.op} (${op.op})`,
            fn: op.enclosing, caveat: `${targets.length} instances named "${op.name}" — name-based attribution is ambiguous`,
          });
        }
        if (!remoteFlow.has(targets[0].path)) remoteFlow.set(targets[0].path, []);
        remoteFlow.get(targets[0].path).push({ ...rec, caveat: "ambiguous name" });
      } else {
        unresolvedRemoteOps.push({ ...rec, name: op.name });
      }
    }
  }

  // GUI linkage: elements under UI roots + referencing scripts.
  const guiElements = new Map(); // path -> {path,name,className,rootPath}
  for (const u of index.ui || []) {
    const rootNode = findByPath(roots, u.path);
    if (!rootNode) continue;
    walk(rootNode, (d, p2) => {
      guiElements.set(p2, { path: p2, name: d.name, className: d.className, rootPath: u.path });
    }, u.path.split(".").slice(0, -1).join("."));
  }
  const elementsByName = new Map();
  for (const el of guiElements.values()) {
    if (!el.name) continue;
    if (!elementsByName.has(el.name)) elementsByName.set(el.name, []);
    elementsByName.get(el.name).push(el);
  }
  const guiRefs = []; // {script, fn, element, line, confidence, via}
  for (const s of scripts.values()) {
    for (const lk of s.scan.lookups) {
      const els = elementsByName.get(lk.name);
      if (!els || !els.length) continue;
      for (const el of els) {
        const conf = els.length === 1 ? "high" : "medium";
        guiRefs.push({ script: s.path, fn: lk.enclosing, element: el.path, line: lk.line, confidence: conf, via: "literal-name" });
        edges.push({
          from: s.path, to: el.path, kind: "gui-ref", confidence: conf,
          evidence: ev(s.path, lk.line, (s.source.split("\n")[lk.line - 1] || "").trim()), via: lk.name, fn: lk.enclosing,
        });
      }
    }
    for (const ref of s.indexFacts?.instanceRefs || []) {
      if (ref.resolved && guiElements.has(ref.resolved)) {
        guiRefs.push({ script: s.path, fn: null, element: ref.resolved, line: 0, confidence: "high", via: ref.expr });
        edges.push({ from: s.path, to: ref.resolved, kind: "gui-ref", confidence: "high", evidence: ev(s.path, 0, ref.expr), via: ref.expr });
      }
    }
  }

  // Contained-in (parent → child impact direction handled in adjacency).
  for (const rel of index.relationships) {
    if (rel.kind === "contained-in" && rel.to) {
      edges.push({ from: rel.from, to: rel.to, kind: "contained-in", confidence: "high", evidence: ev(rel.from, 0, rel.to) });
    }
  }

  // Findings: dead local functions.
  const deadFunctions = [];
  for (const s of scripts.values()) {
    for (const d of s.scan.defs) {
      if (d.kind !== "local" && d.kind !== "assigned") continue;
      if (d.name.includes(".") || d.name.includes(":")) continue;
      const refs = s.scan.wordCounts.get(d.name) || 0;
      if (refs <= 1) {
        deadFunctions.push({
          script: s.path, name: d.name, line: d.line, confidence: "medium",
          evidence: ev(s.path, d.line, (s.source.split("\n")[d.line - 1] || "").trim()),
          caveat: "lexical check: never referenced again in this script; string-dispatched or reflected calls would not be seen",
        });
      }
    }
  }

  // Findings: unused modules.
  const requiredTargets = new Set(edges.filter((e) => e.kind === "requires").map((e) => e.to));
  let dynamicRequires = 0;
  let assetRequires = 0;
  for (const s of scripts.values()) {
    for (const rc of s.scan.requireCalls) {
      const kind = rc.expr.startsWith('"') || rc.expr.startsWith("'") ? "asset" : "other";
      const resolved = resolveRequire(rc.expr, s.path, roots, pathMap);
      if (!resolved && kind === "asset") assetRequires++;
      else if (!resolved && !/^(game|script)\b/.test(rc.expr) && !/^\w+(\.|$)/.test(rc.expr.replace(/GetService\([^)]*\)/g, ""))) dynamicRequires++;
      else if (!resolved && /^\w+$/.test(rc.expr)) dynamicRequires++;
    }
  }
  const unusedModules = [];
  // E-01: invert the mention scan — the previous nested loop compiled a
  // fresh RegExp for every (candidate x script) pair, O(n^2). Word-shaped
  // names are answered in one linear pass from each script's precomputed
  // wordCounts (\bname\b on clean <=> name is a wordCounts key); names
  // with spaces/symbols keep the exact per-candidate regex path.
  const unusedCandidates = [...scripts.values()].filter(
    (s) => s.className === "ModuleScript" && !requiredTargets.has(s.path)
  );
  const WORD_NAME_RE = /^[A-Za-z_]\w*$/;
  const wordNameToPaths = new Map(); // word-shaped candidate name -> [candidate paths]
  for (const s of unusedCandidates) {
    if (!WORD_NAME_RE.test(s.name)) continue;
    if (!wordNameToPaths.has(s.name)) wordNameToPaths.set(s.name, []);
    wordNameToPaths.get(s.name).push(s.path);
  }
  const mentionedByCandidate = new Map(); // candidate path -> [mentioning script paths]
  if (wordNameToPaths.size) {
    for (const other of scripts.values()) {
      for (const word of other.scan.wordCounts.keys()) {
        const candPaths = wordNameToPaths.get(word);
        if (!candPaths) continue;
        for (const cp of candPaths) {
          if (cp === other.path) continue;
          if (!mentionedByCandidate.has(cp)) mentionedByCandidate.set(cp, []);
          mentionedByCandidate.get(cp).push(other.path);
        }
      }
    }
  }
  for (const s of unusedCandidates) {
    let mentionedIn;
    if (WORD_NAME_RE.test(s.name)) {
      mentionedIn = mentionedByCandidate.get(s.path) || [];
    } else {
      mentionedIn = [];
      const re = new RegExp(`\\b${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      for (const other of scripts.values()) {
        if (other.path === s.path) continue;
        if (re.test(other.scan.clean)) mentionedIn.push(other.path);
      }
    }
    unusedModules.push({
      path: s.path, name: s.name,
      confidence: dynamicRequires || assetRequires || mentionedIn.length ? "low" : "medium",
      mentionedIn,
      caveats: [
        ...(dynamicRequires ? [`${dynamicRequires} dynamic require() call(s) in this place could load it by a computed path`] : []),
        ...(assetRequires ? [`${assetRequires} asset-id/string require(s) could load it externally`] : []),
        ...(mentionedIn.length ? [`name mentioned in ${mentionedIn.join(", ")} (may indicate a dynamic require)`] : []),
      ],
    });
  }

  // Findings: GUI elements with no static script reference and no script inside path.
  const referencedElements = new Set(guiRefs.map((g) => g.element));
  const unreferencedGui = [];
  for (const el of guiElements.values()) {
    if (el.path === el.rootPath) continue; // roots themselves excluded
    if (referencedElements.has(el.path)) continue;
    unreferencedGui.push({ ...el, confidence: "low", caveat: "no literal script reference found; dynamic name lookups or framework wiring may still use it" });
  }

  return {
    index,
    scripts,
    fnNodes,
    edges,
    remoteFlow,
    unresolvedRemoteOps,
    guiElements,
    guiRefs,
    findings: { deadFunctions, unusedModules, unreferencedGui },
    evidenceNote: "All intel findings are STATIC lexical evidence (line-level) unless an index relationship is cited; confidence is per-edge and weakest-link along impact paths. Dynamic requires/names can hide real links — absence of evidence is reported as a caveat, never as proof.",
  };
}

// --------------------------------------------------------------- impact ---

function buildAdjacency(graph) {
  const rev = new Map(); // node -> dependents [{node, edge}]
  const fwd = new Map(); // node -> [{node, edge}] (coupling direction)
  const push = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  for (const e of graph.edges) {
    if (e.kind === "calls" || e.kind === "calls-module" || e.kind === "requires" || e.kind === "gui-ref") {
      push(rev, e.to, { node: e.from, edge: e });
    } else if (e.kind === "remote-op") {
      push(rev, e.to, { node: e.from, edge: e });       // remote change → its users
      push(fwd, e.from, { node: e.to, edge: e });       // script change → its remotes (then counterparts via rev)
    } else if (e.kind === "contained-in") {
      push(rev, e.to, { node: e.from, edge: e });       // parent change → contained children paths
    }
  }
  return { rev, fwd };
}

function resolveTarget(graph, adjacency, spec) {
  const { fnNodes, scripts } = graph;
  if (fnNodes.has(spec)) return { id: spec, kind: "function" };
  if (scripts.has(spec)) return { id: spec, kind: "script" };
  const remote = graph.index.remotes.find((r) => r.path === spec);
  if (remote) return { id: remote.path, kind: "remote" };
  if (graph.guiElements.has(spec)) return { id: spec, kind: "gui" };
  const byRemoteName = graph.index.remotes.filter((r) => r.name === spec);
  if (byRemoteName.length === 1) return { id: byRemoteName[0].path, kind: "remote" };
  if (byRemoteName.length > 1) return { error: `"${spec}" matches ${byRemoteName.length} remote instances — use a full path (${byRemoteName.map((r) => r.path).join(", ")})` };
  if (spec.includes("#")) {
    const [sp, fn] = spec.split("#");
    const hit = [...fnNodes.values()].find((f) => f.script === sp && f.name === fn);
    if (hit) return { id: hit.id, kind: "function" };
    return { error: `no function "${fn}" in ${sp}` };
  }
  const fnHits = [...fnNodes.values()].filter((f) => f.name === spec);
  if (fnHits.length === 1) return { id: fnHits[0].id, kind: "function" };
  if (fnHits.length > 1) return { error: `"${spec}" matches ${fnHits.length} functions — use scriptPath#functionName (${fnHits.map((f) => f.id).join(", ")})` };
  const scriptHits = [...scripts.keys()].filter((p) => p === spec || p.endsWith(`.${spec}`));
  if (scriptHits.length === 1) return { id: scriptHits[0], kind: "script" };
  if (scriptHits.length > 1) return { error: `"${spec}" matches ${scriptHits.length} scripts — use a full path (${scriptHits.join(", ")})` };
  return { error: `no script, function, remote, or GUI node matches "${spec}" (try place_inspect for paths)` };
}

function nodeKindOf(graph, id) {
  if (graph.fnNodes.has(id) || id.includes("#")) return "function";
  if (graph.scripts.has(id)) return "script";
  if (graph.guiElements.has(id)) return "gui";
  return "remote";
}

export function analyzeImpact(graph, targetSpecs, { depth = 2 } = {}) {
  const { rev, fwd } = buildAdjacency(graph);
  const problems = [];
  const targets = [];
  for (const spec of targetSpecs) {
    const r = resolveTarget(graph, rev, String(spec));
    if (r.error) problems.push(r.error);
    else targets.push({ spec: String(spec), id: r.id, kind: r.kind });
  }
  const maxDepth = Math.min(Math.max(1, depth || 2), 4);
  const visited = new Map(); // id -> {depth, confidence, viaEdge, fromId}
  const queue = [];
  for (const t of targets) {
    visited.set(t.id, { depth: 0, confidence: "high", target: t.spec });
    queue.push(t.id);
  }
  // A script target seeds its contained functions at depth 0 too (editing
  // the file edits them): their external callers are direct impact, while
  // same-script callers are suppressed as internal to the edit.
  for (const t of targets) {
    if (t.kind !== "script") continue;
    for (const f of graph.fnNodes.values()) {
      if (f.script !== t.id || visited.has(f.id)) continue;
      visited.set(f.id, { depth: 0, confidence: "high", target: t.spec, seedOf: t.id });
      queue.push(f.id);
    }
  }
  let qi = 0;
  while (qi < queue.length) {
    const cur = queue[qi++];
    const curInfo = visited.get(cur);
    if (curInfo.depth >= maxDepth) continue;
    const next = [];
    for (const d of rev.get(cur) || []) next.push(d);
    const kind = nodeKindOf(graph, cur);
    if (kind === "script" || kind === "remote") {
      for (const d of fwd.get(cur) || []) next.push(d);
    }
    for (const { node, edge } of next) {
      if (visited.has(node)) continue;
      if (curInfo.seedOf) {
        const depScript = node.includes("#") ? node.split("#")[0] : node;
        if (depScript === curInfo.seedOf) continue; // internal to the targeted script
      }
      const conf = minConf(curInfo.confidence === "high" && curInfo.depth === 0 ? "high" : curInfo.confidence, edge.confidence);
      visited.set(node, {
        depth: curInfo.depth + 1,
        confidence: curInfo.depth === 0 && curInfo.target ? conf : conf,
        viaEdge: edge, fromId: cur,
      });
      queue.push(node);
      if (visited.size > 400) break;
    }
    if (visited.size > 400) break;
  }
  const impacted = [...visited.entries()]
    .filter(([, v]) => v.depth > 0)
    .map(([id, v]) => ({ id, kind: nodeKindOf(graph, id), depth: v.depth, confidence: v.confidence, via: v.viaEdge }))
    .sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
  return { targets, problems, impacted, maxDepth, evidenceNote: graph.evidenceNote };
}

// ------------------------------------------------------------- context ----

export function intelDossier(graph, scriptPath) {
  const s = graph.scripts.get(scriptPath);
  if (!s) return null;
  const idx = s.indexFacts;
  const fns = s.scan.defs.filter((d) => d.kind !== "anonymous");
  const outEdges = graph.edges.filter((e) => e.from === s.path || e.from.startsWith(`${s.path}#`));
  const requirers = graph.edges.filter((e) => e.kind === "requires" && e.to === s.path).map((e) => e.from);
  return {
    path: s.path, className: s.className, executionContext: s.executionContext,
    lines: s.source ? s.source.split("\n").length : 0,
    functions: fns.map((d) => ({ name: d.name, kind: d.kind, line: d.line, id: fnId(s.path, d) })),
    anonymousCount: s.scan.defs.filter((d) => d.kind === "anonymous").length,
    requires: (idx?.requires || []).map((q) => ({ expr: q.expr, resolved: q.resolved })),
    requiredBy: [...new Set(requirers)],
    remoteOps: s.scan.remoteOps.map((o) => ({ name: o.name, op: o.op, method: o.method, fn: o.enclosing, line: o.line, confidence: o.confidence })),
    guiRefs: graph.guiRefs.filter((g) => g.script === s.path),
    callEdges: outEdges.filter((e) => e.kind === "calls" || e.kind === "calls-module").map((e) => ({ from: e.from, to: e.to, kind: e.kind, confidence: e.confidence, line: e.evidence.line, caveat: e.caveat || null })),
    servicesUsed: idx?.servicesUsed || [],
    dataStores: idx?.dataStores || [],
  };
}

export function buildIntelContext(model, graph, { query = null, script = null, limit = 5 } = {}) {
  if (script) {
    const d = intelDossier(graph, script);
    return d ? { mode: "script", dossier: d, evidenceNote: graph.evidenceNote } : { mode: "script", dossier: null, problems: [`no script at ${script}`], evidenceNote: graph.evidenceNote };
  }
  const ctx = queryContext(model, graph.index, String(query || ""), { limit });
  const dossiers = ctx.results.filter((r) => r.kind === "script").map((r) => {
    const d = intelDossier(graph, r.path);
    return d ? { score: r.score, reasons: r.reasons, dossier: d } : null;
  }).filter(Boolean);
  return { mode: "query", query: ctx.query, dossiers, otherResults: ctx.results.filter((r) => r.kind !== "script"), evidenceNote: graph.evidenceNote };
}

// ------------------------------------------------------------- rendering --

const shortId = (id) => id;
function edgeText(e) {
  const ev = e.evidence && e.evidence.line > 0 ? ` (${e.evidence.script}:${e.evidence.line}${e.evidence.snippet ? ` "${e.evidence.snippet}"` : ""})` : "";
  return `[${e.kind} ${e.confidence}${e.via ? ` via ${e.via}` : ""}${ev}${e.caveat ? ` — ${e.caveat}` : ""}]`;
}
const trimLines = (lines, cap = 300) =>
  lines.length > cap ? [...lines.slice(0, cap), `… (truncated at ${cap} lines)`] : lines;

export function renderFunctionInventory(graph, scriptPath = null) {
  const paths = scriptPath ? [scriptPath] : [...graph.scripts.keys()].sort();
  const lines = [
    `Function inventory${scriptPath ? ` — ${scriptPath}` : ""} (static lexical scan; ${graph.fnNodes.size} named function(s) across ${graph.scripts.size} script(s))`,
  ];
  const deadSet = new Set(graph.findings.deadFunctions.map((d) => `${d.script}#${d.name}`));
  for (const p of paths) {
    const s = graph.scripts.get(p);
    if (!s) { lines.push(`  (no script at ${p})`); continue; }
    const defs = s.scan.defs.filter((d) => d.kind !== "anonymous");
    const anon = s.scan.defs.length - defs.length;
    lines.push(`\n${p} [${s.className}, ${s.executionContext}, ${s.source ? s.source.split("\n").length : 0} lines] — ${defs.length} named function(s)${anon ? `, ${anon} anonymous` : ""}`);
    if (!defs.length) lines.push("  (no named functions)");
    for (const d of defs) {
      const id = fnId(p, d);
      const outs = graph.edges.filter((e) => e.from === id && (e.kind === "calls" || e.kind === "calls-module"));
      const dead = deadSet.has(id) ? "  DEAD? (never referenced again in script, medium)" : "";
      lines.push(`  ${d.kind === "local" ? "local function" : d.kind === "assigned" ? "" : "function"} ${d.name}() @L${d.line} → ${outs.length ? outs.map((e) => `${shortId(e.to)} ${edgeText(e)}`).join("; ") : "(no resolved calls out)"}${dead}`);
    }
    const topOuts = graph.edges.filter((e) => e.from === p && (e.kind === "calls" || e.kind === "calls-module"));
    if (topOuts.length) lines.push(`  (top-level) → ${topOuts.map((e) => `${shortId(e.to)} ${edgeText(e)}`).join("; ")}`);
  }
  lines.push("", graph.evidenceNote);
  return trimLines(lines).join("\n");
}

export function renderImpact(res) {
  const lines = [
    `Impact analysis (static; weakest-link confidence; max depth ${res.maxDepth})`,
    `Targets: ${res.targets.map((t) => `${t.spec} [${t.kind}]`).join(", ") || "(none resolved)"}`,
  ];
  for (const p of res.problems) lines.push(`  ! ${p}`);
  if (!res.impacted.length) {
    lines.push("  Nothing depends on the target(s) within this depth statically. Dynamic requires/names or runtime wiring may still link them — absence here is not proof of isolation.");
  }
  let lastDepth = 0;
  for (const n of res.impacted) {
    if (n.depth !== lastDepth) {
      lastDepth = n.depth;
      lines.push(n.depth === 1 ? "\nDirect impact (depth 1):" : `\nTransitive impact (depth ${n.depth}):`);
    }
    lines.push(`  ${n.kind} ${n.id} [${n.confidence}] ${n.via ? edgeText(n.via) : ""}`);
  }
  lines.push("", res.evidenceNote);
  return trimLines(lines).join("\n");
}

export function renderRemoteMap(graph, remotePath = null) {
  const lines = ["Remote map — static flow, scanner-attributed to functions (index buckets cross-checked)"];
  const remotes = remotePath ? graph.index.remotes.filter((r) => r.path === remotePath || r.name === remotePath) : graph.index.remotes;
  if (remotePath && !remotes.length) lines.push(`  (no remote instance matches "${remotePath}" — see unresolved ops below if a script uses that name)`);
  for (const r of remotes) {
    lines.push(`\n${r.path} [${r.className}]`);
    const flow = graph.remoteFlow.get(r.path) || [];
    if (flow.length) {
      for (const rec of flow) {
        lines.push(`  ${rec.op}${rec.signal ? ` (${rec.signal})` : ""} ← ${rec.script}#${rec.fn} :${rec.line} [${rec.confidence}${rec.caveat ? `; ${rec.caveat}` : ""}] "${rec.snippet}"`);
      }
    } else {
      const buckets = [
        r.clientFires.length ? `clientFires: ${r.clientFires.join(", ")}` : null,
        r.serverFires.length ? `serverFires: ${r.serverFires.join(", ")}` : null,
        r.serverHandlers.length ? `serverHandlers: ${r.serverHandlers.map((h) => `${h.script} (${h.signal})`).join(", ")}` : null,
        r.clientHandlers.length ? `clientHandlers: ${r.clientHandlers.map((h) => `${h.script} (${h.signal})`).join(", ")}` : null,
        r.invokesToServer.length ? `invokesToServer: ${r.invokesToServer.join(", ")}` : null,
        r.invokesToClient.length ? `invokesToClient: ${r.invokesToClient.join(", ")}` : null,
        r.bindableFires.length ? `bindableFires: ${r.bindableFires.join(", ")}` : null,
        r.bindableListens.length ? `bindableListens: ${r.bindableListens.map((h) => `${h.script} (${h.signal})`).join(", ")}` : null,
      ].filter(Boolean);
      lines.push(buckets.length ? `  (index buckets) ${buckets.join("; ")}` : "  (no static senders/listeners found — dynamic names may still use it)");
    }
    if (r.createdInCode) lines.push("  created in code by a script (see place_inspect)");
    for (const w of graph.index.warnings.filter((w) => w.path === r.path)) lines.push(`  warning [${w.level}] ${w.message}`);
  }
  if (graph.unresolvedRemoteOps.length && (!remotePath || !remotes.length)) {
    lines.push("\nUnresolved ops (script uses the name; no instance with that name in this file):");
    for (const op of graph.unresolvedRemoteOps) {
      lines.push(`  "${op.name}" ${op.op} ← ${op.script}#${op.fn} :${op.line} [${op.confidence} via ${op.via}] "${op.snippet}"`);
    }
  }
  lines.push("", graph.evidenceNote);
  return trimLines(lines).join("\n");
}

export function renderGuiMap(graph, rootPath = null) {
  const lines = ["GUI map — static script references to GUI elements (literal names/paths only)"];
  const roots = rootPath ? (graph.index.ui || []).filter((u) => u.path === rootPath) : (graph.index.ui || []);
  if (!roots.length) lines.push(`  (no GUI roots${rootPath ? ` matching "${rootPath}"` : ""} found in this file)`);
  for (const u of roots) {
    lines.push(`\n${u.path} [${u.className}] — ${u.buttons.length} button(s), ${u.labels.length} label(s)${u.scriptsInside.length ? `; scripts inside: ${u.scriptsInside.join(", ")}` : ""}`);
    const els = [...graph.guiElements.values()].filter((e) => e.rootPath === u.path && e.path !== u.path);
    if (!els.length) lines.push("  (no descendant elements)");
    for (const el of els) {
      const refs = graph.guiRefs.filter((g) => g.element === el.path);
      const inside = u.scriptsInside.includes(el.path) ? " [script]" : "";
      if (refs.length) {
        lines.push(`  ${el.path} [${el.className}]${inside} ← ${refs.map((g) => `${g.script}#${g.fn || "?"}${g.line ? ` :${g.line}` : ""} [${g.confidence}]`).join("; ")}`);
      } else {
        lines.push(`  ${el.path} [${el.className}]${inside} ← (no static references) [low — dynamic lookups may still wire it]`);
      }
    }
  }
  lines.push("", graph.evidenceNote);
  return trimLines(lines).join("\n");
}

export function renderUnused(graph) {
  const { deadFunctions, unusedModules, unreferencedGui } = graph.findings;
  const lines = ["Unused-candidate report — absence of static evidence is NOT proof of deadness; check caveats before deleting anything"];
  lines.push(`\nModuleScripts with no static require (${unusedModules.length}):`);
  if (!unusedModules.length) lines.push("  (none)");
  for (const m of unusedModules) {
    lines.push(`  ${m.path} [${m.confidence}]${m.caveats.length ? ` — caveats: ${m.caveats.join("; ")}` : ""}`);
  }
  lines.push(`\nLocal functions never referenced again in their own script (${deadFunctions.length}):`);
  if (!deadFunctions.length) lines.push("  (none)");
  for (const d of deadFunctions) {
    lines.push(`  ${d.script}#${d.name} :${d.line} [${d.confidence}] "${d.evidence.snippet}" — ${d.caveat}`);
  }
  lines.push(`\nGUI elements with no static script reference (${unreferencedGui.length}, capped listing):`);
  if (!unreferencedGui.length) lines.push("  (none)");
  for (const el of unreferencedGui.slice(0, 40)) lines.push(`  ${el.path} [${el.className}]`);
  if (unreferencedGui.length > 40) lines.push(`  … (${unreferencedGui.length - 40} more)`);
  lines.push("", graph.evidenceNote);
  return trimLines(lines).join("\n");
}

function renderDossier(d, { compact = false } = {}) {
  const lines = [
    `${d.path} [${d.className}, ${d.executionContext}, ${d.lines} lines]`,
    `  functions (${d.functions.length}${d.anonymousCount ? ` + ${d.anonymousCount} anonymous` : ""}): ${d.functions.map((f) => `${f.name}@L${f.line}`).join(", ") || "(none)"}`,
  ];
  if (d.requires.length) lines.push(`  requires: ${d.requires.map((q) => q.resolved || `?${q.expr}`).join(", ")}`);
  if (d.requiredBy.length) lines.push(`  required by: ${d.requiredBy.join(", ")}`);
  if (d.remoteOps.length) lines.push(`  remote ops: ${d.remoteOps.map((o) => `${o.name} ${o.op} (#${o.fn} :${o.line} [${o.confidence}])`).join("; ")}`);
  if (d.guiRefs.length) lines.push(`  GUI refs: ${d.guiRefs.map((g) => `${g.element} (#${g.fn || "?"}${g.line ? ` :${g.line}` : ""} [${g.confidence}])`).join("; ")}`);
  if (!compact && d.callEdges.length) {
    lines.push("  call edges:");
    for (const e of d.callEdges) lines.push(`    ${e.from} → ${e.to} [${e.kind} ${e.confidence}${e.line ? ` :${e.line}` : ""}]${e.caveat ? ` — ${e.caveat}` : ""}`);
  }
  if (d.servicesUsed.length) lines.push(`  services: ${d.servicesUsed.join(", ")}`);
  if (d.dataStores.length) lines.push(`  DataStores: ${d.dataStores.join(", ")}`);
  return lines;
}

export function renderIntelContext(ctx) {
  const lines = [];
  if (ctx.mode === "script") {
    if (!ctx.dossier) {
      lines.push(`Intel dossier — not found: ${(ctx.problems || []).join("; ")}`);
    } else {
      lines.push("Intel dossier (static lexical + index evidence):", "", ...renderDossier(ctx.dossier));
    }
  } else {
    lines.push(`Intel context for "${ctx.query}" (static ranking + function/remote/GUI dossier per hit):`);
    if (!ctx.dossiers.length && !ctx.otherResults.length) lines.push("  (no matches — try broader terms; see place_query_context)");
    for (const d of ctx.dossiers) {
      lines.push(`\n[${d.score}] ${d.dossier.path} — ${d.reasons.join("; ")}`);
      lines.push(...renderDossier(d.dossier, { compact: true }).slice(1).map((l) => `  ${l}`));
    }
    for (const r of ctx.otherResults) lines.push(`\n[${r.score}] ${r.kind} ${r.path} — ${r.reasons.join("; ")}`);
  }
  lines.push("", ctx.evidenceNote);
  return trimLines(lines).join("\n");
}
