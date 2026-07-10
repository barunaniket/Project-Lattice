/**
 * Healer: causal-subgraph derivation (judge-gated).
 *
 * The reasoner derives what FOLLOWS from facts; this derives what CAUSED what. It looks for a deliberate
 * CHANGE (an INTERVENTION edge on entity X) followed, within a window, by a change on a DOWNSTREAM
 * dependent Y (something that DEPENDS_ON / IS_SUBCOMPONENT_OF X). Correlation isn't causation, so each
 * (cause → effect) pair is only a CANDIDATE; `judgeCausalLink` must confirm a plausible mechanism before
 * we assert a `(:LatticeNode)-[:CAUSES]->(:LatticeNode)` link.
 *
 * Same discipline as every other healer: detection produces candidates; the judge confirms; the write is
 * atomic + audited (kind 'causal') + reversible (deletes the :CAUSES edge); on judge error → fail safe
 * (no link, no memo). Causal links carry the LOWEST authority — they are the brain's own inference.
 *
 * This is the substrate impact.ts reads for predictive "last time an X like this changed, Y broke".
 */

import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { config } from "../config.js";
import { judgeCausalLink, type JudgeVerdict } from "../llm.js";
import { recordHeal, loadRevertedRefs, type CausalBefore } from "../heal-audit.js";
import { provenanceFor } from "../provenance.js";
import { markNodesDirty } from "./heal-scope.js";
import { fullHealContext, inScope, type HealContext } from "./heal-context.js";
import { edgeTypesWithTrait } from "../traits.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:causal");

const DAY_MS = 24 * 60 * 60_000;

interface Candidate {
  cause: string;
  causeLabel: string;
  causeDesc: string | null;
  causeDate: string | null;
  causeTs: number;
  effect: string;
  effectLabel: string;
  effectType: string;
  effectDesc: string | null;
  effectDate: string | null;
  effectTs: number;
  link: string; // dependency relation connecting effect -> cause
}

function memoKey(c: Candidate): string {
  return `${c.cause}=>${c.effect}`;
}
function auditRef(c: Candidate): string {
  return `${c.cause}-[CAUSES]->${c.effect}`;
}
function lagDays(c: Candidate): number {
  return Math.max(0, Math.round((c.effectTs - c.causeTs) / DAY_MS));
}

/** Find (intervention on X) → (change on a downstream dependent Y within the window) candidates. */
async function detect(scope: Set<string> | null): Promise<Candidate[]> {
  const windowMs = config.causalWindowDays * DAY_MS;
  // Trait-driven type sets (v0 core: triggerTypes=['INTERVENTION'], propagateTypes=['DEPENDS_ON','IS_SUBCOMPONENT_OF']).
  // Note: the trigger set is a bound WHERE filter, not an inline {type:...} map — Memgraph can't bind a
  // param inside a relationship pattern, and `iv.type IN ['INTERVENTION']` ≡ the old `{type:'INTERVENTION'}`.
  const triggerTypes = edgeTypesWithTrait("CAUSAL_TRIGGER");
  const propagateTypes = edgeTypesWithTrait("PROPAGATES_IMPACT");
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (actor:LatticeNode)-[iv:CONNECTION]->(x:LatticeNode)
       WHERE iv.type IN $triggerTypes AND iv.doc_ts IS NOT NULL AND iv.doc_ts > 0 AND x.status = 'active'
       MATCH (y:LatticeNode)-[dep:CONNECTION]->(x)
       WHERE dep.type IN $propagateTypes AND y.id <> x.id AND y.status = 'active'
       MATCH (y)-[chg:CONNECTION]-(w:LatticeNode)
       WHERE w.id <> x.id AND NOT chg.type IN $triggerTypes
         AND chg.doc_ts > iv.doc_ts AND chg.doc_ts <= iv.doc_ts + $windowMs
         AND NOT (x)-[:CAUSES]->(y)
       RETURN DISTINCT x.id AS cause, x.label AS causeLabel, iv.description AS causeDesc,
              iv.document_date AS causeDate, iv.doc_ts AS causeTs,
              y.id AS effect, y.label AS effectLabel, dep.type AS link,
              chg.type AS effectType, chg.description AS effectDesc,
              chg.document_date AS effectDate, chg.doc_ts AS effectTs`,
      { windowMs, triggerTypes, propagateTypes }
    );
    const all = res.records.map((r) => ({
      cause: r.get("cause") as string,
      causeLabel: r.get("causeLabel") as string,
      causeDesc: (r.get("causeDesc") ?? null) as string | null,
      causeDate: (r.get("causeDate") ?? null) as string | null,
      causeTs: Number(r.get("causeTs") ?? 0),
      effect: r.get("effect") as string,
      effectLabel: r.get("effectLabel") as string,
      effectType: r.get("effectType") as string,
      effectDesc: (r.get("effectDesc") ?? null) as string | null,
      effectDate: (r.get("effectDate") ?? null) as string | null,
      effectTs: Number(r.get("effectTs") ?? 0),
      link: r.get("link") as string,
    }));
    // Dirty-set scoping: only consider candidates touching a changed region (full scan when scope=null).
    return all.filter((c) => inScope({ scope } as HealContext, c.cause, c.effect));
  });
}

async function loadMemo(): Promise<Set<string>> {
  // TTL: a settled "no causal link" is re-judged after this window so a wrong/low-confidence verdict
  // self-corrects. (created_at was written but never read — the self-correction was missing.)
  const cutoff = Date.now() - config.causalMemoTtlMs;
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:NonCausalPair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}
async function saveMemo(key: string): Promise<void> {
  await withSession((s) => s.run(`MERGE (p:NonCausalPair { key: $key }) SET p.created_at = $now`, { key, now: Date.now() }));
}

/** Atomically assert a confirmed causal link + its audit record. Returns true if it acted. */
async function commit(c: Candidate, reasoning: JudgeVerdict): Promise<boolean> {
  const prov = provenanceFor("inferred", "causal");
  const lag = lagDays(c);
  return graphMutationLock
    .runExclusive(() =>
      withSession((session) =>
        session.executeWrite(async (tx) => {
          const check = await tx.run(
            `MATCH (a:LatticeNode { id: $cause }), (b:LatticeNode { id: $effect })
             WHERE a.status = 'active' AND b.status = 'active'
             OPTIONAL MATCH (a)-[r:CAUSES]->(b)
             RETURN count(r) AS existing`,
            { cause: c.cause, effect: c.effect }
          );
          const rec = check.records[0];
          if (!rec) return false; // an endpoint vanished since detection
          if (Number(rec.get("existing")) > 0) return false; // already linked

          await tx.run(
            `MATCH (a:LatticeNode { id: $cause }), (b:LatticeNode { id: $effect })
             CREATE (a)-[r:CAUSES]->(b)
             SET r.created_at = timestamp(), r.lag_days = $lag, r.confidence = $confidence,
                 r.cause_change = $causeChange, r.effect_change = $effectChange,
                 r.source_class = $sourceClass, r.source_authority = $sourceAuthority`,
            {
              cause: c.cause,
              effect: c.effect,
              lag,
              confidence: reasoning.confidence,
              causeChange: c.causeDesc ?? `intervention on ${c.causeLabel}`,
              effectChange: `${c.effectType}: ${c.effectDesc ?? c.effectLabel}`,
              sourceClass: prov.sourceClass,
              sourceAuthority: prov.sourceAuthority,
            }
          );
          const before: CausalBefore = { cause: c.cause, effect: c.effect };
          await recordHeal(tx, "causal", auditRef(c), before, { lagDays: lag, link: c.link }, reasoning);
          log.info("asserted causal link (LLM-confirmed)", { cause: c.cause, effect: c.effect, lag });
          return true;
        })
      )
    )
    .then(async (acted) => {
      if (acted) await markNodesDirty([c.cause, c.effect]);
      return acted;
    });
}

/** Run one causal-analysis pass. Returns the number of causal links asserted. */
export async function runCausalAnalysis(ctx?: HealContext): Promise<number> {
  if (!config.causalEnabled) return 0;
  const cx = ctx ?? fullHealContext(config.causalBudgetPerCycle);
  const candidates = await detect(cx.scope);
  cx.report.candidates = candidates.length;
  if (candidates.length === 0) return 0;

  const [memo, revertedRefs] = await Promise.all([loadMemo(), loadRevertedRefs()]);
  let judgeCalls = 0;
  let linked = 0;

  for (const c of candidates) {
    const key = memoKey(c);
    if (memo.has(key)) continue; // already judged COINCIDENT
    const ref = auditRef(c);
    if (revertedRefs.has(ref) || cx.frozen.has(ref)) continue; // human reverted or damper froze it
    if (judgeCalls >= cx.budget) {
      log.info("causal judge budget reached", { budget: cx.budget });
      break;
    }

    let trace: JudgeVerdict;
    try {
      trace = await judgeCausalLink({
        cause: `${c.causeLabel}: ${c.causeDesc ?? "deliberate change"} (${c.causeDate ?? "?"})`,
        effect: `${c.effectLabel} — ${c.effectType}: ${c.effectDesc ?? ""} (${c.effectDate ?? "?"})`,
        link: `${c.effectLabel} -[${c.link}]-> ${c.causeLabel}`,
        lagDays: lagDays(c),
      });
    } catch (err) {
      // LLM unreachable -> fail safe: assert nothing, don't memo (retry next cycle).
      log.warn("causal judge failed; asserting no link", { err: (err as Error).message });
      continue;
    }
    judgeCalls += 1;

    if (!trace.verdict) {
      // Only settle a CONFIDENT "no link"; an unparseable judge (confidence:0) is re-judged next cycle.
      if (trace.confidence > 0) {
        await saveMemo(key);
        memo.add(key);
      }
      continue;
    }
    if (await commit(c, trace)) linked += 1;
  }

  cx.report.judgeCalls = judgeCalls;
  cx.report.mutations = linked;
  if (judgeCalls > 0) log.info("causal pass complete", { candidates: candidates.length, judgeCalls, linked });
  return linked;
}
