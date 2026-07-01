/**
 * Argumentation layer (§2.2) — contradictions as first-class, linked knowledge (powers D5).
 *
 * The contradiction healer used to always RESOLVE a confirmed conflict by retiring the weaker fact.
 * Many real conflicts are legitimate disagreements (Eng says REST, Platform says gRPC) — retiring one
 * side loses information. The new default is LINK-AND-FLAG: a confirmed conflict whose sides have
 * similar authority becomes an open `:Contradiction` record with one `:Argument` per side, plus a
 * derived `CONTRADICTS` marker edge between the two entities so the disagreement is visible on the
 * canvas. Retirement still happens when one side clearly outranks the other (authority gap >=
 * `contradictionRetireAuthorityGap`), and a human (or a later supersession) settles linked ones.
 *
 * Two kinds of record:
 *   - 'reciprocal' — healer-detected (X OVERRIDES Y and Y OVERRIDES X), judge-confirmed, audited as a
 *     `contradiction_link` :HealEvent (reversible: revert deletes the marker edge + the record).
 *   - 'stated'     — the source text itself declared a disagreement (an extracted CONTRADICTS edge);
 *     no judge needed, we just materialize a record for it (bookkeeping, like the memo nodes).
 *
 * Resolution ('a' | 'b' | 'coexist') is atomic, audited (a retirement writes a normal 'contradiction'
 * heal with the existing RetireBefore revert path), and memoizes 'coexist' as :CoexistEdgePair so the
 * healer never re-judges the pair.
 */

import { randomUUID } from "node:crypto";
import { withSession } from "./db.js";
import { graphMutationLock } from "./lock.js";
import { edgeKey } from "./database.js";
import { recordHeal, type RetireBefore, type ContradictionLinkBefore } from "./heal-audit.js";
import { markNodesDirty } from "./healers/heal-scope.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";
import type { JudgeVerdict } from "./llm.js";

const log = createLogger("contradictions");

export type ContradictionStatus = "open" | "resolved";
export type ContradictionKind = "reciprocal" | "stated";
/** 'a'/'b' = that side wins (the other is retired); 'coexist' = both stand; 'superseded' = settled itself. */
export type ContradictionResolution = "a" | "b" | "coexist" | "superseded";

export interface ContradictionArgument {
  side: "a" | "b";
  /** The fact this side asserts, in the same shape the judge saw. */
  position: string;
  /** The side's stated context (the edge description). */
  reasoning: string | null;
  authority: number | null;
  documentDate: string | null;
  edgeRef: string | null;
}

export interface ContradictionRecord {
  id: string;
  kind: ContradictionKind;
  status: ContradictionStatus;
  edgeType: string;
  aId: string;
  aLabel: string;
  bId: string;
  bLabel: string;
  createdAt: number;
  resolvedAt: number | null;
  resolution: ContradictionResolution | null;
  resolvedBy: string | null;
  /** The judge trace that confirmed the conflict (null for 'stated' — the source declared it). */
  reasoning: JudgeVerdict | null;
  arguments: ContradictionArgument[];
}

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/** Memo key for a reciprocal pair, order-independent — MUST match the healer's :CoexistEdgePair keys. */
export function contradictionPairKey(aId: string, type: string, bId: string): string {
  return [edgeKey(aId, type, bId), edgeKey(bId, type, aId)].sort().join("::");
}

/**
 * Decide what a confirmed conflict becomes: 'retire' when one side clearly outranks the other
 * (best-source-wins is trustworthy), 'link' when authorities are close (a legitimate disagreement —
 * keep both, flag it). Unknown authority counts as the 0.5 midpoint. Pure — unit-testable.
 */
export function contradictionAction(authA: number | null, authB: number | null): "retire" | "link" {
  if (!config.contradictionLinkEnabled) return "retire";
  const gap = Math.abs((authA ?? 0.5) - (authB ?? 0.5));
  return gap >= config.contradictionRetireAuthorityGap ? "retire" : "link";
}

export interface LinkContradictionInput {
  aId: string;
  aLabel: string;
  bId: string;
  bLabel: string;
  type: string;
  /** Side a's fact text + context (the a->b edge). */
  positionA: string;
  reasoningA: string | null;
  authorityA: number | null;
  dateA: string | null;
  /** Side b's fact text + context (the b->a edge). */
  positionB: string;
  reasoningB: string | null;
  authorityB: number | null;
  dateB: string | null;
  /** The judge trace that confirmed the conflict. */
  trace: JudgeVerdict;
}

/**
 * Link-and-flag a judge-confirmed reciprocal conflict: create the :Contradiction record, one
 * :Argument per side, and a derived CONTRADICTS marker edge — atomically, audited as a
 * 'contradiction_link' :HealEvent (reversible). Fail-safe: if either underlying edge is no longer
 * active, or an open record already exists for the pair, nothing is written (returns null).
 */
export async function linkContradiction(input: LinkContradictionInput): Promise<string | null> {
  const cid = "contra_" + randomUUID();
  const pairKey = contradictionPairKey(input.aId, input.type, input.bId);
  const refA = edgeKey(input.aId, input.type, input.bId);
  const refB = edgeKey(input.bId, input.type, input.aId);
  const markerRef = edgeKey(input.aId, "CONTRADICTS", input.bId);
  const created = await graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const res = await tx.run(
          `
          MATCH (a:LatticeNode { id: $aId })-[r1:CONNECTION { type: $type }]->(b:LatticeNode { id: $bId }),
                (b)-[r2:CONNECTION { type: $type }]->(a)
          WHERE r1.valid_to = $inf AND r2.valid_to = $inf
          OPTIONAL MATCH (existing:Contradiction { pair_key: $pairKey, status: 'open' })
          WITH a, b WHERE existing IS NULL
          CREATE (c:Contradiction {
            id: $cid, kind: 'reciprocal', status: 'open', pair_key: $pairKey, edge_type: $type,
            a_id: $aId, a_label: $aLabel, b_id: $bId, b_label: $bLabel,
            created_at: $now, resolved_at: null, resolution: null, resolved_by: null,
            reasoning_json: $reasoning
          })
          CREATE (c)-[:HAS_ARGUMENT]->(:Argument {
            side: 'a', position: $posA, reasoning: $reasonA, authority: $authA,
            document_date: $dateA, edge_ref: $refA })
          CREATE (c)-[:HAS_ARGUMENT]->(:Argument {
            side: 'b', position: $posB, reasoning: $reasonB, authority: $authB,
            document_date: $dateB, edge_ref: $refB })
          CREATE (a)-[m:CONNECTION]->(b)
          SET m.type = 'CONTRADICTS', m.description = $markerDesc,
              m.document_date = $today, m.doc_ts = $now, m.valid_from = $today, m.valid_to = $inf,
              m.inferred = true, m.inference_type = 'contradiction', m.contradiction_id = $cid
          RETURN c.id AS id
          `,
          {
            aId: input.aId,
            bId: input.bId,
            aLabel: input.aLabel,
            bLabel: input.bLabel,
            type: input.type,
            inf: config.validToInfinity,
            pairKey,
            cid,
            now: Date.now(),
            today: todayIso(),
            reasoning: JSON.stringify(input.trace),
            posA: input.positionA,
            reasonA: input.reasoningA,
            authA: input.authorityA,
            dateA: input.dateA,
            refA,
            posB: input.positionB,
            reasonB: input.reasoningB,
            authB: input.authorityB,
            dateB: input.dateB,
            refB,
            markerDesc:
              `Unresolved disagreement: "${input.aLabel}" and "${input.bLabel}" assert conflicting ` +
              `${input.type} facts. ${input.trace.reasoning}`,
          }
        );
        if (res.records.length === 0) return false;
        const before: ContradictionLinkBefore = { aId: input.aId, bId: input.bId, contradictionId: cid };
        await recordHeal(
          tx,
          "contradiction_link",
          markerRef,
          before,
          { linked: pairKey, sides: [input.positionA, input.positionB] },
          input.trace
        );
        return true;
      })
    )
  );
  if (!created) return null;
  await markNodesDirty([input.aId, input.bId]);
  log.info("contradiction linked (kept both sides)", { id: cid, a: input.aLabel, b: input.bLabel, type: input.type });
  return cid;
}

/**
 * Materialize records for CONTRADICTS edges the EXTRACTOR emitted (the source text stated the
 * disagreement — no judge needed). Stamps the edge with its record id so each is swept once.
 * Bookkeeping, like the memo nodes: no facts change, so no :HealEvent.
 */
export async function sweepStatedContradictions(): Promise<number> {
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const res = await tx.run(
          `
          MATCH (a:LatticeNode)-[r:CONNECTION { type: 'CONTRADICTS' }]->(b:LatticeNode)
          WHERE r.valid_to = $inf AND coalesce(r.inferred, false) = false AND r.contradiction_id IS NULL
          RETURN a.id AS aId, a.label AS aLabel, b.id AS bId, b.label AS bLabel,
                 r.description AS desc, r.source_authority AS auth, r.document_date AS date
          LIMIT 50
          `,
          { inf: config.validToInfinity }
        );
        let created = 0;
        for (const rec of res.records) {
          const aId = rec.get("aId") as string;
          const bId = rec.get("bId") as string;
          const cid = "contra_" + randomUUID();
          const markerRef = edgeKey(aId, "CONTRADICTS", bId);
          const desc = (rec.get("desc") as string | null) ?? null;
          const auth = rec.get("auth") != null ? Number(rec.get("auth")) : null;
          const date = (rec.get("date") as string | null) ?? null;
          await tx.run(
            `
            MATCH (a:LatticeNode { id: $aId })-[r:CONNECTION { type: 'CONTRADICTS' }]->(b:LatticeNode { id: $bId })
            WHERE r.valid_to = $inf AND r.contradiction_id IS NULL
            SET r.contradiction_id = $cid
            CREATE (c:Contradiction {
              id: $cid, kind: 'stated', status: 'open', pair_key: $pairKey, edge_type: 'CONTRADICTS',
              a_id: $aId, a_label: $aLabel, b_id: $bId, b_label: $bLabel,
              created_at: $now, resolved_at: null, resolution: null, resolved_by: null, reasoning_json: null
            })
            CREATE (c)-[:HAS_ARGUMENT]->(:Argument {
              side: 'a', position: $aLabel, reasoning: $desc, authority: $auth, document_date: $date, edge_ref: $ref })
            CREATE (c)-[:HAS_ARGUMENT]->(:Argument {
              side: 'b', position: $bLabel, reasoning: $desc, authority: $auth, document_date: $date, edge_ref: $ref })
            `,
            {
              aId,
              bId,
              aLabel: rec.get("aLabel"),
              bLabel: rec.get("bLabel"),
              cid,
              pairKey: markerRef,
              now: Date.now(),
              desc,
              auth,
              date,
              ref: markerRef,
              inf: config.validToInfinity,
            }
          );
          created += 1;
        }
        if (created > 0) log.info("stated contradictions materialized", { created });
        return created;
      })
    )
  );
}

/**
 * Close open records whose conflict settled itself: a reciprocal record where either underlying edge
 * was retired (a later supersession/belief revision picked a side), or a stated record whose
 * CONTRADICTS edge was retired externally. Marks them resolved ('superseded') and retires the marker.
 */
export async function autoResolveSettled(): Promise<number> {
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        // Reciprocal records: still-open where either side's edge is no longer active.
        const settled = await tx.run(
          `
          MATCH (c:Contradiction { status: 'open', kind: 'reciprocal' })
          OPTIONAL MATCH (a:LatticeNode { id: c.a_id })-[r1:CONNECTION]->(b:LatticeNode { id: c.b_id })
            WHERE r1.type = c.edge_type AND r1.valid_to = $inf
          OPTIONAL MATCH (b2:LatticeNode { id: c.b_id })-[r2:CONNECTION]->(a2:LatticeNode { id: c.a_id })
            WHERE r2.type = c.edge_type AND r2.valid_to = $inf
          WITH c, r1, r2 WHERE r1 IS NULL OR r2 IS NULL
          SET c.status = 'resolved', c.resolution = 'superseded', c.resolved_by = 'system', c.resolved_at = $now
          RETURN c.id AS id
          `,
          { inf: config.validToInfinity, now: Date.now() }
        );
        const ids = settled.records.map((r) => r.get("id") as string);
        if (ids.length > 0) {
          await tx.run(
            `
            MATCH (:LatticeNode)-[m:CONNECTION { type: 'CONTRADICTS' }]->(:LatticeNode)
            WHERE m.contradiction_id IN $ids AND m.valid_to = $inf
            SET m.valid_to = $today
            `,
            { ids, inf: config.validToInfinity, today: todayIso() }
          );
        }
        // Stated records: the CONTRADICTS edge itself was retired externally.
        const stated = await tx.run(
          `
          MATCH (c:Contradiction { status: 'open', kind: 'stated' })
          MATCH (a:LatticeNode { id: c.a_id })-[m:CONNECTION { type: 'CONTRADICTS' }]->(b:LatticeNode { id: c.b_id })
          WHERE m.contradiction_id = c.id AND m.valid_to <> $inf
          SET c.status = 'resolved', c.resolution = 'superseded', c.resolved_by = 'system', c.resolved_at = $now
          RETURN count(c) AS n
          `,
          { inf: config.validToInfinity, now: Date.now() }
        );
        const n = ids.length + Number(stated.records[0]?.get("n") ?? 0);
        if (n > 0) log.info("contradictions auto-resolved (superseded)", { count: n });
        return n;
      })
    )
  );
}

/**
 * Human resolution. 'a'/'b' = that side wins: the losing edge is retired (audited as a normal
 * 'contradiction' heal — reversible via the existing RetireBefore path). 'coexist' = both stand:
 * the pair is memoized as :CoexistEdgePair so the healer never re-judges it. Either way the marker
 * edge is retired and the record closed. For 'stated' records there is no underlying reciprocal pair
 * — any resolution simply retires the stated CONTRADICTS edge and records the decision.
 */
export async function resolveContradiction(
  id: string,
  resolution: "a" | "b" | "coexist",
  resolvedBy = "human"
): Promise<boolean> {
  const rec = await withSession(async (s) => {
    const r = await s.run(`MATCH (c:Contradiction { id: $id }) RETURN c`, { id });
    return r.records.length ? r.records[0].get("c").properties : null;
  });
  if (rec === null || rec.status !== "open") return false;

  const ok = await graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        if (rec.kind === "reciprocal" && (resolution === "a" || resolution === "b")) {
          // Winner keeps their edge; the loser's is retired (bitemporal, never deleted).
          const loser =
            resolution === "a"
              ? { source: rec.b_id as string, target: rec.a_id as string }
              : { source: rec.a_id as string, target: rec.b_id as string };
          const res = await tx.run(
            `
            MATCH (s:LatticeNode { id: $source })-[r:CONNECTION]->(t:LatticeNode { id: $target })
            WHERE r.type = $type AND r.valid_to = $inf
            SET r.valid_to = $today
            RETURN count(r) AS n
            `,
            { source: loser.source, target: loser.target, type: rec.edge_type, inf: config.validToInfinity, today: todayIso() }
          );
          if (Number(res.records[0]?.get("n") ?? 0) > 0) {
            const before: RetireBefore = {
              source: loser.source,
              type: rec.edge_type as string,
              target: loser.target,
              prevValidTo: config.validToInfinity,
            };
            await recordHeal(
              tx,
              "contradiction",
              edgeKey(loser.source, rec.edge_type as string, loser.target),
              before,
              { resolvedContradiction: id, winner: resolution, resolvedBy },
              null
            );
          }
        }
        if (resolution === "coexist" && rec.kind === "reciprocal") {
          // Same memo the healer consults — this pair is settled, never re-judged.
          await tx.run(`MERGE (p:CoexistEdgePair { key: $key }) ON CREATE SET p.created_at = $now`, {
            key: rec.pair_key,
            now: Date.now(),
          });
        }
        // Retire the marker (or, for 'stated', the underlying CONTRADICTS edge itself) + close the record.
        await tx.run(
          `
          OPTIONAL MATCH (:LatticeNode)-[m:CONNECTION { type: 'CONTRADICTS' }]->(:LatticeNode)
          WHERE m.contradiction_id = $id AND m.valid_to = $inf
          SET m.valid_to = $today
          `,
          { id, inf: config.validToInfinity, today: todayIso() }
        );
        await tx.run(
          `
          MATCH (c:Contradiction { id: $id })
          SET c.status = 'resolved', c.resolution = $resolution, c.resolved_by = $resolvedBy, c.resolved_at = $now
          `,
          { id, resolution, resolvedBy, now: Date.now() }
        );
        return true;
      })
    )
  );
  if (ok) {
    await markNodesDirty([rec.a_id as string, rec.b_id as string]);
    log.info("contradiction resolved", { id, resolution, resolvedBy });
  }
  return ok;
}

/** List contradiction records, newest first, with both sides' arguments (D5's query surface). */
export async function listContradictions(
  status: ContradictionStatus | "all" = "open",
  limit = 100
): Promise<ContradictionRecord[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (c:Contradiction)
      WHERE $status = 'all' OR c.status = $status
      OPTIONAL MATCH (c)-[:HAS_ARGUMENT]->(arg:Argument)
      WITH c, collect(arg) AS args
      RETURN c, args ORDER BY c.created_at DESC LIMIT ${Math.floor(limit)}
      `,
      { status }
    );
    return res.records.map((r) => {
      const c = r.get("c").properties;
      const args = (r.get("args") as any[]).map((a) => {
        const p = a.properties;
        return {
          side: p.side as "a" | "b",
          position: p.position as string,
          reasoning: (p.reasoning as string | null) ?? null,
          authority: p.authority != null ? Number(p.authority) : null,
          documentDate: (p.document_date as string | null) ?? null,
          edgeRef: (p.edge_ref as string | null) ?? null,
        };
      });
      args.sort((x, y) => (x.side < y.side ? -1 : 1));
      return {
        id: c.id,
        kind: c.kind,
        status: c.status,
        edgeType: c.edge_type,
        aId: c.a_id,
        aLabel: c.a_label,
        bId: c.b_id,
        bLabel: c.b_label,
        createdAt: Number(c.created_at ?? 0),
        resolvedAt: c.resolved_at != null ? Number(c.resolved_at) : null,
        resolution: (c.resolution as ContradictionResolution | null) ?? null,
        resolvedBy: (c.resolved_by as string | null) ?? null,
        reasoning: c.reasoning_json ? (JSON.parse(c.reasoning_json) as JudgeVerdict) : null,
        arguments: args,
      };
    });
  });
}

/** Open-disagreement count — surfaced on /graph so the canvas can show "the company disagrees N times". */
export async function openContradictionCount(): Promise<number> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(`MATCH (c:Contradiction { status: 'open' }) RETURN count(c) AS n`);
      return Number(r.records[0]?.get("n") ?? 0);
    });
  } catch {
    return 0;
  }
}

/** Pair keys with an open record — the healer skips these (already flagged; a human owns the verdict). */
export async function loadOpenContradictionKeys(): Promise<Set<string>> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(`MATCH (c:Contradiction { status: 'open' }) RETURN c.pair_key AS key`);
      return new Set(r.records.map((x) => x.get("key") as string));
    });
  } catch {
    return new Set();
  }
}

/** Test/reset helper: remove all contradiction records + their arguments (marker edges untouched). */
export async function resetContradictions(): Promise<void> {
  await withSession((s) =>
    s.run(`MATCH (c:Contradiction) OPTIONAL MATCH (c)-[:HAS_ARGUMENT]->(a:Argument) DETACH DELETE c, a`)
  );
}
