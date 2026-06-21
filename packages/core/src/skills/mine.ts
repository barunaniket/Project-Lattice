/**
 * Skill mining (north-star MVP). Read recent company messages and extract recurring DECISION RULES
 * (procedures) — "when X happens, do Y, escalate to Z" — proposing each as a 'proposed' :Procedure for a
 * human to confirm. Read-only against the world graph. Fail-safe: empty/garbled LLM output proposes
 * nothing. NOTE: on real, noisy chat this prompt will need tuning — the pipeline is connector-agnostic,
 * the elicitation quality is not.
 */

import { withSession } from "../db.js";
import { chatComplete } from "../llm.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";
import { proposeProcedure, type ProcedureInput } from "./procedure.js";

const log = createLogger("skills:mine");

async function sampleMessages(limit: number): Promise<string[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (d:IngestDoc) WHERE d.text IS NOT NULL
       RETURN d.text AS t ORDER BY coalesce(d.created_at, 0) DESC LIMIT ${Math.floor(limit)}`
    );
    return r.records.map((x) => x.get("t") as string).filter(Boolean);
  });
}

const SYSTEM =
  "You read company chat / ticket messages and extract recurring DECISION RULES (operating procedures) — " +
  "'when X happens, do Y, escalate to Z'. Extract ONLY genuine conditional procedures (a trigger plus " +
  "steps), never one-off facts or announcements. For each (max 3) output EXACTLY one line:\n" +
  "PROCEDURE: <short name> | TRIGGER: <the condition> | STEPS: <step; step; step> | ESCALATION: <who/when, or ->\n" +
  "If no procedure is present, reply with exactly: NONE";

/** Pure: parse the LLM's mining output into candidate procedures (max 3). Deterministic + unit-tested. */
export function parseMinedProcedures(out: string): ProcedureInput[] {
  if (!out || /^\s*NONE\s*$/i.test(out.trim())) return [];
  const result: ProcedureInput[] = [];
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => /^PROCEDURE:/i.test(l));
  for (const line of lines.slice(0, 3)) {
    const m = line.match(/PROCEDURE:\s*(.*?)\s*\|\s*TRIGGER:\s*(.*?)\s*\|\s*STEPS:\s*(.*?)\s*\|\s*ESCALATION:\s*(.*)$/i);
    if (!m) continue;
    const [, name, trigger, stepsStr, esc] = m;
    const steps = stepsStr.split(";").map((x) => x.trim()).filter(Boolean);
    if (!name.trim() || !trigger.trim() || steps.length === 0) continue;
    result.push({ name: name.trim(), trigger: trigger.trim(), steps, escalation: esc.trim() === "-" ? "" : esc.trim(), confidence: 0.4 });
  }
  return result;
}

/** One mining sweep. Returns the number of procedures proposed. */
export async function runSkillMining(): Promise<number> {
  const messages = await sampleMessages(config.skillsMiningSampleSize);
  if (messages.length === 0) return 0;

  const out = await chatComplete(
    SYSTEM,
    `MESSAGES:\n${messages.map((m, i) => `[${i + 1}] ${m}`).join("\n")}`,
    { temperature: 0.2, maxTokens: 500 }
  );
  const candidates = parseMinedProcedures(out);
  for (const c of candidates) await proposeProcedure(c);
  log.info("skill mining complete", { proposed: candidates.length });
  return candidates.length;
}
