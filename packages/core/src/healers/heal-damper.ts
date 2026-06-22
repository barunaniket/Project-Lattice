/**
 * Oscillation damper.
 *
 * The new reasoner ↔ belief-revision ↔ ingestion interplay could, in pathological cases, flip the
 * same fact repeatedly (heal it, something re-creates it, heal it again…). This tracks how often a
 * single target_ref is healed within a rolling window; once it crosses a threshold it's FROZEN —
 * healers skip it and it's surfaced for human review instead of being fought over forever.
 *
 * `bumpFlap` runs INSIDE the heal transaction (called from recordHeal), so the flap count is atomic
 * with the heal it counts.
 */

import { ManagedTransaction } from "neo4j-driver";
import { withSession } from "../db.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("heal-damper");

/** Count a heal against its target_ref and freeze the ref if it's flapping. Atomic with the heal. */
export async function bumpFlap(tx: ManagedTransaction, targetRef: string): Promise<void> {
  if (!targetRef) return;
  await tx.run(
    `MERGE (f:FlapState { target_ref: $ref })
     ON CREATE SET f.count = 1, f.window_start = $now, f.frozen = false
     ON MATCH SET
       f.count = CASE WHEN $now - coalesce(f.window_start, 0) > $window THEN 1 ELSE coalesce(f.count, 0) + 1 END,
       f.window_start = CASE WHEN $now - coalesce(f.window_start, 0) > $window THEN $now ELSE coalesce(f.window_start, $now) END
     WITH f
     SET f.frozen = (f.count >= $threshold)`,
    { ref: targetRef, now: Date.now(), window: config.healFlapWindowMs, threshold: config.healFlapThreshold }
  );
}

/** target_refs currently frozen as flapping — healers must skip these (like the revert-lesson loop). */
export async function loadFrozenRefs(): Promise<Set<string>> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(`MATCH (f:FlapState) WHERE f.frozen = true RETURN f.target_ref AS ref`);
      const refs = new Set(r.records.map((x) => x.get("ref") as string));
      if (refs.size > 0) log.info("frozen (flapping) refs skipped this cycle", { count: refs.size });
      return refs;
    });
  } catch {
    return new Set();
  }
}

/** Frozen refs for human review (surfaced by the console / API). */
export async function listFrozenRefs(): Promise<Array<{ targetRef: string; count: number }>> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (f:FlapState) WHERE f.frozen = true RETURN f.target_ref AS ref, coalesce(f.count, 0) AS count ORDER BY count DESC`
    );
    return r.records.map((x) => ({ targetRef: x.get("ref") as string, count: Number(x.get("count")) }));
  });
}

/** Manually unfreeze a ref after a human has reviewed it. */
export async function unfreezeRef(targetRef: string): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (f:FlapState { target_ref: $ref }) SET f.frozen = false, f.count = 0, f.window_start = $now RETURN f.target_ref AS ref`,
      { ref: targetRef, now: Date.now() }
    );
    return r.records.length > 0;
  });
}
