// Project tools: work on the Rojo project on disk (the Claude-Code-style
// "agent edits your project files" workflow). cwd-scoped, with path guards.
import fs from "node:fs";
import path from "node:path";
import { safeJoin, isWithinRoot } from "../paths.js";
import { writeFileAtomicSync } from "../atomic.js";
import { execFile } from "node:child_process";
import { truncate } from "../util.js";

const IGNORED = new Set([
  "node_modules", ".git", "dist", "build", ".rojo", "coverage", ".venv", "out", "target", "__pycache__", ".next",
]);


function listTree(root, dir = "", depth = 0, maxDepth = 4, acc = [], cap = { n: 0 }) {
  if (depth > maxDepth || cap.n > 500) return acc;
  const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter((e) => !IGNORED.has(e.name) && !e.name.startsWith(".rojo"))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  for (const e of entries) {
    if (cap.n++ > 500) {
      acc.push(`${"  ".repeat(depth)}… (truncated)`);
      return acc;
    }
    acc.push(`${"  ".repeat(depth)}${e.name}${e.isDirectory() ? "/" : ""}`);
    if (e.isDirectory()) listTree(root, path.join(dir, e.name), depth + 1, maxDepth, acc, cap);
  }
  return acc;
}

export function projectTools({ cwd, luauAnalyzePath }) {
  const root = path.resolve(cwd);
  return [
    {
      name: "project_tree",
      description: `List the Rojo project tree on disk (root: ${root}). Use before reading or editing files.`,
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Subdirectory. Default: project root." },
          max_depth: { type: "integer", description: "1-8. Default 4." },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const dir = args.dir ? safeJoin(root, args.dir) : root;
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`not a directory: ${args.dir}`);
        return listTree(root, dir === root ? "" : path.relative(root, dir), 0, Math.min(Math.max(1, Number(args.max_depth) || 4), 8)).join("\n");
      },
    },
    {
      name: "project_read",
      description: "Read a file from the project (relative path).",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const abs = safeJoin(root, args.path);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`no such file: ${args.path}`);
        const src = fs.readFileSync(abs, "utf8");
        return truncate(`-- ${args.path} (${src.length} chars)\n${src}`, 24000);
      },
    },
    {
      name: "project_write",
      description:
        "Write (create or overwrite) a file in the project. ALWAYS send the complete new file content, never partial edits.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      requiresApproval: true,
      execute: async (args) => {
        const abs = safeJoin(root, args.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        writeFileAtomicSync(abs, String(args.content)); // A-03 atomic
        return `Wrote ${String(args.content).length} chars to ${args.path}`;
      },
    },
    {
      name: "project_edit",
      description:
        "Replace an exact text match in a file (first occurrence). Safer than project_write for small changes; old_text must match exactly (whitespace included).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
      requiresApproval: true,
      execute: async (args) => {
        const abs = safeJoin(root, args.path);
        const src = fs.readFileSync(abs, "utf8");
        const idx = src.indexOf(args.old_text);
        if (idx === -1) throw new Error("old_text not found — read the file and retry with the exact text");
        if (src.indexOf(args.old_text, idx + 1) !== -1) {
          throw new Error("old_text is not unique in the file — include more surrounding context");
        }
        writeFileAtomicSync(abs, src.slice(0, idx) + args.new_text + src.slice(idx + args.old_text.length));
        return `Edited ${args.path}`;
      },
    },
    {
      name: "project_search",
      description: "Grep the project files (case-insensitive fixed-string search). Returns file:line matches.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Fixed string to search for" },
          glob: { type: "string", description: "Only search files whose name contains this, e.g. 'lua'" },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const needle = String(args.pattern).toLowerCase();
        const matches = [];
        const cap = 100;
        const walk = (dir) => {
          if (matches.length >= cap) return;
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (matches.length >= cap) return;
            if (IGNORED.has(e.name) || e.name.startsWith(".")) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else {
              // Symlinked files: Dirent reports them as neither file nor
              // directory, and readFileSync would follow the link outside
              // the project (A-01 residual via directory walks).
              if (!isWithinRoot(root, p)) continue;
              if (args.glob && !e.name.toLowerCase().includes(args.glob.toLowerCase())) continue;
              if (p.length > 300 || !/\.(lua|md|json|txt|rbxl)$/.test(e.name)) continue;
              try {
                const lines = fs.readFileSync(p, "utf8").split("\n");
                for (let i = 0; i < lines.length; i++) {
                  if (matches.length >= cap) return;
                  if (lines[i].toLowerCase().includes(needle)) {
                    matches.push(`${path.relative(root, p)}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
                  }
                }
              } catch {
                /* skip unreadable */
              }
            }
          }
        };
        walk(root);
        return matches.length ? matches.join("\n") : `No matches for '${args.pattern}'.`;
      },
    },
    {
      name: "project_run",
      description:
        "Run a command in the project root (e.g. 'rojo build -o dist/ShipDock.rbxm', 'node --test test/', 'luau-analyze src/…'). 60s timeout. Use for builds and checks, not long-running servers.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string", description: "Shell command to run" } },
        required: ["command"],
        additionalProperties: false,
      },
      requiresApproval: true,
      execute: async (args, ctx) => {
        const { code, out } = await runShell(String(args.command), root, 60000, ctx?.signal);
        const status = code === 0 ? "OK" : `exit ${code}`;
        return `[${args.command}]\n${status}\n${truncate(out, 8000)}`;
      },
    },
    luauAnalyzePath
      ? {
          name: "luau_analyze",
          description: `Run the official Luau static analyzer on a project file (catches syntax + type errors). Path relative to project root.`,
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
            additionalProperties: false,
          },
          execute: async (args, ctx) => {
            const abs = safeJoin(root, args.path);
            if (!fs.existsSync(abs)) throw new Error(`no such file: ${args.path}`);
            const { code, out } = await runFile(luauAnalyzePath, [abs], root, 30000, ctx?.signal);
            return code === 0 ? "No analyzer issues found." : truncate(out, 6000);
          },
        }
      : null,
  ].filter(Boolean);
}

// B-09: shared exec wrapper that actually stops the work when aborted
// or timed out. The child runs in its own process group (detached) so
// termination reaches grandchildren too (`sh -c "sleep 5 && touch x"` —
// killing only sh would orphan the sleep and still land the touch).
// SIGTERM first, SIGKILL after a grace window; both time-out and the
// caller's AbortSignal funnel through the same terminate path.
function killTree(child, signal) {
  if (!child) return;
  if (child.pid != null) {
    try { process.kill(-child.pid, signal); return; } catch { /* fall through */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

function execWithSignal(file, argv, { cwd, timeoutMs = 0, maxBuffer = 8 * 1024 * 1024 }, signal) {
  return new Promise((resolve) => {
    const child = execFile(file, argv, { cwd, maxBuffer, detached: true }, (err, stdout, stderr) => {
      cleanup();
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, out: [stdout, stderr].filter(Boolean).join("\n") || "(no output)" });
    });
    let timer = null;
    let grace = null;
    const terminate = () => {
      killTree(child, "SIGTERM");
      grace = setTimeout(() => killTree(child, "SIGKILL"), 400);
      grace.unref?.();
    };
    const onAbort = () => terminate();
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(terminate, timeoutMs);
      timer.unref?.();
    }
    if (signal) {
      if (signal.aborted) terminate();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

// argv execution WITHOUT a shell (A-02): the file path is passed as a
// single argv entry, so crafted filenames (quotes, $(), backticks) can
// never break out into shell injection. Used by luau_analyze only —
// project_run intentionally runs a user command through the shell.
function runFile(file, argv, cwd, timeoutMs, signal) {
  return execWithSignal(file, argv, { cwd, timeoutMs }, signal);
}

function runShell(command, cwd, timeoutMs, signal) {
  return execWithSignal("/bin/sh", ["-c", command], { cwd, timeoutMs }, signal);
}
