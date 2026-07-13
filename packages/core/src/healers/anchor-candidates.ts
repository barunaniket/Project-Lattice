/**
 * Anchor-corroborated dedup candidates (Rudolfo Ceze §3.4).
 *
 * When a fragment node carries strong anchors that match MULTIPLE existing entities, the resolver
 * refuses to guess (§3.3 false-merge guard) — the graph already holds duplicates that share a bridging
 * identity. Rudolfo §3.4: such a pair is handed to the dedup backstop "as a top-priority, anchor-
 * corroborated candidate, not left to lexical luck." This module is that hand-off: the resolver persists
 * a durable `:AnchorDupCandidate` per pair inside the commit lock; the dedup healer loads them at the top
 * of its cycle and judges them FIRST (still judge-gated — the anchors are in conflict, so we never
 * auto-merge; priority is the value, not a bypass).
 *
 * A candidate is deleted when the dedup healer reaches a settled verdict on it (merged, or confidently
 * distinct) or when either endpoint is no longer active (already merged/removed) — so the store tracks
 * only unresolved anchor conflicts and can't grow unbounded.
 */

import { withSession } from "../db.js";
import { unpackEmbedding } from "../embedding-codec.js";
import { createLogger } from "../logger.js";
import type { CypherRunner } from "../entity-resolution.js";
import type { NodeRow } from "./dedup.js";

const log = createLogger("anchor-candidates");

/** A candidate pair to persist (endpoint ids + the anchor keys that corroborate it). */
export interface AnchorPair {
  aId: string;
  bId: string;
  keys: string[];
}

/** A loaded candidate with both endpoints resolved to live, active node rows. */
export interface LoadedAnchorCandidate {
  key: string;
  a: NodeRow;
  b: NodeRow;
}

/** Order-independent pair key so (a,b) and (b,a) collapse to one durable candidate. */
function pairKey(x: string, y: string): string {
  return x <= y ? `${x}|${y}` : `${y}|${x}`;
}

/**
 * Persist anchor-corroborated candidate pairs. Runs inside the caller's (in-lock) session, atomic with
 * the commit that produced the ambiguity. Idempotent (MERGE on the order-independent key). Returns the
 * number of distinct pairs written.
 */
export async function persistAnchorDupCandidates(session: CypherRunner, pairs: AnchorPair[]): Promise<number> {
  const rows = pairs
    .filter((p) => p.aId && p.bId && p.aId !== p.bId)
    .map((p) => {
      const a = p.aId <= p.bId ? p.aId : p.bId;
      const b = p.aId <= p.bId ? p.bId : p.aId;
      return { key: pairKey(a, b), aId: a, bId: b, keys: p.keys };
    });
  if (rows.length === 0) return 0;
  await session.run(
    `UNWIND $rows AS row
     MERGE (c:AnchorDupCandidate { key: row.key })
       ON CREATE SET c.a_id = row.aId, c.b_id = row.bId, c.ref_keys = row.keys, c.created_at = $now
       ON MATCH SET c.ref_keys = row.keys`,
    { rows, now: Date.now() }
  );
  return rows.length;
}

/**
 * Load up to `limit` pending candidates whose BOTH endpoints are still active, oldest first. Any
 * candidate seen here with a tombstoned/missing endpoint is stale (already merged away) and is deleted
 * in-line, so the store self-cleans.
 */
export async function loadAnchorDupCandidates(limit: number): Promise<LoadedAnchorCandidate[]> {
  const n = Math.max(0, Math.floor(limit));
  if (n === 0) return [];
  return withSession(async (session) => {
    const res = await session.run(
      // No collected maps here (each column is a scalar), so the NULL-in-map gotcha doesn't apply; the
      // OPTIONAL MATCHes just yield null columns for a vanished endpoint, gated by `bothActive` below.
      `MATCH (c:AnchorDupCandidate)
       OPTIONAL MATCH (a:LatticeNode { id: c.a_id })
       OPTIONAL MATCH (b:LatticeNode { id: c.b_id })
       WITH c, a, b,
            (a IS NOT NULL AND a.status = 'active' AND b IS NOT NULL AND b.status = 'active') AS bothActive
       RETURN c.key AS key, bothActive,
              a.id AS aId, a.type AS aType, a.label AS aLabel, a.embedding AS aEmb, a.created_at AS aCreated,
              b.id AS bId, b.type AS bType, b.label AS bLabel, b.embedding AS bEmb, b.created_at AS bCreated
       ORDER BY c.created_at ASC
       LIMIT ${n}`
    );
    const out: LoadedAnchorCandidate[] = [];
    const stale: string[] = [];
    for (const r of res.records) {
      const key = r.get("key") as string;
      if (r.get("bothActive") !== true) {
        stale.push(key);
        continue;
      }
      out.push({
        key,
        a: {
          id: r.get("aId") as string,
          type: r.get("aType") as string,
          label: r.get("aLabel") as string,
          embedding: unpackEmbedding(r.get("aEmb")),
          createdAt: Number(r.get("aCreated") ?? 0),
        },
        b: {
          id: r.get("bId") as string,
          type: r.get("bType") as string,
          label: r.get("bLabel") as string,
          embedding: unpackEmbedding(r.get("bEmb")),
          createdAt: Number(r.get("bCreated") ?? 0),
        },
      });
    }
    if (stale.length > 0) {
      await session.run(`UNWIND $keys AS k MATCH (c:AnchorDupCandidate { key: k }) DETACH DELETE c`, { keys: stale });
      log.debug("cleared stale anchor-dup candidates", { count: stale.length });
    }
    return out;
  });
}

/** Delete a candidate once the dedup healer has reached a settled verdict on it. */
export async function clearAnchorDupCandidate(key: string): Promise<void> {
  await withSession((s) => s.run(`MATCH (c:AnchorDupCandidate { key: $key }) DETACH DELETE c`, { key }));
}

/** Count of pending anchor-dup candidates (telemetry / tests). */
export async function anchorDupCandidateCount(): Promise<number> {
  return withSession(async (s) => {
    const res = await s.run(`MATCH (c:AnchorDupCandidate) RETURN count(c) AS n`);
    return Number(res.records[0]?.get("n") ?? 0);
  });
}
