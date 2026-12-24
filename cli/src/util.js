// Shared helpers: SSE parsing, JSON over HTTP, misc. Zero dependencies.
import { randomBytes } from "node:crypto";

// Incremental Server-Sent-Events parser.
// push(chunk) feeds raw text; each complete event invokes onEvent({event, data}).
// `data` is JSON-decoded when possible, else the raw string. [DONE] → data="[DONE]".
export function createSSE(onEvent) {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSSEBlock(raw);
        if (ev) onEvent(ev);
      }
      // guard against unbounded buffer on malformed streams
      if (buf.length > 4 * 1024 * 1024) buf = "";
    },
    end() {
      if (buf.trim()) {
        const ev = parseSSEBlock(buf);
        buf = "";
        if (ev) onEvent(ev);
      }
    },
  };
}

function parseSSEBlock(raw) {
  let event = "message";
  const dataLines = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue; // comment
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!dataLines.length) return null;
  const dataStr = dataLines.join("\n");
  if (dataStr === "[DONE]") return { event, data: "[DONE]", done: true };
  try {
    return { event, data: JSON.parse(dataStr) };
  } catch {
    return { event, data: dataStr };
  }
}

// Parse an entire SSE text blob (used for MCP responses that arrive as a whole body).
export function parseSSEStream(text) {
  const events = [];
  const parser = createSSE((ev) => events.push(ev));
  parser.push(text);
  parser.end();
  return events;
}

export function truncate(s, n) {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + `\n... [truncated ${s.length - n} chars]` : s;
}

// A-12: strip terminal escape/control sequences from untrusted text
// (model output, tool results, provider errors) before it is written
// to the user's terminal. Removes CSI sequences, OSC sequences
// (hyperlinks, clipboard writes, title changes), other ESC sequences,
// and C0/C1/DEL control characters — keeping only \n and \t. Visible
// text is preserved; a sequence split across stream chunks degrades
// to harmless visible characters, never to a live escape.
export function stripTerminalEscapes(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC … terminated or to end-of-chunk
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[()\][0-9A-Za-z]/g, "") // charset/designate sequences
    .replace(/\x1b[@-Z\\-_]/g, "") // single-character ESC sequences
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""); // remaining controls (incl. lone ESC, CR)
}

// Crude but effective HTML → plain text.
export function htmlToText(html) {
  let t = String(html);
  t = t.replace(/<script[\s\S]*?<\/script>/gi, " ");
  t = t.replace(/<style[\s\S]*?<\/style>/gi, " ");
  t = t.replace(/<nav[\s\S]*?<\/nav>/gi, " ");
  t = t.replace(/<footer[\s\S]*?<\/footer>/gi, " ");
  t = t.replace(/<!--[\s\S]*?-->/g, " ");
  t = t.replace(/<br\s*\/?>/gi, "\n");
  t = t.replace(/<\/(p|div|li|h[1-6]|tr|section|article|pre|blockquote)>/gi, "\n");
  t = t.replace(/<[^>]+>/g, " ");
  t = t
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
  t = t.replace(/[ \t]+/g, " ");
  t = t.replace(/\s*\n\s*/g, "\n");
  return t.trim();
}

export function randomToken(bytes = 24) {
  return randomBytes(bytes).toString("hex");
}
