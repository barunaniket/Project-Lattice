/**
 * Cardinality constraints — proactive, event-driven detection of single-holder breaches.
 *
 * Some relationships are SINGLE-HOLDER on the target side: a System has one responsible owner, a
 * thing has one parent. When a second active edge of such a type lands on a target, that is an
 * instant, structural signal that an ownership transfer probably happened — far cheaper and more
 * reliable than discovering it later by brute-force-scanning every pair on a hub node (which drowns
 * the judge budget; see `healers/timeline.ts SINGLE_HOLDER_TARGET_TYPES`).
 *
 * The split that keeps this Lattice-native and invariant-safe:
 *   1. DETECT (here, cheap, in the commit lock): after a commit, a pure Cypher count flags any
 *      (target, edge_type) that now exceeds its `max_active` by MERGEing an open :CardinalityBreach.
 *      NO LLM is called inside the mutation lock.
 *   2. RESOLVE (healers/timeline.ts resolveCardinalityBreaches, OUTSIDE the lock): the heal loop
 *      drains open breaches FIRST every cycle — unconditionally, bypassing the dirty-scope/idle
 *      heuristics — judges the competing holders, retires the superseded one, closes the breach.
 *
 * Constraints are data-driven (:CardinalityConstraint nodes), so they can be tuned per deployment
 * without code changes. The judge still confirms every retirement (a legitimate primary+backup owner
 * -> COEXISTS, memoized), so a constraint only controls WHAT gets looked at, never the verdict.
 */

import type { Session } from "neo4j-driver";
import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("cardinality");

export interface CardinalityConstraint {
  /** Node type of the TARGET, or "*" for any target type. */
  targetType: string;
  edgeType: string;
  maxActive: number;
}

/**
 * Conservative defaults. RESPONSIBLE_FOR is the one relation in the current edge enum that is truly
 * single-holder-per-target (a system has one responsible owner). OWNS / REPORTS_TO style relations
 * (co-owners, matrix orgs) are deliberately NOT constrained — they legitimately have many holders.
 */
const DEFAULT_CONSTRAINTS: CardinalityConstraint[] = [
  { targetType: "*", edgeType: "RESPONSIBLE_FOR", maxActive: 1 },
];

let cache: CardinalityConstraint[] | null = null;

/** Load constraints into the in-memory cache, seeding the defaults on first run if none exist. */
export async function ensureCardinalityCache(): Promise<CardinalityConstraint[]> {
  cache = await withSession(async (s) => {
    let res = await s.run(
      `MATCH (k:CardinalityConstraint) RETURN k.target_type AS tt, k.edge_type AS et, k.max_active AS max`
    );
    if (res.records.length === 0) {
      for (const c of DEFAULT_CONSTRAINTS) {
        await s.run(
          `MERGE (k:CardinalityConstraint { target_type: $tt, edge_type: $et })
           ON CREATE SET k.max_active = $max, k.created_at = timestamp()`,
          { tt: c.targetType, et: c.edgeType, max: c.maxActive }
        );
      }
      res = await s.run(
        `MATCH (k:CardinalityConstraint) RETURN k.target_type AS tt, k.edge_type AS et, k.max_active AS max`
      );
    }
    return res.records.map((r) => ({
      targetType: r.get("tt") as string,
      edgeType: r.get("et") as string,
      maxActive: Number(r.get("max")),
    }));
  });
  log.info("cardinality constraints loaded", { count: cache.length });
  return cache;
}

/**
 * COMMIT-PATH breach detection. Cheap Cypher only — safe to call inside the commit session/lock.
 * Uses the in-memory constraint cache (no DB read for the list); if the cache isn't warmed yet it
 * no-ops (the next commit after startup picks it up). For each just-committed (target, edge_type)
 * that has a constraint and now exceeds max_active, MERGE an open :CardinalityBreach marker.
 */
export async function flagCardinalityBreaches(
  session: Session,
  edges: { source: string; target: string; type: string }[]
): Promise<void> {
  if (!config.cardinalityEnabled || cache === null || cache.length === 0 || edges.length === 0) return;

  const checks: { target: string; type: string; max: number; targetType: string }[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    for (const c of cache) {
      if (c.edgeType !== e.type) continue;
      const key = `${e.target}|${e.type}|${c.targetType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      checks.push({ target: e.target, type: e.type, max: c.maxActive, targetType: c.targetType });
    }
  }
  if (checks.length === 0) return;

  await session.run(
    `
    UNWIND $checks AS chk
    MATCH (t:LatticeNode { id: chk.target })<-[r:CONNECTION { type: chk.type }]-(:LatticeNode)
    WHERE r.valid_to = $inf AND coalesce(r.inferred, false) = false
      AND (chk.targetType = '*' OR t.type = chk.targetType)
    WITH chk, count(r) AS cnt
    WHERE cnt > chk.max
    MERGE (b:CardinalityBreach { key: chk.target + '|' + chk.type })
      ON CREATE SET b.target_id = chk.target, b.edge_type = chk.type, b.max_active = chk.max,
                    b.status = 'open', b.created_at = timestamp()
      ON MATCH SET b.status = 'open', b.updated_at = timestamp()
    `,
    { checks, inf: config.validToInfinity }
  );
}

export interface OpenBreach {
  key: string;
  targetId: string;
  edgeType: string;
  maxActive: number;
}

export async function loadOpenBreaches(limit: number): Promise<OpenBreach[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (b:CardinalityBreach { status: 'open' })
       RETURN b.key AS key, b.target_id AS t, b.edge_type AS et, b.max_active AS max
       LIMIT ${Math.floor(limit)}`
    );
    return res.records.map((r) => ({
      key: r.get("key") as string,
      targetId: r.get("t") as string,
      edgeType: r.get("et") as string,
      maxActive: Number(r.get("max")),
    }));
  });
}

export async function closeBreach(key: string, status: "resolved" | "coexist"): Promise<void> {
  await withSession((s) =>
    s.run(`MATCH (b:CardinalityBreach { key: $key }) SET b.status = $status, b.resolved_at = timestamp()`, {
      key,
      status,
    })
  );
}

export interface HolderEdge {
  srcId: string;
  srcLabel: string;
  destLabel: string;
  desc: string | null;
  date: string | null;
  docTs: number;
  authority: number | null;
  validFrom: string;
}

/** Active edges of a given type pointing INTO a target, oldest first — the competing holders. */
export async function activeHoldersInto(targetId: string, edgeType: string): Promise<HolderEdge[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (src:LatticeNode)-[r:CONNECTION { type: $type }]->(dest:LatticeNode { id: $target })
       WHERE r.valid_to = $inf AND coalesce(r.inferred, false) = false
       RETURN src.id AS srcId, src.label AS srcLabel, dest.label AS destLabel,
              r.description AS desc, r.document_date AS date, r.doc_ts AS docTs,
              r.source_authority AS authority, r.valid_from AS validFrom
       ORDER BY coalesce(r.doc_ts, 0) ASC`,
      { type: edgeType, target: targetId, inf: config.validToInfinity }
    );
    return res.records.map((r) => ({
      srcId: r.get("srcId") as string,
      srcLabel: r.get("srcLabel") as string,
      destLabel: r.get("destLabel") as string,
      desc: (r.get("desc") as string) ?? null,
      date: (r.get("date") as string) ?? null,
      docTs: r.get("docTs") != null ? Number(r.get("docTs")) : 0,
      authority: r.get("authority") != null ? Number(r.get("authority")) : null,
      validFrom: (r.get("validFrom") as string) ?? config.validToInfinity,
    }));
  });
}
