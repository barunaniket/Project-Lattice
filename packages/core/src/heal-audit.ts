/**
 * Heal audit log + reversal.
 *
 * Every healing mutation writes a :HealEvent in the SAME transaction as the change, capturing
 * a `before` snapshot rich enough to undo it. `revertHeal(id)` replays the inverse so no heal is
 * permanently destructive. Combined with soft-delete (tombstoning) in the dedup healer, this
 * guarantees nothing is ever truly lost.
 */

import { randomUUID } from "node:crypto";
import { ManagedTransaction } from "neo4j-driver";
import { withSession } from "./db.js";
import { graphMutationLock } from "./lock.js";
import { bumpFlap } from "./healers/heal-damper.js";
import { createLogger } from "./logger.js";
import type { JudgeVerdict } from "./llm.js";

const log = createLogger("heal-audit");

export type HealKind =
  | "timeline"
  | "dedup"
  | "integrity"
  | "inference"
  | "belief_revision"
  | "contradiction"
  | "contradiction_link"
  | "causal";

/** Snapshot of one edge for restore-on-revert. */
export interface EdgeSnapshot {
  from: string;
  to: string;
  type: string;
  props: Record<string, unknown>;
}

export interface DedupBefore {
  duplicateId: string;
  survivorId: string;
  duplicateNode: Record<string, unknown>;
  inbound: EdgeSnapshot[];
  outbound: EdgeSnapshot[];
}

export interface TimelineBefore {
  source: string;
  target: string;
  type: string;
  document_date: string;
  prevValidTo: unknown;
}

export interface IntegrityBefore {
  action: string;
  edges: EdgeSnapshot[];
}

/** A reasoner inference was created; reverting DELETES the inferred edge it asserted. */
export interface InferenceBefore {
  source: string;
  type: string;
  target: string;
}

/** An edge was retired (belief revision or contradiction); reverting restores its valid_to. */
export interface RetireBefore {
  source: string;
  type: string;
  target: string;
  prevValidTo: unknown;
}

/** A causal link was derived; reverting DELETES the :CAUSES edge it asserted. */
export interface CausalBefore {
  cause: string;
  effect: string;
}

/**
 * A contradiction was LINKED (argumentation layer): a :Contradiction record + :Argument sides + a
 * derived CONTRADICTS marker edge were created. Reverting deletes all three — the underlying facts
 * were never touched.
 */
export interface ContradictionLinkBefore {
  aId: string;
  bId: string;
  contradictionId: string;
}

/**
 * Record a heal event inside an active write transaction. Returns the generated event id,
 * which callers also stamp onto the rows they mutate (so a revert can target exactly them).
 */
export async function recordHeal(
  tx: ManagedTransaction,
  kind: HealKind,
  targetRef: string,
  before: unknown,
  after: unknown,
  reasoning?: JudgeVerdict | null
): Promise<string> {
  const id = "heal_" + randomUUID();
  await tx.run(
    `CREATE (e:HealEvent {
       id: $id, kind: $kind, target_ref: $targetRef, actor: 'WeaverDaemon',
       ts: $ts, before_json: $before, after_json: $after, reasoning_json: $reasoning, reverted: false
     })`,
    {
      id,
      kind,
      targetRef,
      ts: Date.now(),
      before: JSON.stringify(before ?? null),
      after: JSON.stringify(after ?? null),
      reasoning: reasoning ? JSON.stringify(reasoning) : null,
    }
  );
  // Count this heal against its target_ref; the damper freezes a ref that flaps (atomic with the heal).
  await bumpFlap(tx, targetRef);
  return id;
}

export interface HealEventRecord {
  id: string;
  kind: HealKind;
  targetRef: string | null;
  ts: number | null;
  before: unknown;
  after: unknown;
  /** The judge's argument trace (verdict/confidence/reasoning/alternatives), if one was recorded. */
  reasoning: JudgeVerdict | null;
  reverted: boolean;
}

/** Read a heal event by id (null if missing). Includes the full argument trace for /explain. */
export async function getHealEvent(id: string): Promise<HealEventRecord | null> {
  return withSession(async (session) => {
    const res = await session.run(`MATCH (e:HealEvent { id: $id }) RETURN e`, { id });
    if (res.records.length === 0) return null;
    const e = res.records[0].get("e").properties;
    return {
      id: e.id,
      kind: e.kind,
      targetRef: e.target_ref ?? null,
      ts: e.ts != null ? Number(e.ts) : null,
      before: e.before_json ? JSON.parse(e.before_json) : null,
      after: e.after_json ? JSON.parse(e.after_json) : null,
      reasoning: e.reasoning_json ? (JSON.parse(e.reasoning_json) as JudgeVerdict) : null,
      reverted: e.reverted === true,
    };
  });
}

/**
 * Undo a heal. Acquires the graph mutation lock and applies the inverse of the recorded
 * change in a single transaction, then marks the event `reverted`. Idempotent: reverting an
 * already-reverted event is a no-op.
 */
export async function revertHeal(id: string): Promise<boolean> {
  const event = await getHealEvent(id);
  if (event === null) {
    log.warn("revert: heal event not found", { id });
    return false;
  }
  if (event.reverted) {
    log.info("revert: already reverted", { id });
    return false;
  }

  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        switch (event.kind) {
          case "dedup":
            await revertDedup(tx, id, event.before as DedupBefore);
            break;
          case "timeline":
            await revertTimeline(tx, event.before as TimelineBefore);
            break;
          case "integrity":
            await revertIntegrity(tx, event.before as IntegrityBefore);
            break;
          case "inference":
            await revertInference(tx, event.before as InferenceBefore);
            break;
          case "belief_revision":
          case "contradiction":
            await revertRetire(tx, event.before as RetireBefore);
            break;
          case "contradiction_link":
            await revertContradictionLink(tx, event.before as ContradictionLinkBefore);
            break;
          case "causal":
            await revertCausal(tx, event.before as CausalBefore);
            break;
        }
        // Mark reverted AND record a :RevertLesson keyed by the heal's target_ref — a human revert is
        // the system admitting "I got this one wrong", so the healers must never re-apply it (#1).
        await tx.run(
          `MATCH (e:HealEvent { id: $id }) SET e.reverted = true, e.reverted_at = $now
           WITH e WHERE e.target_ref IS NOT NULL
           MERGE (rl:RevertLesson { target_ref: e.target_ref }) SET rl.kind = e.kind, rl.ts = $now`,
          { id, now: Date.now() }
        );
        log.info("heal reverted", { id, kind: event.kind });
        return true;
      })
    )
  );
}

/**
 * Find the most recent heal events that touched a given edge — used to explain why a fact is inferred
 * or retired. Healers write target_ref in two shapes (timeline: `a-[T]->b`; reasoner/contradiction:
 * `a|T|b`), so we match both. Returns newest-first, with the full argument trace.
 */
export async function getHealsForEdge(
  source: string,
  type: string,
  target: string,
  limit = 3
): Promise<HealEventRecord[]> {
  const refs = [`${source}-[${type}]->${target}`, `${source}|${type}|${target}`];
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (e:HealEvent) WHERE e.target_ref IN $refs RETURN e ORDER BY e.ts DESC LIMIT ${Math.floor(limit)}`,
      { refs }
    );
    return res.records.map((r) => {
      const e = r.get("e").properties;
      return {
        id: e.id,
        kind: e.kind,
        targetRef: e.target_ref ?? null,
        ts: e.ts != null ? Number(e.ts) : null,
        before: e.before_json ? JSON.parse(e.before_json) : null,
        after: e.after_json ? JSON.parse(e.after_json) : null,
        reasoning: e.reasoning_json ? (JSON.parse(e.reasoning_json) as JudgeVerdict) : null,
        reverted: e.reverted === true,
      };
    });
  });
}

/** target_refs of heals a human reverted — healers must NOT re-apply these (the correction loop). */
export async function loadRevertedRefs(): Promise<Set<string>> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(`MATCH (rl:RevertLesson) RETURN rl.target_ref AS ref`);
      return new Set(r.records.map((x) => x.get("ref") as string));
    });
  } catch {
    return new Set();
  }
}

/** Restore a tombstoned duplicate node and re-attach its original edges. */
async function revertDedup(tx: ManagedTransaction, eventId: string, before: DedupBefore): Promise<void> {
  // First delete the edges the merge CREATED onto the survivor (stamped consolidated_by_event = this
  // heal's id). Without this the revert leaves BOTH the restored duplicate edge and the leftover survivor
  // edge, so the undo isn't a clean inverse. The stamp is ON CREATE-only, so the survivor's PRE-existing
  // edges (never stamped) are untouched — only edges this merge introduced are removed.
  await tx.run(`MATCH ()-[r:CONNECTION]->() WHERE r.consolidated_by_event = $eventId DELETE r`, { eventId });
  // A Tier-2 merge also wrote a SAME_AS equivalence edge stamped with this heal id — remove it too, so an
  // un-merge is a clean inverse (dedup merges never wrote one, so this is a no-op for them).
  await tx.run(`MATCH ()-[r:SAME_AS]->() WHERE r.resolved_by_event = $eventId DELETE r`, { eventId });
  // Un-tombstone the duplicate.
  await tx.run(
    `MATCH (n:LatticeNode { id: $id })
     SET n.status = 'active', n.merged_into = null, n.tombstoned_at = null`,
    { id: before.duplicateId }
  );
  // Recreate the duplicate's original inbound/outbound edges.
  for (const e of [...before.inbound, ...before.outbound]) {
    await restoreEdge(tx, e);
  }
}

/** Re-open a retired edge by restoring its previous valid_to. */
async function revertTimeline(tx: ManagedTransaction, before: TimelineBefore): Promise<void> {
  await tx.run(
    `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
     WHERE r.document_date = $documentDate
     SET r.valid_to = $prevValidTo`,
    {
      source: before.source,
      target: before.target,
      type: before.type,
      documentDate: before.document_date,
      prevValidTo: before.prevValidTo,
    }
  );
}

/** Restore edges the integrity healer collapsed/removed. */
async function revertIntegrity(tx: ManagedTransaction, before: IntegrityBefore): Promise<void> {
  for (const e of before.edges) {
    await restoreEdge(tx, e);
  }
}

/** Undo an inference: delete the inferred edge the reasoner created. */
async function revertInference(tx: ManagedTransaction, before: InferenceBefore): Promise<void> {
  await tx.run(
    `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
     WHERE coalesce(r.inferred, false) = true
     DELETE r`,
    { source: before.source, type: before.type, target: before.target }
  );
}

/** Undo a causal derivation: delete the :CAUSES edge the causal healer asserted. */
async function revertCausal(tx: ManagedTransaction, before: CausalBefore): Promise<void> {
  await tx.run(
    `MATCH (a:LatticeNode { id: $cause })-[r:CAUSES]->(b:LatticeNode { id: $effect }) DELETE r`,
    { cause: before.cause, effect: before.effect }
  );
}

/** Undo a contradiction link: delete the marker edge, the record, and its arguments. */
async function revertContradictionLink(tx: ManagedTransaction, before: ContradictionLinkBefore): Promise<void> {
  await tx.run(
    `MATCH (a:LatticeNode { id: $aId })-[m:CONNECTION { type: 'CONTRADICTS' }]->(b:LatticeNode { id: $bId })
     WHERE m.contradiction_id = $cid
     DELETE m`,
    { aId: before.aId, bId: before.bId, cid: before.contradictionId }
  );
  await tx.run(
    `MATCH (c:Contradiction { id: $cid })
     OPTIONAL MATCH (c)-[:HAS_ARGUMENT]->(arg:Argument)
     DETACH DELETE c, arg`,
    { cid: before.contradictionId }
  );
}

/** Undo a retirement (belief revision / contradiction): restore the edge's previous valid_to. */
async function revertRetire(tx: ManagedTransaction, before: RetireBefore): Promise<void> {
  await tx.run(
    `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
     SET r.valid_to = $prevValidTo`,
    { source: before.source, type: before.type, target: before.target, prevValidTo: before.prevValidTo }
  );
}

/** MERGE an edge back into place with its recorded properties. */
async function restoreEdge(tx: ManagedTransaction, e: EdgeSnapshot): Promise<void> {
  await tx.run(
    `MERGE (a:LatticeNode { id: $from })
     MERGE (b:LatticeNode { id: $to })
     MERGE (a)-[r:CONNECTION { type: $type }]->(b)
     SET r += $props`,
    { from: e.from, to: e.to, type: e.type, props: e.props }
  );
}
