/**
 * Healer: chronological reconciliation (supersession-gated).
 *
 * When the same source asserts the same relationship TYPE to two different targets and both are
 * still open (valid_to = Infinity), the older one MIGHT be superseded — but it might equally be
 * one of many simultaneous, still-true relationships (a gateway can trigger both logs AND a
 * token). So detection only produces CANDIDATES; an LLM (`judgeSupersession`) must confirm the
 * newer relation actually REPLACES the older before we retire it.
 *
 * Failure mode is safe: COEXISTS / uncertainty / error -> no retirement. COEXISTS verdicts are
 * memoized (:CoexistPair) so settled pairs aren't re-judged every cycle. Each retirement is
 * atomic + audited; revert re-opens the window.
 */

import { createHash } from "node:crypto";
import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { config } from "../config.js";
import { judgeSupersession, type JudgeVerdict } from "../llm.js";
import { recordHeal, loadRevertedRefs, TimelineBefore } from "../heal-audit.js";
import { loadOpenBreaches, closeBreach, activeHoldersInto } from "../cardinality.js";
import { markNodesDirty } from "./heal-scope.js";
import { fullHealContext, confirmedJudge, type HealContext } from "./heal-context.js";
import { edgeTypesWithTrait } from "../traits.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:timeline");

interface Candidate {
  // The OLDER edge to retire if the judge confirms supersession.
  retireSource: string;
  retireType: string;
  retireTarget: string;
  newValidFrom: string;
  // Judge framing: a fixed "subject" with an older vs newer related entity.
  pattern: "target" | "source";
  subjectLabel: string; // the entity that stays fixed across the change
  type: string;
  olderLabel: string; // the older related entity (whose edge we'd retire)
  olderDesc: string | null;
  olderDate: string | null;
  newerLabel: string; // the newer related entity that may supersede it
  newerDesc: string | null;
  newerDate: string | null;
  olderAuthority: number | null; // source authority of the older edge (for authority-weighted judging)
  newerAuthority: number | null;
}

function coexistKey(c: Candidate): string {
  return createHash("sha256")
    .update(
      `${c.pattern}|${c.retireSource}|${c.type}|${c.retireTarget}|${c.olderDate}|${c.newerLabel}|${c.newerDate}|${c.olderDesc}|${c.newerDesc}`
    )
    .digest("hex");
}

/**
 * Detect superseded-but-still-open candidate pairs (read only — takes no lock). TWO shapes:
 *   - 'target': same SOURCE asserts the same type to two different targets (the original pattern —
 *     "routing now uses Protocol B instead of Protocol A").
 *   - 'source': two different SOURCES assert the same type to the same TARGET (ownership transfer —
 *     "Anna owns the car", later "Ben owns the car"). The older source's edge is the retire target.
 * Both are only CANDIDATES; judgeSupersession confirms SUPERSEDES vs COEXISTS before any retirement.
 */

/**
 * Relation types that are SINGLE-HOLDER on the TARGET side — a given target should have at most one
 * active source of this type (a system has one responsible owner). Only these generate "source"
 * (same-target / different-source) supersession candidates, i.e. ownership transfers.
 *
 * WHY this filter exists: without it, the source pattern treats EVERY pair of edges into a shared
 * target as a possible takeover. On a hub node (e.g. an EHR that ~everything DEPENDS_ON), that is a
 * combinatorial flood of pairs that are ALL legitimately COEXIST (many dependents, many triggers) —
 * which drowns the judge budget and starves the one genuine ownership transfer for many cycles.
 * Multi-valued-into-a-target types (DEPENDS_ON, TRIGGERS, HAS_RULE, IS_SUBCOMPONENT_OF — a parent has
 * many children) must NEVER be source-pattern candidates; a second one is normal, not a takeover.
 *
 * This is the cheap version of a per-(target_type, edge_type) cardinality constraint; the judge still
 * confirms (a legit primary+backup owner -> COEXISTS), so this only controls which pairs reach the
 * judge, never the verdict. Now TRAIT-driven: the single-holder set is `edgeTypesWithTrait("SINGLE_HOLDER")`
 * (v0 core: RESPONSIBLE_FOR), so a new domain's ownership edge participates without a healer code change.
 */

async function detect(scope?: Set<string> | null): Promise<Candidate[]> {
  // Push the dirty-scope into Cypher (instead of a JS post-filter) so a settled graph isn't scanned
  // end to end every cycle — Memgraph starts from the scoped node ids via the id index.
  const scopeArr = scope && scope.size > 0 ? [...scope] : null;
  const targetScope = scopeArr ? "AND (src.id IN $scope OR dest.id IN $scope OR other.id IN $scope)" : "";
  const sourceScope = scopeArr ? "AND (src1.id IN $scope OR src2.id IN $scope OR dest.id IN $scope)" : "";
  // Trait-driven type sets (v0 core: singleHolder=['RESPONSIBLE_FOR'], argumentative=['CONTRADICTS']).
  const singleHolder = edgeTypesWithTrait("SINGLE_HOLDER");
  const argumentative = edgeTypesWithTrait("ARGUMENTATIVE");
  return withSession(async (session) => {
    const targetRes = await session.run(
      `
      MATCH (src:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
            (src)-[r2:CONNECTION]->(other:LatticeNode)
      // A stated disagreement (ARGUMENTATIVE trait, e.g. CONTRADICTS) is argumentation-layer data,
      // never a supersession candidate.
      WHERE r1.type = r2.type
        AND NOT r1.type IN $argumentative
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND coalesce(r1.inferred, false) = false AND coalesce(r2.inferred, false) = false
        AND r1.doc_ts < r2.doc_ts
        AND dest.id <> other.id
        ${targetScope}
      RETURN src.id AS retireSource, src.label AS subjectLabel, r1.type AS type,
             dest.id AS retireTarget, dest.label AS olderLabel, r1.description AS olderDesc, r1.document_date AS olderDate,
             other.label AS newerLabel, r2.description AS newerDesc, r2.document_date AS newerDate,
             r1.source_authority AS olderAuthority, r2.source_authority AS newerAuthority,
             r2.valid_from AS newValidFrom
      `,
      { inf: config.validToInfinity, scope: scopeArr, argumentative }
    );

    const sourceRes = await session.run(
      `
      MATCH (src1:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
            (src2:LatticeNode)-[r2:CONNECTION]->(dest)
      WHERE r1.type = r2.type
        AND r1.type IN $singleHolder
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND coalesce(r1.inferred, false) = false AND coalesce(r2.inferred, false) = false
        AND r1.doc_ts < r2.doc_ts
        AND src1.id <> src2.id
        ${sourceScope}
      RETURN src1.id AS retireSource, dest.label AS subjectLabel, r1.type AS type,
             dest.id AS retireTarget, src1.label AS olderLabel, r1.description AS olderDesc, r1.document_date AS olderDate,
             src2.label AS newerLabel, r2.description AS newerDesc, r2.document_date AS newerDate,
             r1.source_authority AS olderAuthority, r2.source_authority AS newerAuthority,
             r2.valid_from AS newValidFrom
      `,
      { inf: config.validToInfinity, scope: scopeArr, singleHolder }
    );

    const map = (pattern: "target" | "source") => (r: any): Candidate => ({
      retireSource: r.get("retireSource"),
      retireType: r.get("type"),
      retireTarget: r.get("retireTarget"),
      newValidFrom: r.get("newValidFrom"),
      pattern,
      subjectLabel: r.get("subjectLabel"),
      type: r.get("type"),
      olderLabel: r.get("olderLabel"),
      olderDesc: r.get("olderDesc") ?? null,
      olderDate: r.get("olderDate") ?? null,
      newerLabel: r.get("newerLabel"),
      newerDesc: r.get("newerDesc") ?? null,
      newerDate: r.get("newerDate") ?? null,
      olderAuthority: r.get("olderAuthority") != null ? Number(r.get("olderAuthority")) : null,
      newerAuthority: r.get("newerAuthority") != null ? Number(r.get("newerAuthority")) : null,
    });

    return [...targetRes.records.map(map("target")), ...sourceRes.records.map(map("source"))];
  });
}

async function loadCoexistMemo(): Promise<Set<string>> {
  // Only memos newer than the TTL count as "settled"; expired ones drop out so the pair is re-judged.
  const cutoff = Date.now() - config.coexistMemoTtlMs;
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:CoexistPair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveCoexistMemo(key: string): Promise<void> {
  // Refresh created_at on every confirmation so a still-valid COEXISTS resets its TTL (vs ON CREATE only).
  await withSession((s) =>
    s.run(`MERGE (p:CoexistPair { key: $key }) SET p.created_at = $now`, { key, now: Date.now() })
  );
}

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/** Atomically retire one stale edge + write its audit record. Returns true if it acted. */
async function retire(c: Candidate, reasoning: JudgeVerdict): Promise<boolean> {
  // Guard the retirement date. A cardinality-breach candidate can carry a null/empty/Infinity valid_from
  // (a legacy or undated newer holder). Writing THAT as valid_to would either leave the edge ACTIVE
  // (valid_to = Infinity → a "retired" edge that isn't, so the breach is falsely reported resolved) or
  // corrupt the window (valid_to = "" → an integrity bad_window that then flaps). Fall back to today so
  // the edge is genuinely retired. A normal supersession carries a real date and passes through unchanged.
  const validTo = c.newValidFrom && c.newValidFrom !== config.validToInfinity ? c.newValidFrom : todayIso();
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const res = await tx.run(
          `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
           WHERE r.valid_to = $inf
           SET r.valid_to = $newValidFrom
           RETURN count(r) AS n`,
          {
            source: c.retireSource,
            target: c.retireTarget,
            type: c.retireType,
            inf: config.validToInfinity,
            newValidFrom: validTo,
          }
        );
        if (Number(res.records[0]?.get("n") ?? 0) === 0) return false;

        const before: TimelineBefore = {
          source: c.retireSource,
          target: c.retireTarget,
          type: c.retireType,
          document_date: c.olderDate ?? "",
          prevValidTo: config.validToInfinity,
        };
        await recordHeal(
          tx,
          "timeline",
          `${c.retireSource}-[${c.retireType}]->${c.retireTarget}`,
          before,
          { newValidTo: validTo, pattern: c.pattern, supersededBy: c.newerLabel },
          reasoning
        );
        log.info("retired superseded edge (LLM-confirmed)", {
          pattern: c.pattern,
          source: c.retireSource,
          type: c.retireType,
          target: c.retireTarget,
          supersededBy: c.newerLabel,
        });
        return true;
      })
    )
  ).then(async (acted) => {
    if (acted) await markNodesDirty([c.retireSource, c.retireTarget]);
    return acted;
  });
}

/** Stakes of a retirement = the authority of the edge being retired (retiring a trusted fact is risky). */
function stakes(c: Candidate): number {
  return Math.max(c.olderAuthority ?? 0, c.newerAuthority ?? 0);
}

/** Run one timeline-healing pass. Returns the number of edges retired. */
export async function runTimelineHealer(ctx?: HealContext): Promise<number> {
  const cx = ctx ?? fullHealContext(config.timelineBudgetPerCycle);
  // Scope is pushed into detection Cypher (not a JS post-filter) so we don't scan a settled graph.
  const candidates = await detect(cx.scope);
  // Rank: judge the highest-authority retirements first (best use of budget).
  candidates.sort((a, b) => stakes(b) - stakes(a));
  cx.report.candidates = candidates.length;
  if (candidates.length === 0) return 0;

  const coexistMemo = await loadCoexistMemo();
  const revertedRefs = await loadRevertedRefs(); // pairs a human already un-did — never re-retire (#1)
  const retiredKeys = new Set<string>(); // (source|type|oldTarget) already retired this cycle
  let judgeCalls = 0;
  let healed = 0;

  for (const c of candidates) {
    const edgeKey = `${c.retireSource}|${c.retireType}|${c.retireTarget}`;
    if (retiredKeys.has(edgeKey)) continue;
    const auditRef = `${c.retireSource}-[${c.retireType}]->${c.retireTarget}`;
    // If a human reverted it before, or the damper froze it as flapping, leave it alone.
    if (revertedRefs.has(auditRef) || cx.frozen.has(auditRef)) continue;

    const memo = coexistKey(c);
    if (coexistMemo.has(memo)) continue;

    if (judgeCalls >= cx.budget) {
      log.info("timeline judge budget reached; remaining pairs deferred", { budget: cx.budget });
      break;
    }

    let supersedes: boolean;
    let calls: number;
    let trace: JudgeVerdict;
    try {
      // Retiring a high-authority fact is high-stakes — escalate to a majority vote.
      ({ verdict: supersedes, calls, trace } = await confirmedJudge(
        () =>
          judgeSupersession({
            sourceLabel: c.subjectLabel,
            type: c.type,
            olderTargetLabel: c.olderLabel,
            olderDesc: c.olderDesc,
            olderDate: c.olderDate,
            newerTargetLabel: c.newerLabel,
            newerDesc: c.newerDesc,
            newerDate: c.newerDate,
            olderAuthority: c.olderAuthority,
            newerAuthority: c.newerAuthority,
          }),
        stakes(c) >= 0.8,
        cx.escalateSamples
      ));
    } catch (err) {
      // LLM unreachable -> fail safe: do NOT retire, and do NOT memo (retry next cycle).
      log.warn("supersession judge failed; leaving edge active", { err: (err as Error).message });
      continue;
    }
    judgeCalls += calls;

    if (!supersedes) {
      // Only settle a CONFIDENT COEXIST; an unparseable judge (confidence:0) is re-judged next cycle.
      if (trace.confidence > 0) {
        await saveCoexistMemo(memo);
        coexistMemo.add(memo);
      }
      continue;
    }

    if (await retire(c, trace)) {
      retiredKeys.add(edgeKey);
      healed += 1;
    }
  }

  cx.report.judgeCalls = judgeCalls;
  cx.report.mutations = healed;
  if (judgeCalls > 0) log.info("timeline pass complete", { candidates: candidates.length, judgeCalls, healed });
  return healed;
}

/**
 * Resolve open cardinality breaches (event-driven ownership-transfer detection — see `cardinality.ts`).
 * Runs FIRST in the heal cycle, UNCONDITIONALLY: a breach is a hard structural signal raised at commit
 * time, so it must bypass the dirty-scope/idle heuristics that govern the periodic scan (those can
 * defer a genuine transfer for many cycles on a hub node). Reuses the SAME supersession judge + atomic
 * retire as the periodic pass, so the detect -> judge -> mutate discipline is identical; only the
 * DETECTION is different (a count at commit vs a hub-wide pair scan).
 */
export async function resolveCardinalityBreaches(): Promise<number> {
  if (!config.cardinalityEnabled) return 0;
  const breaches = await loadOpenBreaches(config.cardinalityBudgetPerCycle);
  if (breaches.length === 0) return 0;

  const coexistMemo = await loadCoexistMemo();
  const revertedRefs = await loadRevertedRefs();
  let healed = 0;

  for (const breach of breaches) {
    const holders = await activeHoldersInto(breach.targetId, breach.edgeType); // oldest first
    if (holders.length <= breach.maxActive) {
      await closeBreach(breach.key, "resolved");
      continue;
    }
    // The newest holder is the presumed current one; judge each older holder against it.
    const newest = holders[holders.length - 1];
    for (let i = 0; i < holders.length - 1; i++) {
      const older = holders[i];
      const c: Candidate = {
        retireSource: older.srcId,
        retireType: breach.edgeType,
        retireTarget: breach.targetId,
        newValidFrom: newest.validFrom,
        pattern: "source",
        subjectLabel: newest.destLabel,
        type: breach.edgeType,
        olderLabel: older.srcLabel,
        olderDesc: older.desc,
        olderDate: older.date,
        newerLabel: newest.srcLabel,
        newerDesc: newest.desc,
        newerDate: newest.date,
        olderAuthority: older.authority,
        newerAuthority: newest.authority,
      };
      const auditRef = `${c.retireSource}-[${c.retireType}]->${c.retireTarget}`;
      if (revertedRefs.has(auditRef)) continue;
      const memo = coexistKey(c);
      if (coexistMemo.has(memo)) continue;

      let supersedes: boolean;
      let trace: JudgeVerdict;
      try {
        ({ verdict: supersedes, trace } = await confirmedJudge(
          () =>
            judgeSupersession({
              sourceLabel: c.subjectLabel,
              type: c.type,
              olderTargetLabel: c.olderLabel,
              olderDesc: c.olderDesc,
              olderDate: c.olderDate,
              newerTargetLabel: c.newerLabel,
              newerDesc: c.newerDesc,
              newerDate: c.newerDate,
              olderAuthority: c.olderAuthority,
              newerAuthority: c.newerAuthority,
            }),
          Math.max(c.olderAuthority ?? 0, c.newerAuthority ?? 0) >= 0.8,
          config.healEscalateSamples
        ));
      } catch (err) {
        log.warn("breach supersession judge failed; leaving holders active", { err: (err as Error).message });
        continue;
      }

      if (supersedes) {
        if (await retire(c, trace)) healed += 1;
      } else {
        await saveCoexistMemo(memo);
        coexistMemo.add(memo);
      }
    }
    // Close the breach: 'resolved' if back within the limit, else 'coexist' (the remaining holders were
    // judged to legitimately co-hold — don't keep reprocessing them; a future commit re-opens if needed).
    const remaining = await activeHoldersInto(breach.targetId, breach.edgeType);
    await closeBreach(breach.key, remaining.length <= breach.maxActive ? "resolved" : "coexist");
  }

  if (healed > 0) log.info("cardinality breaches resolved", { healed, breaches: breaches.length });
  return healed;
}
