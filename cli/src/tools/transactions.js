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
    "Ops: write{path,content}; place_script{path,instance,source} (replace a script's Source); pack{path,workdir,prune?}. Optional: description, dependsOn.",
  items: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["write", "place_script", "pack"], description: "write | place_script | pack" },
      path: { type: "string", description: "Target file, relative to the project root" },
      content: { type: "string", description: "write: complete new file content" },
      instance: { type: "string", description: "place_script: dotted instance path of the script" },
      source: { type: "string", description: "place_script: complete new Luau source" },
      workdir: { type: "string", description: "pack: extracted workdir path" },
      prune: { type: "boolean", description: "pack: delete nodes whose file was removed (default false)" },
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
        "Apply related edits as ONE all-or-nothing transaction: plan/preview every op (place files really built+diffed), hash-conflict check, backup (.shipdock/backups/<id>/), apply, re-validate, roll ALL back on failure. dryRun = preview only. Approval-gated. Prefer for multi-file changes.",
      requiresApproval: true,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short label for the transaction journal" },
          taskId: { type: "string", description: "Optional ShipDock task id this transaction belongs to" },
          dryRun: { type: "boolean", description: "Preview only, write nothing (default false)" },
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
        "Undo a committed transaction by id: restore files from backup (created files deleted). Refuses post-commit changes unless force:true. Approval-gated.",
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
        "Recover interrupted transactions (journal status 'applying'; see txn_list): restore touched files from backup, skip untouched (hash-checked), mark recovered. No id = recover all. Approval-gated.",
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
        "List project transactions (.shipdock/transactions/): id, status ('applying' = interrupted — run txn_recover), title, file count.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => renderTransactionList(root),
    },
    {
      name: "txn_show",
      description: "Show one transaction journal: files, backups, hashes, problems.",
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
