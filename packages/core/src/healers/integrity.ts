/**
 * Healer: structural hygiene.
 *
 * Generalizes the demo-specific 'central_audit_ledger' pruning that used to live in the
 * reconcile path. Detects and repairs graph-integrity violations, each atomically and audited:
 *   - dangling edges: a CONNECTION whose endpoint is tombstoned (left over from a merge).
 *   - self-loops: (n)-[:CONNECTION]->(n).
 *   - invalid validity windows: valid_to earlier than valid_from (and not the Infinity sentinel).
 *
 * Repairs are reversible: each removed/edited edge is snapshotted so revert can restore it.
 */

import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { config } from "../config.js";
import { recordHeal, EdgeSnapshot, IntegrityBefore } from "../heal-audit.js";
import { fullHealContext, inScope, type HealContext } from "./heal-context.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:integrity");

type RepairKind = "dangling" | "self_loop" | "bad_window";

interface Repair {
  kind: RepairKind;
  edge: EdgeSnapshot;
}

async function detect(): Promise<Repair[]> {
  return withSession(async (session) => {
    const repairs: Repair[] = [];

    const dangling = await session.run(`
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE a.status = 'tombstoned' OR b.status = 'tombstoned'
      RETURN a.id AS from, b.id AS to, r.type AS type, properties(r) AS props
    `);
    for (const rec of dangling.records) {
      repairs.push({
        kind: "dangling",
        edge: { from: rec.get("from"), to: rec.get("to"), type: rec.get("type"), props: rec.get("props") },
      });
    }

    const selfLoops = await session.run(`
      MATCH (n:LatticeNode)-[r:CONNECTION]->(n)
      RETURN n.id AS id, r.type AS type, properties(r) AS props
    `);
    for (const rec of selfLoops.records) {
      const id = rec.get("id");
      repairs.push({
        kind: "self_loop",
        edge: { from: id, to: id, type: rec.get("type"), props: rec.get("props") },
      });
    }

    const badWindow = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE r.valid_to <> $inf AND r.valid_from IS NOT NULL AND r.valid_to < r.valid_from
      RETURN a.id AS from, b.id AS to, r.type AS type, properties(r) AS props
      `,
      { inf: config.validToInfinity }
    );
    for (const rec of badWindow.records) {
      repairs.push({
        kind: "bad_window",
        edge: { from: rec.get("from"), to: rec.get("to"), type: rec.get("type"), props: rec.get("props") },
      });
    }

    return repairs;
  });
}

async function applyRepair(repair: Repair): Promise<void> {
  const { kind, edge } = repair;
  await graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const before: IntegrityBefore = { action: kind, edges: [edge] };
        await recordHeal(tx, "integrity", `${edge.from}-[${edge.type}]->${edge.to}`, before, { action: kind });

        if (kind === "bad_window") {
          await tx.run(
            `MATCH (a:LatticeNode { id: $from })-[r:CONNECTION { type: $type }]->(b:LatticeNode { id: $to })
             SET r.valid_to = $inf`,
            { from: edge.from, to: edge.to, type: edge.type, inf: config.validToInfinity }
          );
        } else {
          // dangling + self_loop -> remove the offending edge.
          await tx.run(
            `MATCH (a:LatticeNode { id: $from })-[r:CONNECTION { type: $type }]->(b:LatticeNode { id: $to })
             DELETE r`,
            { from: edge.from, to: edge.to, type: edge.type }
          );
        }
        log.info("integrity repair applied", { kind, from: edge.from, to: edge.to, type: edge.type });
      })
    )
  );
}

/** Run one integrity pass. Returns the number of repairs applied. Deterministic — no judge. */
export async function runIntegrityHealer(ctx?: HealContext): Promise<number> {
  const cx = ctx ?? fullHealContext(0);
  let repairs = await detect();
  // Incremental scope: only repair edges touching a changed node this cycle.
  repairs = repairs.filter((r) => inScope(cx, r.edge.from, r.edge.to));
  cx.report.candidates = repairs.length;
  if (repairs.length === 0) return 0;
  log.info("integrity violations detected", { count: repairs.length });

  let applied = 0;
  for (const repair of repairs) {
    await applyRepair(repair);
    applied += 1;
  }
  cx.report.mutations = applied;
  return applied;
}
