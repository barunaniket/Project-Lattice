/**
 * CLI for the skills layer (north-star MVP).
 *
 *   npm run howto -- "how do I handle a refund over $10k?"   # execute: resolve a procedure vs the graph
 *   npm run howto -- --mine                                  # mine procedures from messages, then list
 *   npm run howto -- --list [--status proposed]              # list procedures
 *   npm run howto -- --confirm "<name>"                      # a human confirms a proposed procedure
 *   npm run howto -- --retire "<name>"
 */

import "dotenv/config";
import { answerHowTo } from "./skills/howto.js";
import { listProcedures, setProcedureStatus, type ProcedureStatus } from "./skills/procedure.js";
import { runSkillMining } from "./skills/mine.js";
import { closeDriver } from "./db.js";

function flag(name: string): string | undefined {
  const a = process.argv.slice(2);
  const i = a.indexOf(`--${name}`);
  return i >= 0 ? a[i + 1] : undefined;
}
const has = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

async function printList(): Promise<void> {
  const status = flag("status") as ProcedureStatus | undefined;
  const procs = await listProcedures(status);
  if (procs.length === 0) {
    console.log("(no procedures)");
    return;
  }
  for (const p of procs) {
    console.log(`\n[${p.status}] ${p.name}  (conf ${Math.round(p.confidence * 100)}%)`);
    console.log(`  WHEN: ${p.trigger}`);
    console.log(`  STEPS: ${p.steps.join(" → ")}`);
    if (p.escalation) console.log(`  ESCALATE: ${p.escalation}`);
  }
}

async function main(): Promise<void> {
  const confirm = flag("confirm");
  const retire = flag("retire");

  if (confirm || retire) {
    const ok = await setProcedureStatus((confirm ?? retire) as string, confirm ? "confirmed" : "retired");
    console.log(ok ? `ok: ${confirm ?? retire} -> ${confirm ? "confirmed" : "retired"}` : "not found");
    await closeDriver();
    process.exit(ok ? 0 : 1);
  }

  if (has("mine")) {
    process.stderr.write("[skills] mining procedures from messages...\n");
    const n = await runSkillMining();
    process.stderr.write(`[skills] proposed ${n} procedure(s)\n`);
    await printList();
    await closeDriver();
    process.exit(0);
  }

  if (has("list")) {
    await printList();
    await closeDriver();
    process.exit(0);
  }

  const question = process.argv.slice(2).filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!question) {
    console.error('usage: npm run howto -- "<question>" | --mine | --list | --confirm "<name>" | --retire "<name>"');
    await closeDriver();
    process.exit(1);
  }
  const r = await answerHowTo(question);
  console.log(`\nQ: ${question}\n`);
  console.log(r.answer);
  if (r.procedures.length) console.log(`\n(confirmed procedures consulted: ${r.procedures.join(", ")})`);
  await closeDriver();
  process.exit(0);
}

main().catch(async (err) => {
  console.error("howto failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
