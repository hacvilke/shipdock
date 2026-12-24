// Lightweight streaming Markdown renderer for assistant output.
// Renders line-by-line as lines complete (safe for token streaming), keeps
// code-fence state across deltas, and resets cleanly per assistant segment.
// Deliberately small: headings, bullets, numbered lists, bold, inline code,
// fences, blockquotes, rules, tables. Everything else passes through
// untouched. Tables are buffered until complete, then laid out as one
// block by ./table.js (see _feedLine).
//
// Two output modes:
//   push()/finish()    — ANSI strings (piped / non-TTY path, legacy rendering)
//   pushLines() & co   — styled segment lines (Array<{text, attr}>) for the
//                        LiveRegion, which wraps them to terminal width
//                        itself while preserving per-segment style.
import { bold, dim, cyan, italic } from "./ansi.js";
import { ATTR } from "./frame.js";
import { parseMarkdownTable, renderTableSegments, splitRow } from "./table.js";

const A = ATTR;

// attr → string-mode ANSI helper (respects NO_COLOR / --no-color at call time)
const STRING_STYLE = {
  [A.BOLD]: bold,
  [A.DIM]: dim,
  [A.CYAN]: cyan,
  [A.ITALIC]: italic,
};

export class MarkdownStream {
  constructor({ width = 0 } = {}) {
    this.buf = "";
    this._width = width > 0 ? width : 0; // fixed table width (tests); 0 = terminal COLUMNS()
    this.inFence = false;
    this._pendingHead = null; // pipe line held while we wait for a separator row
    this._tableLines = null;  // raw lines of a confirmed table being buffered
  }

  // --- string mode (piped output) -------------------------------------------

  // Consume a chunk; returns the rendered output for completed lines.
  push(delta) {
    const lines = this.pushLines(delta);
    if (!lines.length) return "";
    return lines.map((segs) => segsToAnsi(segs)).join("\n") + "\n";
  }

  // Flush the incomplete trailing line (at end of an assistant segment).
  finish() {
    const all = this.finishAllLines();
    return all.length ? all.map((segs) => segsToAnsi(segs)).join("\n") + "\n" : "";
  }

  // --- segment mode (LiveRegion) --------------------------------------------

  // Consume a chunk; returns styled lines for every line that COMPLETED in
  // this delta (each line = Array<{text, attr}>). The partial trailing line
  // stays buffered; use partialLines() to render it.
  pushLines(delta) {
    this.buf += String(delta ?? "");
    const out = [];
    let idx;
    while ((idx = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      this._feedLine(line, out);
    }
    return out;
  }

  // Styled segments for the currently buffered (incomplete) line, or null.
  // Null while a table is being buffered: its rows only become visible once
  // laid out as a whole (see _feedLine), never as a growing raw pipe line.
  partialLines() {
    if (this._tableLines || this._pendingHead !== null) return null;
    if (!this.buf.length) return null;
    return this._renderLineSegs(this.buf);
  }

  // Flush everything pending (buffered table and/or trailing partial line)
  // as segment lines. A trailing partial table row joins the buffer first.
  finishAllLines() {
    const out = [];
    if (this._tableLines && this.buf.includes("|")) {
      this._tableLines.push(this.buf);
      this.buf = "";
    }
    if (this._tableLines) this._flushTable(out);
    else if (this._pendingHead !== null) {
      out.push(this._renderLineSegs(this._pendingHead));
      this._pendingHead = null;
    }
    if (this.buf.length) {
      const line = this.buf;
      this.buf = "";
      out.push(this._renderLineSegs(line));
    }
    return out;
  }

  // Flush the incomplete trailing line as segments (or null). Legacy
  // single-line contract; prefer finishAllLines() when a table may be
  // pending (a table flushes as several lines).
  finishLines() {
    const all = this.finishAllLines();
    return all.length ? all[0] : null;
  }

  // --- table handling -------------------------------------------------------
  //
  // A Markdown table can only be laid out once all its rows are known, and
  // the LiveRegion never revises a line it has shown — so table lines are
  // buffered raw here and flushed as one rendered block when the table
  // ends (first non-pipe line, fence, or end of segment).

  _sepAligns(line) {
    const cells = splitRow(line);
    if (!cells.length || !cells.every((c) => /^:?-+:?$/.test(c))) return null;
    return cells;
  }

  _feedLine(line, out) {
    if (/^\s*(```|~~~)/.test(line)) {
      this._flushTable(out);
      out.push(this._renderLineSegs(line));
      return;
    }
    if (this.inFence) {
      out.push(this._renderLineSegs(line));
      return;
    }
    if (this._tableLines) {
      if (line.includes("|")) {
        this._tableLines.push(line);
        return;
      }
      this._flushTable(out);
      // fall through: this line is normal content again
    }
    if (this._pendingHead !== null) {
      if (this._sepAligns(line)) {
        this._tableLines = [this._pendingHead, line];
        this._pendingHead = null;
        return;
      }
      out.push(this._renderLineSegs(this._pendingHead));
      this._pendingHead = null;
      // fall through: this line may itself start a table or be plain
    }
    if (line.includes("|")) {
      this._pendingHead = line;
      return;
    }
    out.push(this._renderLineSegs(line));
  }

  _flushTable(out) {
    if (this._pendingHead !== null) {
      out.push(this._renderLineSegs(this._pendingHead));
      this._pendingHead = null;
    }
    if (!this._tableLines) return;
    const raw = this._tableLines;
    this._tableLines = null;
    const parsed = parseMarkdownTable(raw);
    if (!parsed) {
      for (const l of raw) out.push(this._renderLineSegs(l));
      return;
    }
    const clean = (cells) => cells.map((c) => MarkdownStream._plainCell(c));
    for (const segs of renderTableSegments({
      head: clean(parsed.head),
      rows: parsed.rows.map(clean),
      aligns: parsed.aligns,
      ...(this._width > 0 ? { width: this._width } : {}),
    })) out.push(segs);
  }

  // Tables render cell text plain: strip inline markers (bold/code/links)
  // keeping the visible text the layout engine measures.
  static _plainCell(s) {
    return String(s)
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  }

  // --- shared core ------------------------------------------------------------

  _renderLineSegs(line) {
    if (/^\s*(```|~~~)/.test(line)) {
      this.inFence = !this.inFence;
      return [{ text: "  " + line.trim(), attr: A.DIM }];
    }
    if (this.inFence) {
      return [{ text: "  " + line, attr: A.DIM }];
    }
    return this._renderPlainSegs(line);
  }

  _pushSeg(line, text, attr) {
    if (!text) return;
    const last = line[line.length - 1];
    if (last && last.attr === attr) last.text += text;
    else line.push({ text, attr: attr || 0 });
  }

  _renderPlainSegs(line) {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const out = [];
      for (const seg of this._inlineSegs(h[2])) {
        // heading text is bold by default (raw # markers are never
        // printed); inline code keeps its own style
        this._pushSeg(out, seg.text, seg.attr === A.CYAN ? seg.attr : A.BOLD);
      }
      return out;
    }
    if (/^\s*([-*+])\s+/.test(line)) {
      const out = [{ text: "•  ", attr: A.CYAN }];
      for (const seg of this._inlineSegs(line.replace(/^\s*[-*+]\s+/, ""))) this._pushSeg(out, seg.text, seg.attr);
      return out;
    }
    const num = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (num) {
      const out = [{ text: num[1] + ". ", attr: A.DIM }];
      for (const seg of this._inlineSegs(num[2])) this._pushSeg(out, seg.text, seg.attr);
      return out;
    }
    if (/^\s*>\s?/.test(line)) {
      const out = [{ text: "│ ", attr: A.DIM }];
      for (const seg of this._inlineSegs(line.replace(/^\s*>\s?/, ""))) this._pushSeg(out, seg.text, A.DIM);
      return out;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      return [{ text: "────────────────────────────────", attr: A.DIM }];
    }
    if (!line.trim()) return [];
    return this._inlineSegs(line);
  }

  // Split inline text into plain / code / bold segments.
  _inlineSegs(s) {
    const out = [];
    // tokenize: `code`, **bold**, *italic*, and plain runs
    const re = /(`[^`]+`|\*\*[^*]+?\*\*|\*[^*\n]+?\*)/g;
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) this._pushSeg(out, s.slice(last, m.index), A.PLAIN);
      const tok = m[0];
      if (tok.startsWith("`")) this._pushSeg(out, tok.slice(1, -1), A.CYAN);
      else if (tok.startsWith("**")) this._pushSeg(out, tok.slice(2, -2), A.BOLD);
      else this._pushSeg(out, tok.slice(1, -1), A.ITALIC);
      last = m.index + tok.length;
    }
    if (last < s.length) this._pushSeg(out, s.slice(last), A.PLAIN);
    return out;
  }
}

export function segsToAnsi(segs) {
  let out = "";
  for (const seg of segs || []) {
    const style = STRING_STYLE[seg.attr] || ((t) => t);
    out += style(seg.text);
  }
  return out;
}
