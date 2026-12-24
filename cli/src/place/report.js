// Evidence-based place inspection report — reusable generator over a place
// index (buildPlaceIndex) or a binary chunk inventory (partial decode).
//
// Design rules (Stage 3 of the CLI/TUI upgrade):
//   • 12 sections, always in the same order, always present. A section with
//     no data says "Unknown" and why — it is never silently dropped and
//     never filled with invented content.
//   • Findings are classified Verified / Inferred / Potential / Unknown.
//     Verified = static literal/instance fact with a path. Inferred =
//     structural signal. Potential = name hint only. Unknown = no signal —
//     which is NOT evidence of absence (dynamic names, runtime creation,
//     other mechanisms). Nothing is ever reported "missing" from a name
//     search alone.
//   • The structured report object is the source of truth; text rendering
//     (Markdown for the model/tool result, box tables for direct terminal
//     output) is a view over it. Raw section data stays retrievable via
//     place_inspect's `section` parameter.
import { renderTableText, wrapVisible } from "../tui/table.js";
import { COLUMNS } from "../tui/ansi.js";

export const CLASSIFICATIONS = ["Verified", "Inferred", "Potential", "Unknown"];
const RANK = { Unknown: 0, Potential: 1, Inferred: 2, Verified: 3 };

export const REPORT_SECTIONS = [
  { id: "source", title: "Source & format" },
  { id: "scale", title: "Scale snapshot" },
  { id: "structure", title: "Verified structure" },
  { id: "scripts", title: "Scripts inventory" },
  { id: "systems", title: "Systems detected" },
  { id: "remotes", title: "Remotes & bindables" },
  { id: "ui", title: "UI surfaces" },
  { id: "services", title: "Services & DataStores" },
  { id: "features", title: "Feature evidence matrix" },
  { id: "warnings", title: "Warnings & risks" },
  { id: "unknowns", title: "Unknowns & limits" },
  { id: "next", title: "Suggested next reads" },
];
export const REPORT_SECTION_IDS = REPORT_SECTIONS.map((s) => s.id);

// ------------------------------------------------------------------ helpers

function pathTokens(p) {
  return String(p || "")
    .split(/[^A-Za-z0-9]+/)
    .flatMap((seg) => seg.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" "))
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

function tokenHits(index, tokens) {
  const wanted = new Set(tokens);
  const hits = [];
  for (const s of index.scripts || []) {
    if (pathTokens(s.path).some((t) => wanted.has(t)) || pathTokens(s.name).some((t) => wanted.has(t))) hits.push(s.path);
  }
  return hits;
}

function scriptsUsingService(index, svc) {
  return (index.scripts || []).filter((s) => (s.servicesUsed || []).includes(svc)).map((s) => s.path);
}

function classCount(index, cls) {
  return (index.counts && index.counts.byClass && index.counts.byClass[cls]) || 0;
}

const joinPaths = (paths, max = 3) =>
  paths.length <= max ? paths.join(", ") : `${paths.slice(0, max).join(", ")} (+${paths.length - max} more)`;

// Pick the strongest classification among signal entries; keep all evidence.
// Entries flagged `passive` are shown as supporting facts but do not raise
// the row's own classification (e.g. "persistence exists" must not upgrade
// an economy-capability row from Potential to Verified).
function verdict(entries, unknownNote) {
  const positive = entries.filter(Boolean);
  if (!positive.length) return { classification: "Unknown", evidence: [unknownNote] };
  const active = positive.filter((e) => !e.passive);
  const best = (active.length ? active : positive).reduce((a, e) => (RANK[e.classification] > RANK[a.classification] ? e : a));
  return { classification: best.classification, evidence: positive.map((e) => e.text) };
}
const ev = (classification, text, passive = false) => ({ classification, text, passive });

// ------------------------------------------------------------ feature probes

function featureMatrix(index) {
  const stores = [];
  for (const s of index.scripts || []) for (const name of s.dataStores || []) stores.push({ name, path: s.path, ctx: s.executionContext || "?" });

  const probes = [];
  const add = (capability, v) => probes.push({ capability, classification: v.classification, basis: v.evidence.join("; ") });

  // Persistence
  add("Persistence (DataStores)", verdict(
    stores.length ? [ev("Verified", stores.slice(0, 3).map((d) => `DataStore "${d.name}" in ${d.path} (${d.ctx}, GetDataStore literal)`).join("; ") + (stores.length > 3 ? `; +${stores.length - 3} more` : ""))] : [],
    "no GetDataStore literal found in readable scripts; other persistence mechanisms were not determined"));

  // Player sessions
  const players = (index.scripts || []).filter((s) => s.playerService).map((s) => s.path);
  add("Player session handling", verdict(
    players.length ? [ev("Verified", `Players service used in ${joinPaths(players)}`)] : [],
    "no Players-service literal found in readable scripts; player handling via other means not determined"));

  // Networking
  const remotes = index.remotes || [];
  const withFlow = remotes.filter((r) =>
    r.serverHandlers.length + r.clientHandlers.length + r.clientFires.length + r.serverFires.length +
    r.invokesToServer.length + r.invokesToClient.length + r.bindableFires.length + r.bindableListens.length > 0);
  add("Networking (remotes/bindables)", verdict(
    withFlow.length
      ? [ev("Verified", `${withFlow.length} of ${remotes.length} remote(s) have static fire/listen flows`)]
      : remotes.length ? [ev("Inferred", `${remotes.length} remote instance(s) present but no static usage found (dynamic names may still use them)`)] : [],
    "no remote/bindable instances in the decoded file; code-created remotes may still exist at runtime — usage not determined"));

  // UI
  const ui = index.ui || [];
  add("User interface", verdict(
    ui.length ? [ev("Verified", `${ui.length} UI root(s): ${joinPaths(ui.map((u) => u.path), 2)}`)] : [],
    "no Gui instances found in the decoded file; UI may be built in code at runtime — not determined"));

  // Character rigs (presence)
  const humanoids = classCount(index, "Humanoid");
  add("Character rigs (presence)", verdict(
    humanoids ? [ev("Verified", `${humanoids} Humanoid instance(s) in decoded hierarchy`)] : [],
    "no Humanoid instances in the decoded hierarchy (rigs may be cloned in code at runtime)"));

  // AI / enemies — the classic hallucination trap: never "none".
  const pf = scriptsUsingService(index, "PathfindingService");
  const aiTokens = tokenHits(index, ["enemy", "enemies", "npc", "mob", "ai", "bot", "monster", "creature", "boss"]);
  const aiEntries = [];
  if (pf.length) aiEntries.push(ev("Verified", `PathfindingService used in ${joinPaths(pf)}`));
  if (humanoids && aiTokens.length) aiEntries.push(ev("Potential", `rigs present and name hints only: ${joinPaths(aiTokens)} — behavior not verified`));
  else if (humanoids) aiEntries.push(ev("Inferred", `${humanoids} Humanoid rig(s) present; what controls them (player, AI, or both) is not determined by static analysis`));
  else if (aiTokens.length) aiEntries.push(ev("Potential", `name hints only: ${joinPaths(aiTokens)} — no rigs or pathfinding found; behavior not verified`));
  add("AI / enemies", verdict(aiEntries,
    "no pathfinding, rigs, or AI name hints found — enemies/AI are NOT ruled out: they may be spawned in code, use dynamic names, or live outside this file"));

  // Story / quests
  const story = tokenHits(index, ["quest", "story", "dialogue", "dialog", "cutscene", "objective", "mission", "narrative", "lore"]);
  add("Story / quests / dialogue", verdict(
    story.length ? [ev("Potential", `name hints only: ${joinPaths(story)} — contents not verified`)] : [],
    "no quest/story/dialogue name hints in script paths; narrative may be data-driven or absent — not determined"));

  // Economy / progression
  const econ = tokenHits(index, ["shop", "store", "currency", "coin", "coins", "cash", "economy", "level", "xp", "inventory", "reward", "progression"]);
  const econEntries = econ.length ? [ev("Potential", `name hints only: ${joinPaths(econ)} — contents not verified`)] : [];
  if (stores.length) econEntries.push(ev("Verified", `persistence exists (see Persistence row); what it stores is Unknown`, true));
  add("Economy / progression (shop, currency, levels)", verdict(econEntries,
    "no economy/progression name hints in script paths and no verified persistence to inspect — not determined"));

  // Audio (presence)
  const sounds = classCount(index, "Sound") + classCount(index, "SoundGroup");
  const audioTokens = tokenHits(index, ["audio", "music", "sound", "sfx"]);
  const audioEntries = [];
  if (sounds) audioEntries.push(ev("Verified", `${sounds} Sound instance(s) present (playback logic not determined)`));
  if (audioTokens.length) audioEntries.push(ev("Potential", `name hints only: ${joinPaths(audioTokens)}`));
  add("Audio (presence)", verdict(audioEntries, "no Sound instances or audio name hints found; audio may be loaded by asset id in code — not determined"));

  // Animation (presence)
  const anims = classCount(index, "Animation") + classCount(index, "Animator");
  add("Animation (presence)", verdict(
    anims ? [ev("Verified", `${anims} Animation/Animator instance(s) present (track/runtime use not determined)`)] : [],
    "no Animation instances in the decoded file (animations may load by asset id in code)"));

  // Monetization
  const mp = scriptsUsingService(index, "MarketplaceService");
  const monetTokens = tokenHits(index, ["purchase", "product", "gamepass", "devproduct", "receipt", "monetization", "pass"]);
  const monetEntries = [];
  if (mp.length) monetEntries.push(ev("Verified", `MarketplaceService used in ${joinPaths(mp)} (purchase flow itself not determined)`));
  if (monetTokens.length) monetEntries.push(ev("Potential", `name hints only: ${joinPaths(monetTokens)}`));
  add("Monetization (products/gamepasses)", verdict(monetEntries, "no MarketplaceService literal or monetization name hints found — not determined"));

  // Vehicles (presence)
  const vehicles = classCount(index, "VehicleSeat") + classCount(index, "Seat");
  add("Vehicles / seats (presence)", verdict(
    vehicles ? [ev("Verified", `${vehicles} Seat/VehicleSeat instance(s) present (driving logic not determined)`)] : [],
    "no Seat/VehicleSeat instances in the decoded file; vehicles may be spawned in code — not determined"));

  // HTTP / backend
  const http = (index.scripts || []).filter((s) => s.httpService).map((s) => s.path);
  add("External HTTP / backend calls", verdict(
    http.length ? [ev("Verified", `HttpService used in ${joinPaths(http)}`)] : [],
    "no HttpService literal found in readable scripts; backend calls via other means not determined"));

  return probes;
}

// ------------------------------------------------------------------ sections

function remoteFlowStatus(r) {
  const parts = [];
  if (r.clientFires.length) parts.push(`client fires (${joinPaths(r.clientFires, 2)})`);
  if (r.serverHandlers.length) parts.push(`server handles (${r.serverHandlers.map((h) => h.signal).join(", ")})`);
  if (r.serverFires.length) parts.push(`server fires`);
  if (r.clientHandlers.length) parts.push(`client handles (${r.clientHandlers.map((h) => h.signal).join(", ")})`);
  if (r.invokesToServer.length) parts.push(`invokes →server`);
  if (r.invokesToClient.length) parts.push(`invokes →client`);
  if (r.bindableFires.length) parts.push(`bindable fires`);
  if (r.bindableListens.length) parts.push(`bindable listens`);
  let status = parts.length ? parts.join("; ") : "no static usage found";
  if (r.className === "RemoteEvent" && r.clientFires.length && !r.serverHandlers.length) status += " — NO server handler found";
  if (r.className === "RemoteFunction" && !r.serverHandlers.some((h) => h.signal === "OnServerInvoke")) status += " — no OnServerInvoke handler found";
  if (r.createdInCode) status += " · also created in code";
  return status;
}

function sectionUnknown(title, why) {
  return { title, classification: "Unknown", lines: [`Unknown — ${why}.`], table: null };
}

export function buildInspectionReport(index, meta = {}) {
  const scriptLimit = meta.scriptLimit ?? 40;
  const c = index.counts || { instances: 0, scripts: 0, remotes: 0, systems: 0, relationships: 0, byClass: {} };
  const scripts = index.scripts || [];
  const remotes = index.remotes || [];
  const warnings = index.warnings || [];
  const sections = [];

  // 1 · Source & format
  {
    const lines = [
      `Source: ${meta.sourceLabel || index.sourceLabel || "(unknown)"}`,
      `Format: ${meta.format || index.format || "unknown"} (decoded)`,
    ];
    if (meta.decodeNote) lines.push(meta.decodeNote);
    if (index.evidenceNote) lines.push(`Evidence basis: ${index.evidenceNote}`);
    sections.push({ id: "source", title: "Source & format", classification: "Verified", lines, table: null });
  }

  // 2 · Scale snapshot
  {
    const top = Object.entries(c.byClass || {}).sort((a, b) => b[1] - a[1]).slice(0, 12);
    const lines = [
      `Instances: ${c.instances} · scripts: ${c.scripts} · remotes/bindables: ${c.remotes} · systems (heuristic): ${c.systems ?? 0} · static relationships: ${c.relationships ?? 0}`,
    ];
    const table = top.length
      ? { head: ["Class", "Count"], rows: top.map(([k, v]) => [k, String(v)]), aligns: ["left", "right"] }
      : null;
    if (!top.length) lines.push("Class counts: Unknown — no instances in decoded hierarchy.");
    sections.push({ id: "scale", title: "Scale snapshot", classification: "Verified", lines, table });
  }

  // 3 · Verified structure (roots)
  {
    const roots = index.roots || [];
    const lines = roots.length
      ? roots.map((r) => `- ${r.name} [${r.className}]`)
      : ["Unknown — no roots in decoded file."];
    const liveUi = (index.ui || []).filter((u) => u.evidence === "runtime-confirmed");
    if (liveUi.length) lines.push(`Runtime-confirmed (live Studio overlay): ${joinPaths(liveUi.map((u) => u.path))}`);
    sections.push({ id: "structure", title: "Verified structure", classification: roots.length ? "Verified" : "Unknown", lines, table: null });
  }

  // 4 · Scripts inventory
  {
    if (!scripts.length) {
      sections.push({ id: "scripts", title: "Scripts inventory", classification: "Verified", lines: ["0 script instances in the decoded file (Verified)."], table: null });
    } else {
      const lines = scripts.slice(0, scriptLimit).map((s) => {
        const flags = [
          s.disabled ? "disabled" : null,
          s.executionContext || null,
          (s.dataStores || []).length ? `DataStore(${s.dataStores.join(", ")})` : null,
          s.requires && s.requires.length ? `${s.requires.length} require(s)` : null,
          s.remoteOps && s.remoteOps.length ? `${s.remoteOps.length} remote op(s)` : null,
        ].filter(Boolean).join(" · ");
        return `- ${s.path} [${s.className}] ${s.lines || 0} lines${flags ? ` — ${flags}` : ""}`;
      });
      if (scripts.length > scriptLimit) lines.push(`… and ${scripts.length - scriptLimit} more script(s) — retrieve with place_inspect section 4.`);
      sections.push({ id: "scripts", title: "Scripts inventory", classification: "Verified", lines, table: null });
    }
  }

  // 5 · Systems detected (heuristic → Inferred)
  {
    const systems = index.systems || [];
    if (!systems.length) {
      sections.push(sectionUnknown("Systems detected", "no script/remote/UI grouping met the heuristic threshold; this does not mean the game has no systems — grouping is name/relationship-based"));
      sections.at(-1).id = "systems";
    } else {
      const lines = [];
      for (const sys of systems) {
        lines.push(`- ${sys.name} — ${sys.scripts.length} script(s), ${sys.remotes.length} remote(s), ${sys.uiRoots.length} UI root(s)${sys.dataStores.length ? ` · DataStore(${sys.dataStores.join(", ")})` : ""} (heuristic grouping — verify by reading members)`);
        for (const p of [...sys.scripts, ...sys.remotes, ...sys.uiRoots].slice(0, 8)) lines.push(`  · ${p}`);
      }
      sections.push({ id: "systems", title: "Systems detected", classification: "Inferred", lines, table: null });
    }
  }

  // 6 · Remotes & bindables
  {
    if (!remotes.length) {
      sections.push({ id: "remotes", title: "Remotes & bindables", classification: "Verified", lines: ["0 remote/bindable instances in the decoded file (Verified). Code-created remotes may still exist at runtime."], table: null });
    } else {
      const remoteLimit = meta.remoteLimit ?? 40;
      const shown = remotes.slice(0, remoteLimit);
      const lines = [];
      if (remotes.length > shown.length) lines.push(`Showing ${shown.length} of ${remotes.length} — retrieve the rest with place_inspect section 6.`);
      sections.push({
        id: "remotes", title: "Remotes & bindables", classification: "Verified", lines,
        table: { head: ["Remote", "Class", "Static flow"], rows: shown.map((r) => [r.path, r.className, remoteFlowStatus(r)]), aligns: ["left", "left", "left"] },
      });
    }
  }

  // 7 · UI surfaces
  {
    const ui = index.ui || [];
    if (!ui.length) {
      sections.push({ id: "ui", title: "UI surfaces", classification: "Unknown", lines: ["Unknown — no Gui instances in the decoded file; UI may be built in code at runtime."], table: null });
    } else {
      const uiLimit = meta.uiLimit ?? 40;
      const lines = ui.slice(0, uiLimit).map((u) => {
        const btns = u.buttons.length ? ` · buttons: ${joinPaths(u.buttons.map((b) => b.name || b.className), 4)}` : "";
        return `- ${u.path} [${u.className}]${u.evidence === "runtime-confirmed" ? " (runtime-confirmed)" : ""} — ${u.descendantCount} descendants, ${u.buttons.length} button(s), ${u.labels.length} label(s)${btns}${u.scriptsInside.length ? ` · scripts: ${joinPaths(u.scriptsInside, 3)}` : ""}`;
      });
      if (ui.length > uiLimit) lines.push(`… and ${ui.length - uiLimit} more UI root(s) — retrieve with place_inspect section 7.`);
      sections.push({ id: "ui", title: "UI surfaces", classification: "Verified", lines, table: null });
    }
  }

  // 8 · Services & DataStores
  {
    const lines = [];
    const svcPaths = new Map();
    for (const s of scripts) for (const svc of s.servicesUsed || []) {
      if (!svcPaths.has(svc)) svcPaths.set(svc, []);
      svcPaths.get(svc).push(s.path);
    }
    const svcSorted = [...svcPaths.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
    for (const [svc, paths] of svcSorted) lines.push(`- ${svc} — ${joinPaths(paths)}`);
    for (const s of scripts) for (const ds of s.dataStores || []) lines.push(`- DataStore "${ds}" — ${s.path} (${s.executionContext || "?"}, GetDataStore literal)`);
    if (!lines.length) lines.push("Unknown — no GetService/DataStore literals in readable scripts (services reached via variables or dynamic strings are not captured).");
    sections.push({ id: "services", title: "Services & DataStores", classification: lines.length && svcSorted.length ? "Verified" : "Unknown", lines, table: null });
  }

  // 9 · Feature evidence matrix
  {
    const matrix = featureMatrix(index);
    sections.push({
      id: "features", title: "Feature evidence matrix", classification: "Verified",
      lines: ["Classification key: Verified = static literal/instance fact · Inferred = structural signal · Potential = name hint only · Unknown = no signal found (not proof of absence)."],
      table: { head: ["Capability", "Classification", "Basis (paths / detection method)"], rows: matrix.map((m) => [m.capability, m.classification, m.basis]), aligns: ["left", "left", "left"] },
      matrix,
    });
  }

  // 10 · Warnings & risks
  {
    if (!warnings.length) {
      sections.push({ id: "warnings", title: "Warnings & risks", classification: "Verified", lines: ["No warnings from ShipDock's static rules. (Absence of warnings is not proof of correctness or runtime health.)"], table: null });
    } else {
      const byLevel = {};
      for (const w of warnings) byLevel[w.level || "info"] = (byLevel[w.level || "info"] || 0) + 1;
      const lines = [`${warnings.length} warning(s): ${Object.entries(byLevel).map(([k, v]) => `${k}×${v}`).join(" · ")}`];
      const warningLimit = meta.warningLimit ?? 30;
      for (const w of warnings.slice(0, warningLimit)) lines.push(`- [${w.level}] ${w.path} — ${w.message}`);
      if (warnings.length > warningLimit) lines.push(`… and ${warnings.length - warningLimit} more — retrieve with place_inspect section 10.`);
      sections.push({ id: "warnings", title: "Warnings & risks", classification: "Verified", lines, table: null });
    }
  }

  // 11 · Unknowns & limits
  {
    const lines = [];
    const unreadable = scripts.filter((s) => !s.chars && !s.disabled);
    if (unreadable.length) lines.push(`Unknown — ${unreadable.length} script(s) have no readable source (bytecode/compiled or empty); their behavior is not determined: ${joinPaths(unreadable.map((s) => s.path), 3)}`);
    const dynReq = scripts.reduce((n, s) => n + (s.requires || []).filter((r) => r.kind === "dynamic").length, 0);
    if (dynReq) lines.push(`Unknown — ${dynReq} dynamic require() call(s) could not be resolved statically (targets computed at runtime).`);
    const unresolvedReq = scripts.reduce((n, s) => n + (s.requires || []).filter((r) => r.kind !== "dynamic" && r.kind !== "asset-id-or-string" && !r.resolved).length, 0);
    if (unresolvedReq) lines.push(`Unknown — ${unresolvedReq} literal require() target(s) did not resolve to an instance in this file (may be provided by code/Studio at runtime).`);
    const creates = scripts.reduce((n, s) => n + (s.creates || []).length, 0);
    if (creates) lines.push(`Unknown — scripts create ${creates} instance(s) in code; runtime-created content is not in this static tree and its names/parents at runtime are not determined.`);
    const varOps = scripts.reduce((n, s) => n + (s.remoteOps || []).filter((o) => o.via === "variable").length, 0);
    if (varOps) lines.push(`Unknown — ${varOps} remote op(s) use variable (non-literal) names; their targets are not fully determined.`);
    lines.push("Unknown — runtime behavior (live values, timing, DataStore contents, player counts) is not observed by static file inspection" +
      ((index.ui || []).some((u) => u.evidence === "runtime-confirmed") ? " (except items marked runtime-confirmed from a Studio overlay)." : "."));
    sections.push({ id: "unknowns", title: "Unknowns & limits", classification: "Unknown", lines, table: null });
  }

  // 12 · Suggested next reads
  {
    const lines = [];
    const largest = [...scripts].sort((a, b) => (b.lines || 0) - (a.lines || 0)).slice(0, 3);
    for (const s of largest) lines.push(`- place_read ${s.path} — largest script (${s.lines || 0} lines)${s.dataStores && s.dataStores.length ? "; verify DataStore use there" : ""}`);
    const dangling = remotes.filter((r) => /NO server handler|no OnServerInvoke/.test(remoteFlowStatus(r))).slice(0, 2);
    for (const r of dangling) lines.push(`- Verify dangling remote ${r.path} — ${remoteFlowStatus(r)} (place_read the firing/listening scripts, or intel_remote_map ${r.name || r.path})`);
    const warnPaths = [...new Set(warnings.filter((w) => w.level === "error").map((w) => w.path))].slice(0, 2);
    for (const p of warnPaths) lines.push(`- place_read ${p} — has error-level static finding(s) in §10`);
    if (!lines.length) lines.push("- No static gaps found. Next evidence would come from runtime: open in Studio (forge_* tools) or run place_lint.");
    sections.push({ id: "next", title: "Suggested next reads", classification: "Inferred", lines, table: null });
  }

  return {
    kind: "shipdock-inspection-report",
    version: 1,
    sourceLabel: meta.sourceLabel || index.sourceLabel || "",
    format: meta.format || index.format || "unknown",
    decoded: true,
    counts: c,
    sections,
  };
}

// Partial report for a binary that could not be decoded (e.g. ZSTD chunks
// without a decoder): header facts are Verified, everything content-based
// is Unknown with the reason. The report stays useful without pretending
// the file was read.
export function buildPartialReport(inventory, meta = {}) {
  const inv = inventory || {};
  const chunkKinds = new Map();
  for (const ch of inv.chunks || []) chunkKinds.set(ch.name, (chunkKinds.get(ch.name) || 0) + 1);
  const chunksLine = chunkKinds.size
    ? [...chunkKinds.entries()].map(([k, v]) => `${k}×${v}`).join(", ")
    : "Unknown — chunk table unavailable";
  const why = meta.decodeNote || "binary chunks use ZSTD compression and no decoder is available on this machine (Node here has no built-in ZSTD; the optional external `zstd` CLI was not found)";
  const notDecoded = "Unknown — file not decoded at content level";

  const sections = [
    {
      id: "source", title: "Source & format", classification: "Verified",
      lines: [
        `Source: ${meta.sourceLabel || "(unknown)"}`,
        `Format: binary${inv.version ? ` (format version ${inv.version})` : ""} — NOT decoded (${why})`,
        `Header facts: ${inv.instanceCount ?? "?"} instance(s), ${inv.classCount ?? "?"} class id(s)${inv.truncated ? ", chunk table truncated" : ""}`,
        `Chunks: ${chunksLine} · zstd: ${inv.zstdChunks ?? "?"} · lz4: ${inv.lz4Chunks ?? "?"}`,
        "Fixes: install the `zstd` CLI (or set SHIPDOCK_ZSTD_BIN), use a current Node (≥22.15 has built-in ZSTD), re-save as .rbxlx in Studio, or rebuild via Rojo (LZ4).",
      ],
      table: null,
    },
    {
      id: "scale", title: "Scale snapshot", classification: "Verified",
      lines: [
        `Instances (header): ${inv.instanceCount ?? "Unknown"} · scripts/remotes/UI counts: Unknown — require decoding`,
        "Class breakdown: Unknown — header stores class ids, names require chunk decode.",
      ],
      table: null,
    },
  ];
  for (const s of REPORT_SECTIONS.slice(2, 8)) {
    sections.push({ id: s.id, title: s.title, classification: "Unknown", lines: [`${notDecoded}; ${why}.`], table: null });
  }
  sections.push({
    id: "features", title: "Feature evidence matrix", classification: "Unknown",
    lines: [`${notDecoded}; no capability can be classified until the file is decoded. Nothing here is evidence for or against any feature.`],
    table: null,
    matrix: [],
  });
  // features rows: keep the same capability list, all Unknown
  sections[sections.length - 1].table = {
    head: ["Capability", "Classification", "Basis (paths / detection method)"],
    rows: CAPABILITY_NAMES.map((n) => [n, "Unknown", "file not decoded"]),
    aligns: ["left", "left", "left"],
  };
  sections.push({
    id: "warnings", title: "Warnings & risks", classification: "Unknown",
    lines: [`${notDecoded}; static rules need decoded content.`], table: null,
  });
  sections.push({
    id: "unknowns", title: "Unknowns & limits", classification: "Unknown",
    lines: [
      `Unknown — everything below the header: instances, scripts, remotes, UI, services (${why}).`,
      "Unknown — whether this limitation is about the file or the machine: the same file decodes on any machine with a ZSTD decoder.",
    ],
    table: null,
  });
  sections.push({
    id: "next", title: "Suggested next reads", classification: "Inferred",
    lines: [
      "- Make the file decodable (see §1 fixes), then re-run place_inspect for the full 12-section report.",
      "- If the project has Rojo sources, inspect those instead (project_tree/project_read) — they describe the same game in editable form.",
    ],
    table: null,
  });

  return {
    kind: "shipdock-inspection-report",
    version: 1,
    sourceLabel: meta.sourceLabel || "",
    format: "binary",
    decoded: false,
    inventory: inv,
    counts: { instances: inv.instanceCount ?? null, scripts: null, remotes: null },
    sections,
  };
}

const CAPABILITY_NAMES = [
  "Persistence (DataStores)", "Player session handling", "Networking (remotes/bindables)",
  "User interface", "Character rigs (presence)", "AI / enemies", "Story / quests / dialogue",
  "Economy / progression (shop, currency, levels)", "Audio (presence)", "Animation (presence)",
  "Monetization (products/gamepasses)", "Vehicles / seats (presence)", "External HTTP / backend calls",
];

// ------------------------------------------------------------------ rendering

function mdCell(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

function markdownTable(table) {
  const { head, rows } = table;
  const sep = head.map(() => "---");
  return [
    `| ${head.map(mdCell).join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`),
  ].join("\n");
}

function renderSection(sec, num, opts) {
  const head = `## ${num}. ${sec.title}${sec.classification ? ` — ${sec.classification}` : ""}`;
  const parts = [head];
  const boxWidth = opts.tableStyle === "box" ? (opts.width || COLUMNS()) : 0;
  for (const line of sec.lines || []) {
    // Direct-terminal (box) output wraps prose to the same width budget as
    // the tables; Markdown output stays unwrapped (the TUI wraps it).
    if (boxWidth) parts.push(...wrapVisible(line, boxWidth));
    else parts.push(line);
  }
  if (sec.table && sec.table.rows.length) {
    parts.push(opts.tableStyle === "box"
      ? renderTableText({ head: sec.table.head, rows: sec.table.rows, aligns: sec.table.aligns, width: boxWidth || undefined })
      : markdownTable(sec.table));
  }
  return parts.join("\n");
}

/**
 * Render a report as text. tableStyle "markdown" (default) suits tool
 * results — the TUI turns the tables into box drawings. "box" suits direct
 * terminal output. Pass `section` (id or 1-based number) for one section.
 */
export function renderInspectionText(report, opts = {}) {
  const o = { tableStyle: "markdown", width: undefined, ...opts };
  let wanted = null;
  if (opts.section != null) {
    const s = String(opts.section).toLowerCase();
    wanted = REPORT_SECTIONS.findIndex((x) => x.id === s || String(REPORT_SECTIONS.indexOf(x) + 1) === s);
    if (wanted === -1) return `Unknown section "${opts.section}". Sections: ${REPORT_SECTIONS.map((x, i) => `${i + 1}=${x.id}`).join(", ")}`;
  }
  const parts = [];
  if (wanted === null) parts.push(`# Place inspection — ${report.sourceLabel || "(unknown source)"} (${report.format}${report.decoded ? "" : ", not decoded"})`);
  report.sections.forEach((sec, i) => {
    if (wanted !== null && i !== wanted) return;
    parts.push(renderSection(sec, wanted !== null ? wanted + 1 : i + 1, o));
  });
  return parts.join("\n\n");
}
