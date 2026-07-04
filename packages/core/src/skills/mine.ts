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
import { setProcedureSteps, type StructuredStep, type ResolveSpec } from "./steps.js";
import { ALLOWED_EDGE_TYPES, ALLOWED_NODE_TYPES } from "../extractor.js";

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
  "Optionally, when the messages clearly name WHO or WHAT a step involves, follow a PROCEDURE line with " +
  "up to 5 structured step lines, EXACTLY:\n" +
  "STEP: <INFORM|HUMAN_ACT|VERIFY> | TEXT: <one instruction, may reference {{var}}> | RESOLVE: <var> = <EDGE_TYPE> <in|out> of <entity label>, or -\n" +
  "RESOLVE binds {{var}} to whoever/whatever currently holds that relation (e.g. " +
  "'owner = RESPONSIBLE_FOR in of Billing Service'). Use RESOLVE only for relations the messages state. " +
  "Never emit AGENT_ACT steps.\n" +
  "If no procedure is present, reply with exactly: NONE";

// The miner may propose only these modes: INFORM/HUMAN_ACT/VERIFY. AGENT_ACT (a step that SENDS
// something on approval) is deliberately un-minable — outbound actions are human-authored only.
const MINABLE_MODES = new Set(["INFORM", "HUMAN_ACT", "VERIFY"]);

/** A mined candidate: the flat procedure plus (optionally) runnable structured steps. */
export type MinedProcedure = ProcedureInput & { structured?: StructuredStep[] };

/**
 * Pure: parse one `RESOLVE: var = EDGE_TYPE in|out of Anchor Label` clause into a whitelisted spec.
 * Anything malformed (or an unknown edge type) returns null — the step survives without the binding.
 */
export function parseResolveClause(raw: string): ResolveSpec | null {
  const s = (raw ?? "").trim();
  if (!s || s === "-") return null;
  const m = s.match(/^(\w+)\s*=\s*([A-Z_]+)\s+(in|out)\s+of\s+(.+?)(?:\s+as\s+([A-Za-z]+))?$/i);
  if (!m) return null;
  const [, varName, edgeType, direction, anchor, returnType] = m;
  const et = edgeType.toUpperCase();
  if (!ALLOWED_EDGE_TYPES.safeParse(et).success) return null;
  if (returnType && !ALLOWED_NODE_TYPES.safeParse(returnType).success) return null;
  return {
    kind: "edge",
    var: varName,
    edgeType: et,
    anchorLabel: anchor.trim(),
    direction: direction.toLowerCase() as "in" | "out",
    ...(returnType ? { returnType } : {}),
  };
}

/**
 * Pure: parse the LLM's mining output into candidate procedures (max 3), each optionally carrying
 * structured `:Step` definitions (D3 v3 — mined procedures become RUNNABLE, not just readable).
 * Deterministic + unit-tested. Fail-safe at every level: a malformed STEP line is skipped, a
 * malformed RESOLVE drops only the binding, an un-minable mode (AGENT_ACT) drops the step.
 */
export function parseMinedProcedures(out: string): MinedProcedure[] {
  if (!out || /^\s*NONE\s*$/i.test(out.trim())) return [];
  const result: MinedProcedure[] = [];
  let current: MinedProcedure | null = null;

  for (const line of out.split("\n").map((l) => l.trim())) {
    if (/^PROCEDURE:/i.test(line)) {
      if (result.length >= 3) break;
      const m = line.match(/PROCEDURE:\s*(.*?)\s*\|\s*TRIGGER:\s*(.*?)\s*\|\s*STEPS:\s*(.*?)\s*\|\s*ESCALATION:\s*(.*)$/i);
      current = null;
      if (!m) continue;
      const [, name, trigger, stepsStr, esc] = m;
      const steps = stepsStr.split(";").map((x) => x.trim()).filter(Boolean);
      if (!name.trim() || !trigger.trim() || steps.length === 0) continue;
      current = { name: name.trim(), trigger: trigger.trim(), steps, escalation: esc.trim() === "-" ? "" : esc.trim(), confidence: 0.4 };
      result.push(current);
      continue;
    }
    if (/^STEP:/i.test(line) && current !== null) {
      const m = line.match(/STEP:\s*(\w+)\s*\|\s*TEXT:\s*(.*?)\s*\|\s*RESOLVE:\s*(.*)$/i);
      if (!m) continue;
      const [, modeRaw, text, resolveRaw] = m;
      const mode = modeRaw.toUpperCase();
      if (!MINABLE_MODES.has(mode) || !text.trim()) continue;
      const structured = current.structured ?? (current.structured = []);
      if (structured.length >= 5) continue;
      const resolve = parseResolveClause(resolveRaw);
      structured.push({
        order: structured.length + 1,
        mode: mode as StructuredStep["mode"],
        text: text.trim(),
        ...(resolve ? { resolve: [resolve] } : {}),
      });
    }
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
    { temperature: 0.2, maxTokens: 800 }
  );
  const candidates = parseMinedProcedures(out);
  let structuredCount = 0;
  for (const c of candidates) {
    await proposeProcedure(c);
    // D3 v3: attach the mined structured steps so the proposal is RUNNABLE the moment a human
    // confirms it. The procedure stays status 'proposed' — steps never make it act on their own.
    if (c.structured && c.structured.length > 0) {
      try {
        await setProcedureSteps(c.name.slice(0, 140), c.structured);
        structuredCount++;
      } catch (err) {
        log.warn("mined structured steps not attached", { name: c.name, err: (err as Error).message });
      }
    }
  }
  log.info("skill mining complete", { proposed: candidates.length, withStructuredSteps: structuredCount });
  return candidates.length;
}
