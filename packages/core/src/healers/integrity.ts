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
import { fullHealContext, type HealContext } from "./heal-context.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:integrity");

type RepairKind = "dangling" | "self_loop" | "bad_window";

interface Repair {
  kind: RepairKind;
  edge: EdgeSnapshot;
}

/**
 * Detect integrity violations.
 *
 * Scope-before-load: when `scope` is a dirty-set (incremental cycle), the filter is pushed INTO
 * Cypher (`a.id IN $scope OR b.id IN $scope`) so each query touches only edges incident to a changed
 * node instead of scanning the whole edge set every cycle. When `scope` is null (the bulk/bootstrap
 * full pass), the queries run unfiltered exactly as before. This is safe because every mutation that
 * could *create* a violation (a dedup merge tombstoning a node / collapsing edges) re-marks its
 * affected nodes dirty, so the offending edge's endpoint is in this cycle's scope — guarded by the
 * `dangling edge is caught within the scope of the tombstone` integration test.
 */
async function detect(scope: Set<string> | null): Promise<Repair[]> {
  const scoped = scope !== null;
  const scopeArr = scoped ? Array.from(scope) : [];
  // Edge filter: both endpoints checked (a dangling/bad edge is caught from either side).
  const edgeScope = scoped ? "AND (a.id IN $scope OR b.id IN $scope)" : "";
  // Self-loop only has one endpoint; a self-loop on a non-dirty node was caught a prior cycle.
  const nodeScope = scoped ? "WHERE n.id IN $scope" : "";

  return withSession(async (session) => {
    const repairs: Repair[] = [];

    const dangling = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE (a.status = 'tombstoned' OR b.status = 'tombstoned')
      ${edgeScope}
      RETURN a.id AS from, b.id AS to, r.type AS type, properties(r) AS props
      `,
      { scope: scopeArr }
    );
    for (const rec of dangling.records) {
      repairs.push({
        kind: "dangling",
        edge: { from: rec.get("from"), to: rec.get("to"), type: rec.get("type"), props: rec.get("props") },
      });
    }

    const selfLoops = await session.run(
      `
      MATCH (n:LatticeNode)-[r:CONNECTION]->(n)
      ${nodeScope}
      RETURN n.id AS id, r.type AS type, properties(r) AS props
      `,
      { scope: scopeArr }
    );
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
      ${edgeScope}
      RETURN a.id AS from, b.id AS to, r.type AS type, properties(r) AS props
      `,
      { inf: config.validToInfinity, scope: scopeArr }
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
          // A window with valid_to < valid_from is malformed. CLOSE it (valid_to = valid_from → retired)
          // rather than re-open it to Infinity: setting it active-forever would resurrect a possibly-
          // retired edge as a CURRENT fact with no judge — against the "never assert current on a
          // heuristic alone" invariant. Retiring is the fail-safe direction; a real fact re-asserts later.
          await tx.run(
            `MATCH (a:LatticeNode { id: $from })-[r:CONNECTION { type: $type }]->(b:LatticeNode { id: $to })
             SET r.valid_to = r.valid_from`,
            { from: edge.from, to: edge.to, type: edge.type }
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
  // Scope is pushed into the detect() queries (no post-hoc in-memory filter): an incremental cycle
  // scans only edges touching the dirty set; a full pass (scope === null) scans everything.
  const repairs = await detect(cx.scope);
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
