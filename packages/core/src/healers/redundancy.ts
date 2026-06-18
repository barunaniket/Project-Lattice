/**
 * Healer: relation redundancy collapse.
 *
 * Different extractions can describe the SAME fact with different edge types — e.g.
 * (gateway)-[RESPONSIBLE_FOR]->(token) and (gateway)-[TRIGGERS]->(token). That leaves redundant
 * parallel edges on the same ordered pair. But two different-typed edges can ALSO be two genuinely
 * distinct facts (DEPENDS_ON vs TRIGGERS), so we never collapse blindly: an LLM
 * (`judgeRedundantRelation`) must confirm redundancy first. Non-redundant verdicts are memoized
 * (:NonRedundantPair). Collapsing keeps the higher-priority type and removes the other, atomically
 * and audited (reversible via the integrity revert path).
 */

import { createHash } from "node:crypto";
import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { config } from "../config.js";
import { judgeRedundantRelation } from "../llm.js";
import { recordHeal, IntegrityBefore, EdgeSnapshot } from "../heal-audit.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:redundancy");

// Higher in the list = kept when two edges are judged redundant (tie-break: newer doc_ts).
const TYPE_PRIORITY = ["OVERRIDES", "RESPONSIBLE_FOR", "HAS_RULE", "IS_SUBCOMPONENT_OF", "TRIGGERS", "DEPENDS_ON"];
const priorityOf = (t: string) => {
  const i = TYPE_PRIORITY.indexOf(t);
  return i === -1 ? TYPE_PRIORITY.length : i;
};

interface RelEntry {
  type: string;
  desc: string | null;
  docTs: number;
}
interface Group {
  source: string;
  sourceLabel: string;
  target: string;
  targetLabel: string;
  rels: RelEntry[];
}

function pairMemoKey(source: string, target: string, a: RelEntry, b: RelEntry): string {
  const [x, y] = [a, b].sort((p, q) => (p.type < q.type ? -1 : 1));
  return createHash("sha256")
    .update(`${source}|${target}|${x.type}|${y.type}|${x.desc}|${y.desc}`)
    .digest("hex");
}

/** Find ordered pairs that have more than one active edge (read only). */
async function detect(): Promise<Group[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE r.valid_to = $inf
      WITH a, b, collect({ type: r.type, desc: r.description, docTs: coalesce(r.doc_ts, 0) }) AS rels
      WHERE size(rels) > 1
      RETURN a.id AS source, a.label AS sourceLabel, b.id AS target, b.label AS targetLabel, rels
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((r) => ({
      source: r.get("source"),
      sourceLabel: r.get("sourceLabel"),
      target: r.get("target"),
      targetLabel: r.get("targetLabel"),
      rels: (r.get("rels") as any[]).map((x) => ({
        type: x.type,
        desc: x.desc ?? null,
        docTs: Number(x.docTs ?? 0),
      })),
    }));
  });
}

async function loadMemo(): Promise<Set<string>> {
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:NonRedundantPair) RETURN p.key AS key`);
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveMemo(key: string): Promise<void> {
  await withSession((s) =>
    s.run(`MERGE (p:NonRedundantPair { key: $key }) ON CREATE SET p.created_at = $now`, { key, now: Date.now() })
  );
}

/** Atomically remove the redundant edge of `removeType`, audited & reversible. */
async function collapse(source: string, target: string, removeType: string, keepType: string): Promise<boolean> {
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const snap = await tx.run(
          `MATCH (a:LatticeNode { id: $source })-[r:CONNECTION { type: $removeType }]->(b:LatticeNode { id: $target })
           WHERE r.valid_to = $inf
           RETURN properties(r) AS props`,
          { source, target, removeType, inf: config.validToInfinity }
        );
        if (snap.records.length === 0) return false;
        const props = snap.records[0].get("props") as Record<string, unknown>;

        const edge: EdgeSnapshot = { from: source, to: target, type: removeType, props };
        const before: IntegrityBefore = { action: "redundant_collapse", edges: [edge] };
        await recordHeal(
          tx,
          "integrity",
          `${source}-[${removeType} redundant_with ${keepType}]->${target}`,
          before,
          { kept: keepType }
        );

        await tx.run(
          `MATCH (a:LatticeNode { id: $source })-[r:CONNECTION { type: $removeType }]->(b:LatticeNode { id: $target })
           DELETE r`,
          { source, target, removeType }
        );
        log.info("collapsed redundant relation (LLM-confirmed)", { source, target, removed: removeType, kept: keepType });
        return true;
      })
    )
  );
}

/** Run one redundancy pass. Returns the number of edges collapsed. */
export async function runRedundancyHealer(): Promise<number> {
  const groups = await detect();
  if (groups.length === 0) return 0;

  const memo = await loadMemo();
  let judgeCalls = 0;
  let collapsed = 0;

  for (const g of groups) {
    const removed = new Set<string>(); // types removed from this group this cycle
    for (let i = 0; i < g.rels.length; i++) {
      for (let j = i + 1; j < g.rels.length; j++) {
        const a = g.rels[i];
        const b = g.rels[j];
        if (a.type === b.type) continue; // same type = handled by MERGE; not our concern
        if (removed.has(a.type) || removed.has(b.type)) continue;

        const key = pairMemoKey(g.source, g.target, a, b);
        if (memo.has(key)) continue;

        if (judgeCalls >= config.redundancyBudgetPerCycle) {
          log.info("redundancy judge budget reached; remaining pairs deferred", {
            budget: config.redundancyBudgetPerCycle,
          });
          return collapsed;
        }
        judgeCalls += 1;

        let redundant: boolean;
        try {
          redundant = await judgeRedundantRelation({
            sourceLabel: g.sourceLabel,
            targetLabel: g.targetLabel,
            typeA: a.type,
            descA: a.desc,
            typeB: b.type,
            descB: b.desc,
          });
        } catch (err) {
          // LLM unreachable -> fail safe: keep both edges, don't memo (retry next cycle).
          log.warn("redundancy judge failed; keeping both edges", { err: (err as Error).message });
          continue;
        }

        if (!redundant) {
          await saveMemo(key);
          memo.add(key);
          continue;
        }

        // Keep higher priority; tie-break on newer doc_ts.
        let keep = a;
        let drop = b;
        const pa = priorityOf(a.type);
        const pb = priorityOf(b.type);
        if (pb < pa || (pb === pa && b.docTs > a.docTs)) {
          keep = b;
          drop = a;
        }

        if (await collapse(g.source, g.target, drop.type, keep.type)) {
          removed.add(drop.type);
          collapsed += 1;
        }
      }
    }
  }

  if (judgeCalls > 0) log.info("redundancy pass complete", { groups: groups.length, judgeCalls, collapsed });
  return collapsed;
}
