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
import { judgeRedundantRelation, type JudgeVerdict } from "../llm.js";
import { recordHeal, IntegrityBefore, EdgeSnapshot } from "../heal-audit.js";
import { markNodesDirty } from "./heal-scope.js";
import { fullHealContext, type HealContext } from "./heal-context.js";
import { edgeSpecificity, edgeTypesWithTrait } from "../traits.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:redundancy");

// When two edges are judged redundant we keep the more SPECIFIC type (trait-driven `edgeSpecificity` —
// v0 core order OVERRIDES > RESPONSIBLE_FOR > HAS_RULE > IS_SUBCOMPONENT_OF > TRIGGERS > DEPENDS_ON,
// unlisted = least specific); tie-break: newer doc_ts.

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
async function detect(scope?: Set<string> | null): Promise<Group[]> {
  const scopeArr = scope && scope.size > 0 ? [...scope] : null;
  const scopeClause = scopeArr ? "AND (a.id IN $scope OR b.id IN $scope)" : "";
  const argumentative = edgeTypesWithTrait("ARGUMENTATIVE"); // v0 core: ['CONTRADICTS']
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      // A stated disagreement (ARGUMENTATIVE trait, e.g. CONTRADICTS) is argumentation-layer data,
      // never a redundancy candidate.
      WHERE r.valid_to = $inf AND coalesce(r.inferred, false) = false
        AND NOT r.type IN $argumentative
        ${scopeClause}
      WITH a, b, collect({ type: r.type, desc: r.description, docTs: coalesce(r.doc_ts, 0) }) AS rels
      WHERE size(rels) > 1
      RETURN a.id AS source, a.label AS sourceLabel, b.id AS target, b.label AS targetLabel, rels
      `,
      { inf: config.validToInfinity, scope: scopeArr, argumentative }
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
  // TTL: re-judge settled "distinct relations" pairs after a window so a wrong verdict self-corrects.
  const cutoff = Date.now() - config.nonRedundantMemoTtlMs;
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:NonRedundantPair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveMemo(key: string): Promise<void> {
  // SET (not ON CREATE SET) so a re-confirmation refreshes the TTL clock.
  await withSession((s) =>
    s.run(`MERGE (p:NonRedundantPair { key: $key }) SET p.created_at = $now`, { key, now: Date.now() })
  );
}

/** Atomically remove the redundant edge of `removeType`, audited & reversible. */
async function collapse(
  source: string,
  target: string,
  removeType: string,
  keepType: string,
  reasoning: JudgeVerdict
): Promise<boolean> {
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
          { kept: keepType },
          reasoning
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
export async function runRedundancyHealer(ctx?: HealContext): Promise<number> {
  const cx = ctx ?? fullHealContext(config.redundancyBudgetPerCycle);
  // Scope pushed into detection Cypher (no full-graph scan on a settled graph).
  const groups = await detect(cx.scope);
  cx.report.candidates = groups.length;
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

        if (judgeCalls >= cx.budget) {
          log.info("redundancy judge budget reached; remaining pairs deferred", { budget: cx.budget });
          cx.report.judgeCalls = judgeCalls;
          cx.report.mutations = collapsed;
          return collapsed;
        }
        judgeCalls += 1;

        let redundant: boolean;
        let trace: JudgeVerdict;
        try {
          trace = await judgeRedundantRelation({
            sourceLabel: g.sourceLabel,
            targetLabel: g.targetLabel,
            typeA: a.type,
            descA: a.desc,
            typeB: b.type,
            descB: b.desc,
          });
          redundant = trace.verdict;
        } catch (err) {
          // LLM unreachable -> fail safe: keep both edges, don't memo (retry next cycle).
          log.warn("redundancy judge failed; keeping both edges", { err: (err as Error).message });
          continue;
        }

        if (!redundant) {
          // Only settle a CONFIDENT non-redundant verdict; an unparseable judge (confidence:0) re-judges.
          if (trace.confidence > 0) {
            await saveMemo(key);
            memo.add(key);
          }
          continue;
        }

        // Keep the more SPECIFIC type; tie-break on newer doc_ts.
        let keep = a;
        let drop = b;
        const specA = edgeSpecificity(a.type);
        const specB = edgeSpecificity(b.type);
        if (specB > specA || (specB === specA && b.docTs > a.docTs)) {
          keep = b;
          drop = a;
        }

        if (await collapse(g.source, g.target, drop.type, keep.type, trace)) {
          await markNodesDirty([g.source, g.target]);
          removed.add(drop.type);
          collapsed += 1;
        }
      }
    }
  }

  cx.report.judgeCalls = judgeCalls;
  cx.report.mutations = collapsed;
  if (judgeCalls > 0) log.info("redundancy pass complete", { groups: groups.length, judgeCalls, collapsed });
  return collapsed;
}
