// Transaction tools — multi-file edits as ONE all-or-nothing unit:
// preview (dryRun) → conflict check → backups → apply → verify → commit,
// with automatic rollback on any failure and a journaled undo path.
//
// Use for any change spanning more than one file (a script in the place +
// a module on disk, several place files, an extract-pack plus a config).
// Single-file writes (place_write_script, project_write) skip backups —
// that is exactly what transactions add. See src/transactions.js.
import fs from "node:fs";
import path from "node:path";
import {
  applyTransaction,
  planTransaction,
  renderPlan,
  renderApplyResult,
  rollbackTransaction,
  recoverTransactions,
  listTransactions,
  loadTransaction,
  renderTransaction,
  renderTransactionList,
  opsFromDescriptors,
} from "../transactions.js";

const OP_SCHEMA = {
  type: "array",
  description:
    "Operations in one transaction. Kinds: write {path, content} — write a text file; place_script {path, instance, source} — replace one script's Source inside a place file; pack {path, workdir, prune?} — pack an extracted workdir into a place file. Optional per-op: description, dependsOn (paths of ops in this same transaction that must apply first).",
  items: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["write", "place_script", "pack"], description: "write | place_script | pack" },
      path: { type: "string", description: "Target file, relative to the project root" },
      content: { type: "string", description: "write: complete new file content" },
      instance: { type: "string", description: "place_script: dotted instance path of the script" },
      source: { type: "string", description: "place_script: complete new Luau source" },
      workdir: { type: "string", description: "pack: extracted workdir path" },
      prune: { type: "boolean", description: "pack: delete place nodes whose extracted file was removed (default false — kept + reported)" },
      description: { type: "string", description: "Short human-readable label for this op" },
      dependsOn: { type: "array", items: { type: "string" }, description: "Paths of ops in this transaction to apply before this one" },
    },
    required: ["kind", "path"],
  },
};

export function transactionTools({ cwd }) {
  const root = path.resolve(cwd);
  return [
    {
      name: "txn_apply",
      description:
        "Apply a batch of related file edits as ONE transaction: plans + previews every op (place files are really built and diffed), refuses duplicate/cyclic ops, checks each target's hash for conflicts (files changed on disk since planning abort everything), backs up every overwritten file to .shipdock/backups/<id>/, applies, re-parses + validates written place files (new warnings vs baseline fail), and rolls ALL files back on any failure. With dryRun:true it only returns the preview — nothing is written, no journal created. Approval-gated. Prefer this over several single place_write_script/project_write calls whenever a change spans multiple files.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short label for the transaction journal" },
          taskId: { type: "string", description: "Optional ShipDock task id this transaction belongs to" },
          dryRun: { type: "boolean", description: "Preview only: plan + diff/verify every op, write nothing (default false)" },
          ops: OP_SCHEMA,
        },
        required: ["ops"],
        additionalProperties: false,
      },
      execute: async (args) => {
        let ops;
        try {
          ops = opsFromDescriptors(root, args.ops);
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
        const opts = { title: args.title || "Agent transaction", taskId: args.taskId || null };
        if (args.dryRun) {
          const planned = await planTransaction(root, ops, opts);
          if (!planned.ok) {
            return `ERROR: transaction plan refused (nothing written):\n${planned.problems.map((p) => `  - ${p}`).join("\n")}`;
          }
          return renderPlan(planned.plan) + "\nRe-run with dryRun:false to apply.";
        }
        const r = await applyTransaction(root, ops, opts);
        return r.ok ? renderApplyResult(r) : `ERROR: ${renderApplyResult(r)}`;
      },
    },
    {
      name: "txn_rollback",
      description:
        "Undo a COMMITTED transaction by id: restore every file from its backup (files created by the transaction are deleted). Refuses files modified since the transaction committed unless force:true. Approval-gated.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Transaction id, e.g. x3 (see txn_list)" },
          force: { type: "boolean", description: "Restore even files that changed after commit (default false)" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const r = rollbackTransaction(root, String(args.id), { force: Boolean(args.force) });
        if (r.ok && r.already) return `Transaction ${args.id} was already rolled back — nothing to do.`;
        if (!r.ok) return `ERROR: rollback of ${args.id} refused:\n${r.problems.map((p) => `  - ${p}`).join("\n")}`;
        return `Rolled back transaction ${args.id}${r.forced ? " (forced over post-commit changes)" : ""}. All files restored from .shipdock/backups/${args.id}/.`;
      },
    },
    {
      name: "txn_recover",
      description:
        "Recover INTERRUPTED transactions: a session that died mid-apply leaves a journal at status 'applying' (see txn_list). Recovery restores every touched file from backup (untouched files detected by hash and skipped) and marks the journal recovered. Without id, recovers all interrupted transactions. Approval-gated (writes files).",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Specific transaction id to recover (default: all interrupted)" },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const reports = recoverTransactions(root, args.id ? String(args.id) : null);
        if (!reports.length) return "No interrupted transactions to recover.";
        const lines = [];
        for (const rep of reports) {
          lines.push(`Recovered ${rep.id}: restored [${rep.restored.join(", ") || "none"}], untouched [${rep.untouched.join(", ") || "none"}]`);
          for (const p of rep.problems) lines.push(`  ! ${p}`);
        }
        return lines.join("\n");
      },
    },
    {
      name: "txn_list",
      description:
        "List ShipDock transactions for this project (.shipdock/transactions/): id, status (applying = interrupted mid-apply — run txn_recover), title, file count. Pass an id to txn_rollback to undo a committed transaction.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => renderTransactionList(root),
    },
    {
      name: "txn_show",
      description: "Show one transaction journal: every file, its backup location, hashes, and any recorded problems.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Transaction id, e.g. x3" } },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const j = loadTransaction(root, String(args.id));
        if (!j) return `ERROR: no such transaction: ${args.id} (see txn_list)`;
        return renderTransaction(j);
      },
    },
  ];
}
