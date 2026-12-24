// ProfileStore tools (Phase 3, Milestone F): scaffold the pinned vendored
// ProfileStore template into a project, and audit Luau sources for the
// persistence mistakes the template exists to prevent (unguarded Mock,
// direct DataStoreService use bypassing session locking, hardcoded
// credentials, unvalidated Data mutations near remote handlers).
// Scaffold copies are byte-identical to cli/templates/profilestore/;
// the vendored ProfileStore.luau itself is never modified by ShipDock.
import fs from "node:fs";
import path from "node:path";
import { safeJoin } from "../paths.js";
import { fileURLToPath } from "node:url";
import { truncate } from "../util.js";

const TEMPLATE_FILES = [
  "ProfileStore.luau",
  "ProfileService.luau",
  "ProfileBootstrap.server.luau",
  "README.md",
  "UPSTREAM.md",
  "LICENSE",
];

function templateDir() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "templates", "profilestore");
}


export function profileStoreTools({ cwd }) {
  const root = path.resolve(cwd);
  return [
    {
      name: "profile_store_scaffold",
      description:
        "Copy the pinned ProfileStore template (vendored upstream ProfileStore.luau + ShipDock ProfileService glue + bootstrap wiring + README + UPSTREAM pin + LICENSE) into the project, byte-identical. Default destination ServerScriptService/ProfileStore — keep the .luau files as siblings. Refuses to overwrite existing files unless force=true. Approval-gated (writes files). Next steps are printed in the result.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          dest: { type: "string", description: "Destination directory relative to project root (default: ServerScriptService/ProfileStore)" },
          force: { type: "boolean", description: "Overwrite existing files (default false — refuses and lists conflicts)" },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const destRel = String(args.dest || "ServerScriptService/ProfileStore");
        const destAbs = safeJoin(root, destRel);
        const srcDir = templateDir();
        const missing = TEMPLATE_FILES.filter((f) => !fs.existsSync(path.join(srcDir, f)));
        if (missing.length) return `ERROR: template files missing from ShipDock install: ${missing.join(", ")}`;
        const conflicts = TEMPLATE_FILES.filter((f) => fs.existsSync(path.join(destAbs, f)));
        if (conflicts.length && !args.force) {
          return (
            `ERROR: refusing to overwrite ${conflicts.length} existing file(s) in ${destRel} (pass force=true to replace):\n` +
            conflicts.map((f) => `  - ${path.join(destRel, f)}`).join("\n")
          );
        }
        fs.mkdirSync(destAbs, { recursive: true });
        const written = [];
        for (const f of TEMPLATE_FILES) {
          fs.copyFileSync(path.join(srcDir, f), path.join(destAbs, f));
          written.push(f);
        }
        return [
          `Scaffolded ProfileStore template into ${destRel}/ (${written.length} files, byte-identical to the ShipDock pin):`,
          ...written.map((f) => `  - ${path.join(destRel, f)}`),
          "",
          "Next steps:",
          "  1. Move ProfileBootstrap.server.luau into ServerScriptService (keep ProfileStore.luau + ProfileService.luau as its siblings, adjust its require if you nest them).",
          "  2. Edit the bootstrap: Template fields, Prices, Migrate/Validate for your schema.",
          "  3. MockInStudio defaults to ON (Studio testing never writes live keys); live servers always persist.",
          "  4. Wire remote intents per the bootstrap pattern — clients send itemIds/intents only, never amounts.",
          "  5. Run profile_store_audit on the project before shipping.",
        ].join("\n");
      },
    },
    {
      name: "profile_store_audit",
      description:
        "Static audit of Luau sources for profile-persistence hazards: unguarded ProfileStore.Mock outside Studio/spec contexts (high — data silently won't persist), direct DataStoreService use bypassing session locking (medium), hardcoded credential-looking literals (medium), and Data mutations near remote handlers needing review (low). The vendored ProfileStore.luau is skipped. Read-only; findings are lexical (static) with confidence — absence is not proof.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Subdirectory to scan, relative to project root (default: whole project)" },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const base = args.path ? safeJoin(root, String(args.path)) : root;
        if (!fs.existsSync(base)) return `ERROR: no such directory: ${args.path}`;
        const files = [];
        const walkDir = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === ".git" || ent.name === "node_modules") continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walkDir(full);
            else if (/\.(luau|lua)$/.test(ent.name) && files.length < 2000) files.push(full);
          }
        };
        walkDir(base);

        const findings = [];
        let skippedVendored = 0;
        const add = (file, line, severity, confidence, message, snippet) =>
          findings.push({ file, line, severity, confidence, message, snippet: String(snippet || "").trim().slice(0, 140) });

        for (const full of files) {
          const rel = path.relative(root, full).split(path.sep).join("/");
          const text = fs.readFileSync(full, "utf8");
          const baseName = path.basename(full);
          if (baseName === "ProfileStore.luau" && text.slice(0, 4000).includes("MAD STUDIO")) {
            skippedVendored++;
            continue;
          }
          const lines = text.split("\n");
          const isSpec = /(spec|test)/i.test(baseName);
          const hasRemoteHandler = /OnServerInvoke|OnServerEvent/.test(text);
          lines.forEach((lineText, idx) => {
            const trimmed = lineText.trim();
            if (trimmed.startsWith("--") || trimmed === "") return;
            const lineNo = idx + 1;
            // Real Mock SELECTION (assignment or read), not prose mentions.
            if (/\.Mock\s*(=[^=]|\b)/.test(lineText) && /\.Mock\s*(=[^=]|\bor\b|\band\b|,|\)|;|\n)/.test(lineText) && !isSpec) {
              const windowText = lines.slice(Math.max(0, idx - 3), idx + 4).join("\n");
              if (!/IsStudio/.test(windowText)) {
                add(rel, lineNo, "high", "high", "ProfileStore.Mock used without an IsStudio guard nearby — if this ships, data silently will not persist. Restrict Mock to Studio (see templates/profilestore/ProfileService.luau).", lineText);
              }
            }
            if (/GetService\(\s*["']DataStoreService["']\s*\)/.test(lineText) || /:GetDataStore\(/.test(lineText)) {
              add(rel, lineNo, "medium", "high", "Direct DataStoreService use bypasses ProfileStore session locking — prefer ProfileStore/ProfileService.", lineText);
            }
            const cred = lineText.match(/\b(ApiKey|APIKey|SecretKey|Secret|Token|Password)\s*=\s*["']([^"']{8,})["']/);
            if (cred && !/YOUR_|EXAMPLE|PLACEHOLDER|xxxx/i.test(cred[2])) {
              add(rel, lineNo, "medium", "medium", `Possible hardcoded credential assigned to ${cred[1]} — never ship secrets in client-visible code; keep them out of source entirely.`, lineText);
            }
            if (hasRemoteHandler && /\.Data\.\w+\s*=[^=]/.test(lineText)) {
              add(rel, lineNo, "low", "low", "Profile.Data mutated in a file with remote handlers — review: mutations must be server-validated (ProfileService:Update), never assigned from client-sent values.", lineText);
            }
          });
        }

        const sevRank = { high: 0, medium: 1, low: 2 };
        findings.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
        const lines = [
          `ProfileStore audit — scanned ${files.length} Luau file(s)${skippedVendored ? `, skipped ${skippedVendored} vendored ProfileStore.luau` : ""} (static lexical checks; absence of findings is not proof of safety):`,
        ];
        if (!findings.length) {
          lines.push("  (no findings)");
        } else {
          for (const f of findings) lines.push(`  [${f.severity}/${f.confidence}] ${f.file}:${f.line} ${f.message} — "${f.snippet}"`);
        }
        lines.push("", "Template: cli/templates/profilestore (pinned upstream ProfileStore + ProfileService glue). Session locking is not encryption/anti-cheat; Mock only in Studio; clients send intents, never amounts.");
        return truncate(lines.join("\n"), 24000);
      },
    },
  ];
}
