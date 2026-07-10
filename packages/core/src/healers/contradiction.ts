/**
 * The contradiction healer — semantic consistency beyond structural dedup.
 *
 * dedup/redundancy collapse edges that are the SAME fact. This healer finds two DISTINCT active
 * facts that genuinely CONFLICT (cannot both be true now). The cheap structural trigger is a
 * reciprocal edge of an asymmetric relation type — X OVERRIDES Y while Y OVERRIDES X, or X is a
 * subcomponent of Y while Y is a subcomponent of X — which is almost always a contradiction. A judge
 * (judgeContradiction) confirms before any change; on judge error we fail safe.
 *
 * What a CONFIRMED conflict becomes (§2.2 argumentation):
 *   - clear authority winner (gap >= contradictionRetireAuthorityGap) -> retire the weaker side,
 *     best-source-wins (lower authority, then older). Audited + reversible, as before.
 *   - similar authority -> LINK-AND-FLAG (the default): keep BOTH facts and record an open
 *     :Contradiction with per-side :Argument nodes + a derived CONTRADICTS marker edge
 *     (contradictions.ts). A human or a later supersession resolves it — a legitimate disagreement
 *     is information, not noise.
 */

import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { recordHeal, loadRevertedRefs, type RetireBefore } from "../heal-audit.js";
import { judgeContradiction, type JudgeVerdict } from "../llm.js";
import { edgeKey } from "../database.js";
import { markNodesDirty } from "./heal-scope.js";
import { fullHealContext, confirmedJudge, type HealContext } from "./heal-context.js";
import {
  contradictionAction,
  contradictionPairKey,
  linkContradiction,
  loadOpenContradictionKeys,
  autoResolveSettled,
  sweepStatedContradictions,
} from "../contradictions.js";
import { config } from "../config.js";
import { edgeTypesWithTrait } from "../traits.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:contradiction");

// Asymmetric relations (ASYMMETRIC trait): a reciprocal pair of the same type is a strong contradiction
// candidate. Trait-driven (v0 core: OVERRIDES, IS_SUBCOMPONENT_OF, DEPENDS_ON) — a new domain's asymmetric
// edge participates without a healer code change.

interface Conflict {
  aId: string;
  aLabel: string;
  bId: string;
  bLabel: string;
  type: string;
  descAB: string | null;
  authAB: number | null;
  docTsAB: number;
  descBA: string | null;
  authBA: number | null;
  docTsBA: number;
}

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/** Memo key for a confirmed-coexisting reciprocal pair (order-independent). */
function pairKey(c: Conflict): string {
  return contradictionPairKey(c.aId, c.type, c.bId);
}

/** Find reciprocal active edges of an asymmetric type (read-only). */
async function detect(scope?: Set<string> | null): Promise<Conflict[]> {
  const scopeArr = scope && scope.size > 0 ? [...scope] : null;
  const scopeClause = scopeArr ? "AND (a.id IN $scope OR b.id IN $scope)" : "";
  const asymmetric = edgeTypesWithTrait("ASYMMETRIC"); // v0 core: OVERRIDES, IS_SUBCOMPONENT_OF, DEPENDS_ON
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (a:LatticeNode)-[r1:CONNECTION]->(b:LatticeNode),
            (b)-[r2:CONNECTION]->(a)
      WHERE r1.type = r2.type AND r1.type IN $types
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND coalesce(r1.inferred, false) = false AND coalesce(r2.inferred, false) = false
        AND a.status = 'active' AND b.status = 'active'
        AND a.id < b.id
        ${scopeClause}
      RETURN a.id AS aId, a.label AS aLabel, b.id AS bId, b.label AS bLabel, r1.type AS type,
             r1.description AS descAB, r1.source_authority AS authAB, coalesce(r1.doc_ts, 0) AS docTsAB,
             r2.description AS descBA, r2.source_authority AS authBA, coalesce(r2.doc_ts, 0) AS docTsBA
      `,
      { types: asymmetric, inf: config.validToInfinity, scope: scopeArr }
    );
    return res.records.map((r) => ({
      aId: r.get("aId"),
      aLabel: r.get("aLabel"),
      bId: r.get("bId"),
      bLabel: r.get("bLabel"),
      type: r.get("type"),
      descAB: r.get("descAB") ?? null,
      authAB: r.get("authAB") != null ? Number(r.get("authAB")) : null,
      docTsAB: Number(r.get("docTsAB") ?? 0),
      descBA: r.get("descBA") ?? null,
      authBA: r.get("authBA") != null ? Number(r.get("authBA")) : null,
      docTsBA: Number(r.get("docTsBA") ?? 0),
    }));
  });
}

async function loadMemo(): Promise<Set<string>> {
  // TTL: only memos newer than the cutoff are "settled"; expired ones drop so the pair is re-judged —
  // a wrong/low-confidence COEXIST verdict self-corrects instead of being permanent. (The created_at was
  // written but never read here — the self-correction the other healers have was missing.)
  const cutoff = Date.now() - config.coexistMemoTtlMs;
  return withSession(async (s) => {
    const res = await s.run(`MATCH (p:CoexistEdgePair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function memoize(key: string): Promise<void> {
  // SET (not ON CREATE SET) so a re-confirmed COEXIST refreshes its TTL clock.
  await withSession((s) => s.run(`MERGE (p:CoexistEdgePair { key: $key }) SET p.created_at = $now`, { key, now: Date.now() }));
}

/** Pick which of the reciprocal edges to retire: lower authority, then older, then the b->a edge. */
function chooseVictim(c: Conflict): { source: string; target: string } {
  const ab = { source: c.aId, target: c.bId };
  const ba = { source: c.bId, target: c.aId };
  const authAB = c.authAB ?? -1;
  const authBA = c.authBA ?? -1;
  if (authAB !== authBA) return authAB < authBA ? ab : ba;
  if (c.docTsAB !== c.docTsBA) return c.docTsAB < c.docTsBA ? ab : ba;
  return ba; // deterministic tie-break
}

/** Retire one edge of a confirmed contradiction, atomically + audited. */
async function retire(
  c: Conflict,
  victim: { source: string; target: string },
  reasoning: JudgeVerdict
): Promise<boolean> {
  const targetRef = edgeKey(victim.source, c.type, victim.target);
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const res = await tx.run(
          `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
           WHERE r.valid_to = $inf
           SET r.valid_to = $today
           RETURN count(r) AS n`,
          { source: victim.source, type: c.type, target: victim.target, inf: config.validToInfinity, today: todayIso() }
        );
        if (Number(res.records[0]?.get("n") ?? 0) === 0) return false;
        const before: RetireBefore = {
          source: victim.source,
          type: c.type,
          target: victim.target,
          prevValidTo: config.validToInfinity,
        };
        await recordHeal(tx, "contradiction", targetRef, before, { kept: `${c.type} (other direction)` }, reasoning);
        return true;
      })
    )
  ).then(async (ok) => {
    if (ok) await markNodesDirty([victim.source, victim.target]);
    return ok;
  });
}

/** Stakes of a conflict = the highest authority involved (retiring a high-authority fact is risky). */
function stakes(c: Conflict): number {
  return Math.max(c.authAB ?? 0, c.authBA ?? 0);
}

export async function runContradictionHealer(ctx?: HealContext): Promise<number> {
  const cx = ctx ?? fullHealContext(config.contradictionBudgetPerCycle);

  // Argumentation-layer housekeeping first (cheap, judge-free): materialize records for CONTRADICTS
  // edges the extractor emitted, and close records whose underlying facts have since moved on.
  await sweepStatedContradictions();
  await autoResolveSettled();

  // Scope pushed into detection Cypher (no full-graph scan on a settled graph).
  const conflicts = await detect(cx.scope);
  // Rank: judge the highest-authority conflicts first (best use of a limited budget).
  conflicts.sort((a, b) => stakes(b) - stakes(a));
  cx.report.candidates = conflicts.length;
  if (conflicts.length === 0) return 0;

  const [memo, revertedRefs, openKeys] = await Promise.all([
    loadMemo(),
    loadRevertedRefs(),
    loadOpenContradictionKeys(),
  ]);
  let judgeCalls = 0;
  let retired = 0;
  let linked = 0;

  for (const c of conflicts) {
    const key = pairKey(c);
    if (memo.has(key)) continue; // confirmed-coexisting before
    if (openKeys.has(key)) continue; // already flagged — a human owns the verdict now
    const refAB = edgeKey(c.aId, c.type, c.bId);
    const refBA = edgeKey(c.bId, c.type, c.aId);
    const markerRef = edgeKey(c.aId, "CONTRADICTS", c.bId);
    if (revertedRefs.has(refAB) || revertedRefs.has(refBA)) continue; // human reverted this pair
    if (revertedRefs.has(markerRef)) continue; // human reverted a previous LINK on this pair
    if (cx.frozen.has(refAB) || cx.frozen.has(refBA)) continue; // flapping — frozen for review

    if (judgeCalls >= cx.budget) {
      log.info("contradiction budget reached", { budget: cx.budget });
      break;
    }

    let verdict: boolean;
    let calls: number;
    let trace: JudgeVerdict;
    try {
      // High-authority conflicts are high-stakes — escalate to a majority vote before retiring a fact.
      ({ verdict, calls, trace } = await confirmedJudge(
        () =>
          judgeContradiction({
            statementA: `"${c.aLabel}" -[${c.type}]-> "${c.bLabel}": ${c.descAB ?? ""}`,
            statementB: `"${c.bLabel}" -[${c.type}]-> "${c.aLabel}": ${c.descBA ?? ""}`,
            authorityA: c.authAB,
            authorityB: c.authBA,
          }),
        stakes(c) >= 0.8,
        cx.escalateSamples
      ));
    } catch (err) {
      log.warn("contradiction judge failed; keeping both", { err: (err as Error).message });
      continue; // fail safe — no retirement, no memo
    }
    judgeCalls += calls;

    if (!verdict) {
      // Only settle on a CONFIDENT negative. An unparseable judge response fails safe to confidence:0;
      // memoizing that would freeze the pair on a non-answer — skip the memo and re-judge next cycle.
      if (trace.confidence > 0) {
        await memoize(key);
        memo.add(key);
      }
      continue;
    }

    // Confirmed conflict. Clear authority winner -> retire the weaker side (best-source-wins).
    // Similar authority -> link-and-flag: keep both, record the disagreement for a human.
    if (contradictionAction(c.authAB, c.authBA) === "retire") {
      if (await retire(c, chooseVictim(c), trace)) retired += 1;
    } else {
      const cid = await linkContradiction({
        aId: c.aId,
        aLabel: c.aLabel,
        bId: c.bId,
        bLabel: c.bLabel,
        type: c.type,
        positionA: `"${c.aLabel}" -[${c.type}]-> "${c.bLabel}": ${c.descAB ?? ""}`,
        reasoningA: c.descAB,
        authorityA: c.authAB,
        dateA: null,
        positionB: `"${c.bLabel}" -[${c.type}]-> "${c.aLabel}": ${c.descBA ?? ""}`,
        reasoningB: c.descBA,
        authorityB: c.authBA,
        dateB: null,
        trace,
      });
      if (cid !== null) {
        linked += 1;
        openKeys.add(key);
      }
    }
  }

  cx.report.judgeCalls = judgeCalls;
  cx.report.mutations = retired + linked;
  if (judgeCalls > 0)
    log.info("contradiction pass complete", { conflicts: conflicts.length, judgeCalls, retired, linked });
  return retired + linked;
}
