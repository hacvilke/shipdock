// Terminal table renderer: layout engine, Markdown parsing, and streaming
// integration. The bug this guards: assistant Markdown tables used to pass
// through as raw pipes and wrap into unreadable multi-line cells.
import test from "node:test";
import assert from "node:assert/strict";
import {
  layoutTable,
  parseMarkdownTable,
  renderTableText,
  renderTableSegments,
  visibleWidth,
} from "../src/tui/table.js";
import { MarkdownStream } from "../src/tui/markdown.js";
import { ATTR } from "../src/tui/frame.js";

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const linesOf = (txt) => strip(txt).split("\n");

test("table layout: bordered block, alignment, never exceeds width", () => {
  const txt = renderTableText({
    head: ["System", "Scripts", "Owner entity"],
    rows: [
      ["PlayerSystems/HealthAndCombatSystem.server.lua", "12", "Players/PlayerScripts"],
      ["NPC_AI/EnemyServerManager.server.luau", "3", ""],
    ],
    aligns: ["left", "right", "left"],
    width: 80,
  });
  const lines = linesOf(txt);
  assert.match(lines[0], /^┌─+┬─+┬─+┐$/);
  assert.match(lines.at(-1), /^└─+┴─+┴─+┘$/);
  for (const l of lines) assert.ok(visibleWidth(l) <= 80, `line fits: ${l}`);
  // right-aligned numbers end at the border column
  const numLine = lines.find((l) => l.includes("12"));
  assert.match(numLine, /12\s*│/);
  // every row line has the same visible width (aligned borders)
  const rowLines = lines.filter((l) => l.startsWith("│"));
  for (const l of rowLines) assert.equal(visibleWidth(l), visibleWidth(lines[0]));
  assert.ok(lines.some((l) => l.includes("HealthAndCombatSy")), "long cell wrapped, not dropped");
});

test("table layout: fits narrow widths; stacked fallback when columns cannot fit", () => {
  const head = ["A", "B", "C", "D", "E"];
  const rows = [["one", "two", "three", "four", "five"]];
  for (const width of [60, 48]) {
    const txt = renderTableText({ head, rows, width });
    for (const l of linesOf(txt)) assert.ok(visibleWidth(l) <= width, `w=${width}: ${l}`);
  }
  // 5 columns at width 30: budget < MIN_COL*5 → stacked key/value form
  const lay = layoutTable({ head, rows, width: 30 });
  assert.ok(lay.stacked, "stacked fallback engaged");
  const txt = renderTableText({ head, rows, width: 30 });
  assert.match(txt, /A: one/);
  assert.match(txt, /E: five/);
  for (const l of linesOf(txt)) assert.ok(visibleWidth(l) <= 30, `stacked fits: ${l}`);
});

test("table layout: headerless, empty cells, multiline cells, row cap", () => {
  const txt = renderTableText({
    rows: [["a", ""], ["line1\nline2", "x"], ["c", "y"], ["d", "z"]],
    width: 60,
    maxRows: 2,
  });
  const lines = linesOf(txt);
  assert.match(lines[0], /^┌/, "no header separator row needed");
  assert.ok(lines.some((l) => l.includes("line1")) && lines.some((l) => l.includes("line2")), "multiline cell kept");
  assert.match(txt, /… and 2 more rows/);
  assert.ok(!txt.includes("├"), "headerless table has no mid separator");
});

test("table layout: overlong cell lines are capped with ellipsis", () => {
  const long = "word ".repeat(60).trim();
  const txt = renderTableText({ head: ["H"], rows: [[long]], width: 40 });
  assert.match(txt, /…/);
  for (const l of linesOf(txt)) assert.ok(visibleWidth(l) <= 40);
});

test("visible width: ANSI, emoji and CJK measured by cells, not code units", () => {
  assert.equal(visibleWidth("\x1b[31mred\x1b[0m"), 3);
  assert.equal(visibleWidth("🚀"), 2);
  assert.equal(visibleWidth("日本語"), 6);
  assert.equal(visibleWidth("é"), 1); // combining accent adds nothing
  const txt = renderTableText({
    head: ["Thing", "Note"],
    rows: [["🚀 Rocket", "works"], ["日本語 テスト", "wide"]],
    width: 60,
  });
  const lines = linesOf(txt);
  const rowLines = lines.filter((l) => l.startsWith("│"));
  for (const l of rowLines) assert.equal(visibleWidth(l), visibleWidth(lines[0]), `aligned: ${l}`);
});

test("parseMarkdownTable: alignments, ragged rows, escaped pipes, non-tables", () => {
  const p = parseMarkdownTable([
    "| Name | Count | Mid |",
    "|:-----|------:|:---:|",
    "| a \\| b | 3 | x |",
    "| short | 1 |",
    "not a table row",
    "| ignored | 0 | z |",
  ]);
  assert.deepEqual(p.head, ["Name", "Count", "Mid"]);
  assert.deepEqual(p.aligns, ["left", "right", "center"]);
  assert.equal(p.rows[0][0], "a | b");
  assert.deepEqual(p.rows[1], ["short", "1", ""]);
  assert.equal(p.rows.length, 2, "collection stops at first pipe-less line");

  const bare = parseMarkdownTable(["A | B", "--- | ---:", "1 | 2"]);
  assert.deepEqual(bare.head, ["A", "B"]);
  assert.deepEqual(bare.aligns, ["left", "right"]);

  assert.equal(parseMarkdownTable(["| a |", "| no | dashes |"]), null);
  assert.equal(parseMarkdownTable(["just prose"]), null);
  assert.equal(parseMarkdownTable([]), null);
});

test("markdown stream: streamed table renders as one bordered block", () => {
  const m = new MarkdownStream();
  let out = "";
  out += m.push("Summary:\n\n| System | Scripts |\n|---|---:|\n| Health | 12 |\n| AI | 3 |\n");
  out += m.push("\nDone.\n");
  out += m.finish();
  const txt = strip(out);
  assert.match(txt, /┌─+┬─+┐/);
  assert.match(txt, /│ Health\s*│\s+12\s*│/);
  assert.match(txt, /Done\./);
  assert.ok(!txt.includes("|---|"), "raw separator gone");
});

test("markdown stream segment mode: table held back until complete, never partial-raw", () => {
  const m = new MarkdownStream();
  const early = m.pushLines("| A | B |\n|---|---|\n| 1 | 2");
  assert.deepEqual(early, [], "no lines emitted mid-table");
  assert.equal(m.partialLines(), null, "partial row stays hidden while buffering");
  const flushed = m.pushLines("3 |\n\ntail\n");
  const text = flushed.map((l) => l.map((s) => s.text).join("")).join("\n");
  assert.match(text, /┌/);
  assert.match(text, /23/, "row completed across deltas (\"2\" + \"3\" = cell 23)");
  assert.match(text, /tail/);
  assert.ok(!text.includes("|---|"), "no raw pipes from the table itself");
});

test("markdown stream: pipes in prose and tables inside fences are untouched", () => {
  const m = new MarkdownStream();
  let out = strip(m.push("a | b is not a table\nsecond line here\n"));
  out += strip(m.push("```\n| x | y |\n|---|---|\n```\n"));
  out += strip(m.finish());
  assert.ok(out.includes("a | b is not a table"), "prose pipe line passed through");
  assert.ok(out.includes("| x | y |"), "fenced table stays raw code");
  assert.ok(out.includes("|---|---|"), "fenced separator stays raw");
});

test("markdown stream: inline markers stripped inside cells; finish flushes open table", () => {
  const m = new MarkdownStream();
  let out = strip(m.push("| **Name** | `Path` |\n|---|---|\n| `a/b.lua` | **12** |\n"));
  out += strip(m.finish()); // no trailing blank line — table still open
  assert.match(out, /┌/);
  assert.ok(out.includes("a/b.lua"));
  assert.ok(!out.includes("**"), "bold markers stripped in cells");
  assert.ok(!out.includes("`"), "code ticks stripped in cells");
});

test("segment emitter: head row is bold, borders dim (LiveRegion attrs)", () => {
  const segs = renderTableSegments({ head: ["H"], rows: [["x"]], width: 40 });
  const flat = segs.flat();
  assert.ok(flat.some((s) => s.attr === ATTR.BOLD && s.text.includes("H")), "header bold");
  assert.ok(flat.some((s) => s.attr === ATTR.DIM && s.text.includes("┌")), "border dim");
});
