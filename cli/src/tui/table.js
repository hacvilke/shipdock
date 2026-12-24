// Terminal table renderer — a small, dependency-free layout engine.
//
// Exists because assistant Markdown tables rendered as raw pipes (or
// naively re-bordered) wrap badly and lose alignment. This module does
// real layout: natural column widths measured on *visible* text, widest-
// first shrink-to-fit against the terminal width, word-aware wrapping of
// overflowing cells (ANSI-aware, Unicode-width aware), multi-line cells,
// left/right/center alignment, ellipsis truncation for runaway cells,
// row caps for large datasets, and a stacked key/value fallback when the
// terminal is too narrow for columns at all.
//
// Two emitters over one layout:
//   renderTableSegments() — Array<{text, attr}> lines for the LiveRegion
//   renderTableText()     — ANSI string for plain (piped / command) output
import { ATTR } from "./frame.js";
import { COLUMNS, bold, dim, cyan } from "./ansi.js";

const A = ATTR;
const MIN_COL = 4;

// ---------------------------------------------------------------- width math

export function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, "");
}

function cpWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // combining marks, variation selectors, ZWJ
  if (
    (cp >= 0x300 && cp <= 0x36f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  ) return 0;
  // East Asian Wide/Fullwidth + emoji pictographs render double-width
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

export function visibleWidth(s) {
  let w = 0;
  for (const ch of stripAnsi(String(s))) w += cpWidth(ch.codePointAt(0));
  return w;
}

// Take up to `width` visible columns from the front of `s` (ANSI sequences
// pass through untouched and cost nothing). Always consumes at least the
// first visible char so wrapping loops progress even on absurd widths.
function takeVisible(s, width) {
  const str = String(s);
  let out = "", rest = "", w = 0, i = 0, tookAny = false;
  while (i < str.length) {
    const m = /^\x1b\[[0-9;]*m/.exec(str.slice(i));
    if (m) {
      if (w < width) out += m[0]; else rest += m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(str.codePointAt(i));
    const cw = cpWidth(ch.codePointAt(0));
    if (!tookAny || w + cw <= width) {
      out += ch;
      w += cw;
      tookAny = true;
    } else {
      rest += ch;
    }
    i += ch.length;
  }
  return { text: out, rest };
}

export function sliceVisible(s, width) {
  return takeVisible(s, width).text;
}

// Word-aware wrap on visible width. Overlong words hard-split.
export function wrapVisible(text, width) {
  if (width <= 0) return [""];
  const out = [];
  let rest = String(text);
  while (visibleWidth(rest) > width) {
    const take = takeVisible(rest, width);
    const sp = take.text.lastIndexOf(" ");
    if (sp > 0 && visibleWidth(take.text.slice(0, sp)) >= Math.floor(width * 0.4)) {
      out.push(take.text.slice(0, sp));
      rest = (take.text.slice(sp + 1) + take.rest).replace(/^\s+/, "");
    } else {
      out.push(take.text);
      rest = take.rest.replace(/^\s+/, "");
    }
  }
  out.push(rest);
  return out;
}

function padVisible(s, width, align) {
  const vw = visibleWidth(s);
  if (vw >= width) return sliceVisible(s, width);
  const gap = width - vw;
  if (align === "right") return " ".repeat(gap) + s;
  if (align === "center") {
    const l = Math.floor(gap / 2);
    return " ".repeat(l) + s + " ".repeat(gap - l);
  }
  return s + " ".repeat(gap);
}

// Wrap one cell to `width`, capping lines with an ellipsis on overflow.
function wrapCell(text, width, maxLines) {
  let lines = [];
  for (const sub of String(text ?? "").split("\n")) lines.push(...wrapVisible(sub, width));
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = sliceVisible(lines[maxLines - 1], Math.max(1, width - 1)) + "…";
  }
  return lines.length ? lines : [""];
}

// ---------------------------------------------------------------- layout

/**
 * Layout a table. Returns { widths, lines } where each line is
 * { kind: "top"|"head"|"sep"|"row"|"bottom"|"more"|"text", cellLines?, text? }.
 * `head` may be [] (headerless). `width` defaults to the terminal width.
 */
export function layoutTable({ head = [], rows = [], aligns = [], width = COLUMNS(), maxRows = Infinity, maxCellLines = 4 } = {}) {
  const ncols = Math.max(head.length, ...rows.map((r) => r.length), 0);
  if (!ncols) return { widths: [], lines: [] };
  const norm = (cells) => Array.from({ length: ncols }, (_, i) => String(cells?.[i] ?? ""));
  const headCells = norm(head);
  const shown = rows.slice(0, Math.max(0, maxRows));
  const bodyRows = shown.map(norm);
  const omitted = rows.length - shown.length;
  const W = Math.max(20, width | 0);
  const overhead = 3 * ncols + 1; // "│ " + " " per column + final border

  const nat = new Array(ncols).fill(0);
  const measure = (cells) => cells.forEach((c, i) => {
    for (const sub of c.split("\n")) nat[i] = Math.max(nat[i], visibleWidth(sub));
  });
  if (head.length) measure(headCells);
  bodyRows.forEach(measure);

  const budget = W - overhead;
  let widths = [...nat];
  if (budget >= MIN_COL * ncols) {
    // Widest-first shrink until the natural widths fit the budget.
    while (widths.reduce((a, b) => a + b, 0) > budget) {
      let mi = -1, mv = MIN_COL;
      widths.forEach((w, i) => { if (w > mv) { mv = w; mi = i; } });
      if (mi === -1) break;
      widths[mi]--;
    }
  }
  if (widths.reduce((a, b) => a + b, 0) > budget) {
    return stackedLayout({ headCells, bodyRows, omitted, width: W, maxCellLines });
  }

  const lines = [];
  const mkRow = (cells, kind) => ({
    kind,
    cellLines: cells.map((c, i) => wrapCell(c, widths[i], maxCellLines)),
  });
  lines.push({ kind: "top" });
  if (head.length) {
    lines.push(mkRow(headCells, "head"));
    lines.push({ kind: "sep" });
  }
  for (const r of bodyRows) lines.push(mkRow(r, "row"));
  if (omitted > 0) lines.push({ kind: "more", text: `… and ${omitted} more row${omitted === 1 ? "" : "s"}` });
  lines.push({ kind: "bottom" });
  return { widths, aligns: norm(aligns), lines };
}

// Narrow-terminal fallback: one "Label: value" stack per row. Always fits.
function stackedLayout({ headCells, bodyRows, omitted, width, maxCellLines }) {
  const lines = [];
  bodyRows.forEach((row, ri) => {
    if (ri > 0) lines.push({ kind: "text", text: "" });
    row.forEach((cell, ci) => {
      const label = visibleWidth(headCells[ci] || "") > 0 ? headCells[ci] : `Column ${ci + 1}`;
      const value = cell === "" ? "—" : cell;
      const avail = Math.max(8, width - visibleWidth(`${label}: `));
      const wrapped = wrapCell(value, avail, maxCellLines);
      wrapped.forEach((wl, k) => {
        lines.push({ kind: "text", text: k === 0 ? `${label}: ${wl}` : `${" ".repeat(visibleWidth(label) + 2)}${wl}` });
      });
    });
  });
  if (omitted > 0) lines.push({ kind: "text", text: `… and ${omitted} more row${omitted === 1 ? "" : "s"}` });
  return { widths: [], stacked: true, lines };
}

// ---------------------------------------------------------------- emitters

function pushSeg(line, text, attr) {
  if (!text) return;
  const last = line[line.length - 1];
  if (last && last.attr === attr) last.text += text;
  else line.push({ text, attr });
}

export function tableToSegments(layout) {
  const { widths, lines } = layout;
  const aligns = layout.aligns || [];
  const out = [];
  const borderRow = (l, m, r) => {
    const line = [];
    pushSeg(line, l, A.DIM);
    widths.forEach((w, i) => {
      pushSeg(line, "─".repeat(w + 2), A.DIM);
      pushSeg(line, i === widths.length - 1 ? r : m, A.DIM);
    });
    return line;
  };
  for (const ln of lines) {
    if (ln.kind === "text") {
      out.push(ln.text ? [{ text: ln.text, attr: A.PLAIN }] : []);
      continue;
    }
    if (ln.kind === "top") { out.push(borderRow("┌", "┬", "┐")); continue; }
    if (ln.kind === "sep") { out.push(borderRow("├", "┼", "┤")); continue; }
    if (ln.kind === "bottom") { out.push(borderRow("└", "┴", "┘")); continue; }
    if (ln.kind === "more") { out.push([{ text: ln.text, attr: A.DIM }]); continue; }
    // head / row: one segment line per wrapped subline
    const height = Math.max(1, ...ln.cellLines.map((c) => c.length));
    const cellAttr = ln.kind === "head" ? A.BOLD : A.PLAIN;
    for (let k = 0; k < height; k++) {
      const line = [];
      pushSeg(line, "│", A.DIM);
      ln.cellLines.forEach((cl, ci) => {
        pushSeg(line, " ", A.PLAIN);
        pushSeg(line, padVisible(cl[k] || "", widths[ci], aligns[ci] || "left"), cellAttr);
        pushSeg(line, " │", A.DIM);
      });
      out.push(line);
    }
  }
  return out;
}

const SEG_STYLE = { [A.BOLD]: bold, [A.DIM]: dim, [A.CYAN]: cyan };
function segsToAnsiLocal(segs) {
  return segs.map((s) => (SEG_STYLE[s.attr] ? SEG_STYLE[s.attr](s.text) : s.text)).join("");
}

export function renderTableSegments(opts) {
  return tableToSegments(layoutTable(opts));
}

export function renderTableText(opts) {
  return renderTableSegments(opts).map(segsToAnsiLocal).join("\n");
}

// ------------------------------------------------------- Markdown parsing

export function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") { cur += "|"; i++; }
    else if (ch === "|") { cells.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parse a raw Markdown table block (header, separator, rows...) into
 * { head, rows, aligns }, or null when the lines are not a table.
 * Row collection stops at the first line without a pipe.
 */
export function parseMarkdownTable(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return null;
  const sep = splitRow(lines[1]);
  if (!sep.length || !sep.every((c) => /^:?-+:?$/.test(c))) return null;
  const head = splitRow(lines[0]);
  if (!head.length) return null;
  const aligns = sep.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
  const rows = [];
  for (const l of lines.slice(2)) {
    if (!l.includes("|")) break;
    const cells = splitRow(l);
    while (cells.length < head.length) cells.push("");
    rows.push(cells.slice(0, head.length));
  }
  return { head, rows, aligns };
}
