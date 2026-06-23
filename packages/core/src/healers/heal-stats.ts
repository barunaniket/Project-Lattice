/**
 * Heal observability — a single read-only snapshot of how the self-healing layer is doing.
 *
 * You can't improve what you don't measure. This aggregates the audit trail + queues into the
 * numbers that actually matter for heal QUALITY over time:
 *   - heals applied per kind (timeline/dedup/redundancy/integrity/contradiction/inference/…),
 *   - reverted heals (a human undoing a heal is the strongest "the healer got it wrong" signal),
 *   - open review proposals (decisions deferred to a human),
 *   - frozen refs (pairs the oscillation damper gave up auto-healing),
 *   - tombstoned nodes (entities merged away).
 */

import { withSession } from "../db.js";
import { openProposalCount } from "./review-queue.js";
import { loadFrozenRefs } from "./heal-damper.js";

export interface HealStats {
  /** Heals applied, by kind. */
  byKind: Record<string, number>;
  /** Total heal events recorded. */
  totalHeals: number;
  /** Heals a human reverted — the precision signal (lower is better). */
  reverted: number;
  /** Reverted / total, 0..1 (null when no heals yet). */
  revertRate: number | null;
  /** Decisions deferred to a human (open review proposals). */
  openProposals: number;
  /** Refs the damper froze as flapping. */
  frozenRefs: number;
  /** Nodes merged away (soft-deleted). */
  tombstonedNodes: number;
}

export async function healStats(): Promise<HealStats> {
  const [events, openProposals, frozen, tombstoned] = await Promise.all([
    withSession(async (s) => {
      const res = await s.run(
        `MATCH (e:HealEvent)
         RETURN e.kind AS kind, count(e) AS n, sum(CASE WHEN e.reverted = true THEN 1 ELSE 0 END) AS rev`
      );
      const byKind: Record<string, number> = {};
      let total = 0;
      let reverted = 0;
      for (const r of res.records) {
        const k = (r.get("kind") as string) ?? "unknown";
        const n = Number(r.get("n") ?? 0);
        byKind[k] = n;
        total += n;
        reverted += Number(r.get("rev") ?? 0);
      }
      return { byKind, total, reverted };
    }),
    openProposalCount(),
    loadFrozenRefs(),
    withSession(async (s) => {
      const r = await s.run(`MATCH (n:LatticeNode { status: 'tombstoned' }) RETURN count(n) AS n`);
      return Number(r.records[0]?.get("n") ?? 0);
    }),
  ]);

  return {
    byKind: events.byKind,
    totalHeals: events.total,
    reverted: events.reverted,
    revertRate: events.total > 0 ? events.reverted / events.total : null,
    openProposals,
    frozenRefs: frozen.size,
    tombstonedNodes: tombstoned,
  };
}
