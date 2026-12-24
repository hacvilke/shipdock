// Rendering regression suite for the screenshot-reported defects:
// raw Markdown tables (`|---|` separators, uncontrolled widths, overflow),
// raw `###` headings, and tables spanning segment boundaries.
// Covers: widths 60/80/100/120, long cells, many columns, Unicode/emoji,
// ANSI-colored cells, streamed chunk splits at every position, interrupted
// streams, headings/lists/italic/code/rules, TUI non-live output, the
// segment-reset flush, wrapSegments visible-width math, and the
// researched-facts prompt rule. No network; COLUMNS() is stubbed where the
// production default (terminal width) is under test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { MarkdownStream } = await import("../src/tui/markdown.js");
const { visibleWidth, renderTableText } = await import("../src/tui/table.js");
const { wrapSegments, ATTR } = await import("../src/tui/frame.js");
const { TUI } = await import("../src/tui/tui.js");
const { Session } = await import("../src/session.js");

// The screenshot's table, reconstructed (same shape: 4 cols, long cells).
const SAMPLE = `Here's a quick reference table of well-known Roblox developers:

| # | Developer / Studio | Notable Games / Creations | Primary Focus / Style |
|---|---|---|---|
| 1 | Alexnewtron | MeepCity, *Swordburst 2* | Social hang-out worlds, user-generated content, large-scale multiplayer |
| 2 | Asimo3089 & Badcc | Jailbreak, *Murder Mystery 2* | Open-world heist & police gameplay, polished UI, frequent updates |
| 3 | MiniToon | Bee Swarm Simulator, *Pet Simulator X* | Collect-and-upgrade simulators, cute aesthetics, strong community events |

### How to Use This List
- **Research & Inspiration:** Look up any of these developers first.
- **Networking:** Many share tips in streams.

Done.`;

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");

function segText(lines) {
  return lines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
}

// A rendered-table line looks raw if it still carries Markdown pipe syntax:
// a leading pipe, or a `|---|` separator fragment.
function rawPipeLines(text) {
  return text.split("\n").filter((l) => /^\s*\|/.test(l) || /\|---/.test(l));
}

function assertTableLinesFit(text, width, label) {
  for (const line of text.split("\n")) {
    if (!line.includes("│") && !line.includes("┌") && !line.includes("└") && !line.includes("├")) continue;
    assert.ok(visibleWidth(line) <= width, `${label}: table line exceeds ${width} cols (${visibleWidth(line)}): ${line.slice(0, 80)}`);
  }
}

function renderString(input, { width = 0, chunk = 0 } = {}) {
  const md = new MarkdownStream(width ? { width } : {});
  let out = "";
  if (chunk > 0) {
    for (let i = 0; i < input.length; i += chunk) out += md.push(input.slice(i, i + chunk));
  } else {
    out += md.push(input);
  }
  return out + md.finish();
}

test("screenshot table: renders as a bordered table at 60/80/100/120 cols, whole + streamed", () => {
  for (const width of [60, 80, 100, 120]) {
    for (const chunk of [0, 1, 7]) {
      const out = stripAnsi(renderString(SAMPLE, { width, chunk }));
      assert.deepEqual(rawPipeLines(out), [], `width ${width} chunk ${chunk}: no raw pipe lines`);
      assert.ok(out.includes("┌"), `width ${width} chunk ${chunk}: border present`);
      assert.ok(!out.includes("|---|"), `width ${width} chunk ${chunk}: no separator leak`);
      assertTableLinesFit(out, width, `width ${width} chunk ${chunk}`);
      assert.ok(out.includes("Alexnewtron"), "cell content preserved");
      assert.ok(!/^\s*#{1,4}\s/m.test(out), `width ${width}: heading marker not printed raw`);
      assert.ok(out.includes("How to Use This List"), "heading text preserved");
    }
  }
});

test("streamed table: split at EVERY position still renders (no raw pipes)", () => {
  const small = "| A | B |\n|---|---|\n| alpha | beta gamma delta |\n| epsilon | zeta |\n";
  for (let cut = 1; cut < small.length; cut++) {
    const md = new MarkdownStream({ width: 40 });
    const out = stripAnsi(md.push(small.slice(0, cut)) + md.push(small.slice(cut)) + md.finish());
    assert.deepEqual(rawPipeLines(out), [], `split at ${cut} leaked raw pipes`);
    assert.ok(out.includes("┌"), `split at ${cut}: table rendered`);
    assert.ok(out.includes("epsilon"), `split at ${cut}: last row present`);
  }
});

test("interrupted stream: finish() mid-table renders complete rows, no separator leak", () => {
  const md = new MarkdownStream({ width: 60 });
  // Stream dies mid-row (no trailing newline, no closing text).
  const out = stripAnsi(md.push("| A | B |\n|---|---|\n| one | two |\n| three | fo") + md.finish());
  assert.deepEqual(rawPipeLines(out), []);
  assert.ok(!out.includes("|---|"), "separator rows never leak");
  assert.ok(out.includes("one"), "complete rows survive interruption");
});

test("many columns + long cells: fits narrow width via wrap or stacked layout", () => {
  const many = [
    "| ID | Name | Desc | Extra1 | Extra2 | Extra3 | Extra4 | Extra5 |",
    "|---|---|---|---|---|---|---|---|",
    `| 7 | LongNameCorp | ${"word ".repeat(60)} | a | b | c | d | e |`,
  ].join("\n") + "\n";
  for (const width of [60, 80]) {
    const out = stripAnsi(renderString(many, { width }));
    assert.deepEqual(rawPipeLines(out), [], `width ${width}: no raw pipes`);
    assertTableLinesFit(out, width, `many-cols width ${width}`);
    // At squeezed widths the name may wrap across sublines; fragments must survive.
    assert.ok(out.includes("Long") && out.includes("Nam"), `width ${width}: content preserved`);
    assert.ok(out.includes("word"), `width ${width}: long-cell content present`);
  }
  // Direct layout at width 60 with 8 columns must never exceed 60 visible cols.
  const direct = stripAnsi(renderTableText({
    head: ["ID", "Name", "Desc", "E1", "E2", "E3", "E4", "E5"],
    rows: [["7", "LongNameCorp", "word ".repeat(60).trim(), "a", "b", "c", "d", "e"]],
    width: 60,
  }));
  for (const line of direct.split("\n")) {
    assert.ok(visibleWidth(line) <= 60, `direct layout line fits 60: ${line.slice(0, 60)}`);
  }
});

test("unicode + emoji cells: visible width respected at 80 cols", () => {
  const uni = [
    "| Lang | Studio | Notes |",
    "|---|---|---|",
    "| JP | スタジオ | ゲーム開発 🎮🎮🎮 とても楽しい |",
    "| KR | 스튜디오 | 재미있는 게임 🎲 |",
    "| EN | Café ☕ Studio | naïve résumé — “quoted” |",
  ].join("\n") + "\n";
  const out = stripAnsi(renderString(uni, { width: 80 }));
  assert.deepEqual(rawPipeLines(out), []);
  assertTableLinesFit(out, 80, "unicode");
  assert.ok(out.includes("スタジオ") && out.includes("🎮"), "wide chars preserved");
});

test("ANSI-colored cell text: widths measured on visible text, never overflow", () => {
  const colored = "\x1b[1mBoldLongCellValue\x1b[0m";
  const out = renderTableText({
    head: ["A", "B"],
    rows: [[colored, "plain ".repeat(30).trim()]],
    width: 50,
  });
  for (const line of out.split("\n")) {
    assert.ok(visibleWidth(line) <= 50, `ansi line fits 50 visible cols (${visibleWidth(line)}): ${stripAnsi(line).slice(0, 60)}`);
  }
});

test("markdown consistency: H1/H2/H3, lists, bold, italic, code, rule — no raw markers", () => {
  const md = new MarkdownStream({ width: 80 });
  const lines = md.pushLines(
    "# Title\n## Section\n### Subsection\n\n- bullet **bold** and `code`\n1. first *italic*\n\n---\n\nAfter rule.\n"
  );
  const text = segText(lines);
  assert.ok(!/^\s*#{1,4}\s/m.test(text), "no raw heading hashes");
  for (const h of ["Title", "Section", "Subsection"]) assert.ok(text.includes(h), `heading ${h} rendered`);
  assert.ok(text.includes("•"), "bullet glyph rendered");
  assert.ok(text.includes("─"), "horizontal rule rendered");
  const boldSeg = lines.flat().find((s) => s.text === "bold");
  assert.ok(boldSeg && (boldSeg.attr & ATTR.BOLD), "bold segment styled");
  const italSeg = lines.flat().find((s) => s.text === "italic");
  assert.ok(italSeg && (italSeg.attr & ATTR.ITALIC), "italic segment styled (no raw asterisks)");
  assert.ok(!text.includes("*italic*"), "italic markers consumed");
  const codeSeg = lines.flat().find((s) => s.text === "code");
  assert.ok(codeSeg && (codeSeg.attr & ATTR.CYAN), "inline code styled cyan");
});

test("wrapSegments: CJK/emoji measured by visible width, never exceeds width", () => {
  const cjk = wrapSegments([{ text: "これはテストです。これはテストです。", attr: 0 }], 10);
  for (const line of cjk) {
    const w = line.reduce((a, s) => a + visibleWidth(s.text), 0);
    assert.ok(w <= 10, `CJK wrapped line fits 10 (got ${w})`);
  }
  assert.ok(cjk.length > 1, "CJK text actually wrapped");
  const emoji = wrapSegments([{ text: "🎮🎮🎮🎮🎮🎮🎮🎮 go go go go go", attr: 0 }], 12);
  for (const line of emoji) {
    const w = line.reduce((a, s) => a + visibleWidth(s.text), 0);
    assert.ok(w <= 12, `emoji wrapped line fits 12 (got ${w})`);
  }
});

function fakeOut() {
  return { writes: [], write(s) { this.writes.push(String(s)); }, text() { return this.writes.join(""); } };
}

test("TUI non-live: screenshot content renders bordered table, no raw pipes (80 cols)", async (t) => {
  Object.defineProperty(process.stdout, "columns", { configurable: true, get: () => 80 });
  t.after(() => { delete process.stdout.columns; });
  const out = fakeOut();
  const ui = new TUI({ tools: [] }, { out, live: false });
  for (let i = 0; i < SAMPLE.length; i += 13) ui.onText(SAMPLE.slice(i, i + 13));
  ui.onAssistantDone();
  const text = stripAnsi(out.text());
  assert.deepEqual(rawPipeLines(text), [], "no raw pipe lines in TUI output");
  assert.ok(!text.includes("|---|"), "no separator leak in TUI output");
  assert.ok(text.includes("┌"), "bordered table in TUI output");
  assertTableLinesFit(text, 80, "TUI non-live");
  assert.ok(!/^\s*###\s/m.test(text), "no raw heading hashes in TUI output");
});

test("TUI segment reset flushes a buffered partial table instead of discarding it", async (t) => {
  Object.defineProperty(process.stdout, "columns", { configurable: true, get: () => 80 });
  t.after(() => { delete process.stdout.columns; });
  const out = fakeOut();
  const ui = new TUI({ tools: [] }, { out, live: false });
  // Table starts streaming, then a tool call interrupts the segment.
  ui.onText("Intro:\n\n| A | B |\n|---|---|\n| one | two |\n| three | fo");
  ui.onToolStart({ name: "forge_read" }, { path: "Workspace" });
  const soFar = stripAnsi(out.text());
  assert.ok(soFar.includes("┌"), "partial table flushed as rendered border on segment reset");
  assert.deepEqual(rawPipeLines(soFar), [], "no raw pipes from the discarded-buffer path");
  assert.ok(!soFar.includes("|---|"), "no separator leak on flush");
});

test("session prompt: researched-facts discipline present (Unverified + sources)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-rgr-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  const ui = {
    onText() {}, onInfo() {}, onWarn() {}, onStatus() {},
    onToolStart() {}, onToolEnd() {}, onAssistantDone() {}, promptApproval: async () => true,
  };
  const s = new Session({ cfg: { provider: "groq", model: "openai/gpt-oss-120b" }, cwd: dir, bridgeServer: null, luauAnalyzePath: null, ui });
  await s.init();
  const prompt = s.systemPrompt();
  assert.ok(prompt.includes("Researched facts"), "rule present");
  assert.ok(prompt.includes("Unverified"), "uncertain entries must be marked");
  assert.ok(/never invent (achievements|ownership)/i.test(prompt), "no invented attributions");
  assert.ok(/cite web sources when used/i.test(prompt), "web-informed answers must cite sources");
});
