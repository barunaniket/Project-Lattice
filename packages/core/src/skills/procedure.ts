/**
 * Skills layer (north-star MVP) — the :Procedure store.
 *
 * A Procedure is EXECUTABLE, conditional company knowledge — "when a refund > $10k comes in, loop in the
 * account manager before approving" (trigger -> steps -> escalation) — distinct from a declarative fact.
 * It sits ON TOP of the fact graph and resolves against it at EXECUTION time ("the account manager" ->
 * who that actually is, right now). Its own :Procedure label, flowing through propose -> confirm (human)
 * -> execute, kept fresh via last_confirmed. Read-only against the world graph (writes only :Procedure).
 */

import { randomUUID } from "node:crypto";
import { withSession } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger("skills:procedure");

export type ProcedureStatus = "proposed" | "confirmed" | "retired";

export interface Procedure {
  id: string;
  name: string;
  trigger: string;
  steps: string[];
  escalation: string;
  status: ProcedureStatus;
  confidence: number;
  sourceRef: string | null;
  lastConfirmed: number | null;
  updatedAt: number;
}

export interface ProcedureInput {
  name: string;
  trigger: string;
  steps: string[];
  escalation?: string;
  sourceRef?: string | null;
  confidence?: number;
}

/** Propose a candidate procedure (status 'proposed'). MERGE on name so re-mining refreshes, not dupes. */
export async function proposeProcedure(p: ProcedureInput): Promise<void> {
  if (!p.name || !p.trigger || p.steps.length === 0) return;
  try {
    await withSession((s) =>
      s.run(
        `MERGE (pr:Procedure { name: $name })
         ON CREATE SET pr.id = $id, pr.status = 'proposed', pr.created_at = $now
         SET pr.trigger = $trigger, pr.steps = $steps, pr.escalation = $esc,
             pr.source_ref = $ref, pr.confidence = $conf, pr.updated_at = $now`,
        {
          name: p.name.slice(0, 140),
          id: randomUUID(),
          trigger: p.trigger,
          steps: p.steps,
          esc: p.escalation ?? "",
          ref: p.sourceRef ?? null,
          conf: p.confidence ?? 0.4,
          now: Date.now(),
        }
      )
    );
  } catch (err) {
    log.warn("proposeProcedure failed", { name: p.name, err: (err as Error).message });
  }
}

function rowToProcedure(n: Record<string, unknown>): Procedure {
  return {
    id: (n.id as string) ?? "",
    name: (n.name as string) ?? "",
    trigger: (n.trigger as string) ?? "",
    steps: (n.steps as string[]) ?? [],
    escalation: (n.escalation as string) ?? "",
    status: ((n.status as string) ?? "proposed") as ProcedureStatus,
    confidence: n.confidence != null ? Number(n.confidence) : 0,
    sourceRef: (n.source_ref as string) ?? null,
    lastConfirmed: n.last_confirmed != null ? Number(n.last_confirmed) : null,
    updatedAt: Number(n.updated_at ?? 0),
  };
}

/** Fetch a single procedure by name (the executor's entry lookup). Null if absent. */
export async function getProcedure(name: string): Promise<Procedure | null> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (pr:Procedure { name: $name }) RETURN pr LIMIT 1`, { name });
    return r.records.length ? rowToProcedure(r.records[0].get("pr").properties) : null;
  });
}

export async function listProcedures(status?: ProcedureStatus): Promise<Procedure[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (pr:Procedure) ${status ? "WHERE pr.status = $status" : ""} RETURN pr ORDER BY pr.updated_at DESC`,
      { status }
    );
    return r.records.map((x) => rowToProcedure(x.get("pr").properties));
  });
}

/**
 * Record a human decision. Confirming stamps last_confirmed (freshness) and bumps confidence — a
 * human-confirmed procedure is trusted; one nobody confirms decays toward stale.
 */
export async function setProcedureStatus(name: string, status: ProcedureStatus): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (pr:Procedure { name: $name })
       SET pr.status = $status, pr.updated_at = $now,
           pr.last_confirmed = CASE WHEN $status = 'confirmed' THEN $now ELSE pr.last_confirmed END,
           pr.confidence = CASE WHEN $status = 'confirmed' THEN 0.9 ELSE pr.confidence END
       RETURN pr.name AS n`,
      { name, status, now: Date.now() }
    );
    return r.records.length > 0;
  });
}

export async function procedureCount(): Promise<number> {
  try {
    return await withSession(async (s) => {
      const r = await s.run("MATCH (pr:Procedure) RETURN count(pr) AS n");
      return Number(r.records[0]?.get("n") ?? 0);
    });
  } catch {
    return 0;
  }
}

export async function resetProcedures(): Promise<void> {
  try {
    await withSession((s) => s.run("MATCH (pr:Procedure) DETACH DELETE pr"));
  } catch (err) {
    log.warn("resetProcedures skipped", { err: (err as Error).message });
  }
}
