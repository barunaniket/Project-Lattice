/**
 * The reasoner — the brain's inference + belief-revision layer.
 *
 * This is the system's most dangerous capability: it asserts edges NOBODY wrote, derived from the
 * structure of stated facts. It is safe ONLY because every derivation is gated exactly like the
 * other healers:
 *   - detection is read-only and structural (multi-hop patterns);
 *   - an LLM judge (judgeInference) must CONFIRM the conclusion validly and usefully follows — on a
 *     judge error we fail safe (no inference, no memo);
 *   - the commit is atomic under the graph mutation lock, audited as a :HealEvent, and reversible;
 *   - inferred edges enter at the LOWEST authority, so any stated fact outranks them and a later
 *     stated assertion PROMOTES them to facts (database.ts edge upsert clears `inferred`).
 *
 * Belief revision (reviseBeliefs) is the other half: an inference is only as true as its premises,
 * so when any premise edge is retired or merged away, the derived edge is retired too. This keeps
 * the derived layer continuously reconciled with the fact layer instead of rotting.
 */

import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import {
  recordHeal,
  loadRevertedRefs,
  type InferenceBefore,
  type RetireBefore,
} from "../heal-audit.js";
import { judgeInference, type JudgeVerdict } from "../llm.js";
import { edgeKey, docTimestamp } from "../database.js";
import { provenanceFor } from "../provenance.js";
import { markNodesDirty } from "./heal-scope.js";
import { fullHealContext, confirmedJudge, type HealContext } from "./heal-context.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:reasoner");

interface Candidate {
  source: string;
  sourceLabel: string;
  target: string;
  targetLabel: string;
  /** Edge type to assert. */
  relationType: string;
  inferenceType: "transitive" | "ownership";
  /** Human-readable premise statements (for the judge). */
  premises: string[];
  /** Premise edge keys (edgeKey) — drive belief revision. */
  derivedFrom: string[];
  description: string;
  /** Identity of the inferred edge: also the audit target_ref + memo key. */
  targetRef: string;
}

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/**
 * Detect first-order inference candidates from STATED facts only (premises must be non-inferred, so
 * the brain never builds chains of chains in one pass — multi-step conclusions emerge gradually as
 * each layer is confirmed). Read-only.
 */
async function detect(scope?: Set<string> | null): Promise<Candidate[]> {
  const inf = config.validToInfinity;
  const scopeArr = scope && scope.size > 0 ? [...scope] : null;
  const transitiveScope = scopeArr ? "AND (a.id IN $scope OR b.id IN $scope OR c.id IN $scope)" : "";
  const ownershipScope = scopeArr ? "AND (p.id IN $scope OR parent.id IN $scope OR child.id IN $scope)" : "";
  return withSession(async (session) => {
    // 1) Transitive dependency: A depends on B, B depends on C  =>  A depends on C.
    const transitive = await session.run(
      `
      MATCH (a:LatticeNode)-[r1:CONNECTION { type: 'DEPENDS_ON' }]->(b:LatticeNode),
            (b)-[r2:CONNECTION { type: 'DEPENDS_ON' }]->(c:LatticeNode)
      WHERE a.status = 'active' AND b.status = 'active' AND c.status = 'active'
        AND a.id <> c.id
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND coalesce(r1.inferred, false) = false AND coalesce(r2.inferred, false) = false
        AND NOT (a)-[:CONNECTION { type: 'DEPENDS_ON' }]->(c)
        ${transitiveScope}
      RETURN DISTINCT a.id AS source, a.label AS sourceLabel, c.id AS target, c.label AS targetLabel,
             b.id AS via, b.label AS viaLabel
      `,
      { inf, scope: scopeArr }
    );

    // 2) Ownership propagation: Person responsible for Parent, Child is a subcomponent of Parent
    //    =>  Person responsible for Child.
    const ownership = await session.run(
      `
      MATCH (p:LatticeNode)-[r1:CONNECTION { type: 'RESPONSIBLE_FOR' }]->(parent:LatticeNode),
            (child:LatticeNode)-[r2:CONNECTION { type: 'IS_SUBCOMPONENT_OF' }]->(parent)
      WHERE p.status = 'active' AND parent.status = 'active' AND child.status = 'active'
        AND p.id <> child.id
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND coalesce(r1.inferred, false) = false AND coalesce(r2.inferred, false) = false
        AND NOT (p)-[:CONNECTION { type: 'RESPONSIBLE_FOR' }]->(child)
        ${ownershipScope}
      RETURN DISTINCT p.id AS source, p.label AS sourceLabel, child.id AS target, child.label AS targetLabel,
             parent.id AS via, parent.label AS viaLabel
      `,
      { inf, scope: scopeArr }
    );

    const candidates: Candidate[] = [];
    for (const r of transitive.records) {
      const source = r.get("source");
      const target = r.get("target");
      const via = r.get("via");
      candidates.push({
        source,
        sourceLabel: r.get("sourceLabel"),
        target,
        targetLabel: r.get("targetLabel"),
        relationType: "DEPENDS_ON",
        inferenceType: "transitive",
        premises: [
          `"${r.get("sourceLabel")}" DEPENDS_ON "${r.get("viaLabel")}"`,
          `"${r.get("viaLabel")}" DEPENDS_ON "${r.get("targetLabel")}"`,
        ],
        derivedFrom: [edgeKey(source, "DEPENDS_ON", via), edgeKey(via, "DEPENDS_ON", target)],
        description: `Transitive dependency via "${r.get("viaLabel")}" (derived).`,
        targetRef: edgeKey(source, "DEPENDS_ON", target),
      });
    }
    for (const r of ownership.records) {
      const source = r.get("source");
      const target = r.get("target");
      const via = r.get("via");
      candidates.push({
        source,
        sourceLabel: r.get("sourceLabel"),
        target,
        targetLabel: r.get("targetLabel"),
        relationType: "RESPONSIBLE_FOR",
        inferenceType: "ownership",
        premises: [
          `"${r.get("sourceLabel")}" RESPONSIBLE_FOR "${r.get("viaLabel")}"`,
          `"${r.get("targetLabel")}" IS_SUBCOMPONENT_OF "${r.get("viaLabel")}"`,
        ],
        derivedFrom: [
          edgeKey(source, "RESPONSIBLE_FOR", via),
          edgeKey(target, "IS_SUBCOMPONENT_OF", via),
        ],
        description: `Ownership of subcomponent of "${r.get("viaLabel")}" (derived).`,
        targetRef: edgeKey(source, "RESPONSIBLE_FOR", target),
      });
    }
    return candidates;
  });
}

/** Already-rejected inferences (memoized so the judge isn't re-asked every cycle). */
async function loadRejected(): Promise<Set<string>> {
  // TTL: a settled rejection is re-judged after this window so a wrong/low-confidence "not inferable"
  // verdict self-corrects. (created_at was written but never read — the self-correction was missing.)
  const cutoff = Date.now() - config.reasonerMemoTtlMs;
  return withSession(async (s) => {
    const res = await s.run(`MATCH (p:RejectedInference) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function memoizeReject(key: string): Promise<void> {
  // SET (not ON CREATE SET) so a re-confirmed rejection refreshes its TTL clock.
  await withSession((s) => s.run(`MERGE (p:RejectedInference { key: $key }) SET p.created_at = $now`, { key, now: Date.now() }));
}

/**
 * Commit one confirmed inference atomically: re-check under the lock that both endpoints are still
 * active and no edge of that type exists yet, CREATE the inferred edge at lowest authority, and
 * audit it in the same transaction. Returns true if an edge was actually created.
 */
async function commitInference(c: Candidate, reasoning: JudgeVerdict): Promise<boolean> {
  const prov = provenanceFor("inferred", `inference:${c.inferenceType}`);
  const documentDate = todayIso();
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const check = await tx.run(
          `MATCH (s:LatticeNode { id: $source }), (t:LatticeNode { id: $target })
           WHERE s.status = 'active' AND t.status = 'active'
           OPTIONAL MATCH (s)-[r:CONNECTION { type: $type }]->(t)
           RETURN count(r) AS edges`,
          { source: c.source, target: c.target, type: c.relationType }
        );
        const rec = check.records[0];
        if (!rec) return false; // an endpoint vanished/tombstoned since detection
        if (Number(rec.get("edges")) > 0) return false; // a real edge appeared — don't shadow it

        await tx.run(
          `MATCH (s:LatticeNode { id: $source }), (t:LatticeNode { id: $target })
           CREATE (s)-[r:CONNECTION { type: $type }]->(t)
           SET r.created_at = timestamp(), r.updated_at = timestamp(),
               r.description = $description, r.last_source_doc = $sourceRef,
               r.document_date = $documentDate, r.doc_ts = $docTs,
               r.valid_from = $documentDate, r.valid_to = $inf,
               r.source_class = $sourceClass, r.source_authority = $sourceAuthority, r.source_ref = $sourceRef,
               r.source_refs = [], r.corroboration = 0,
               r.inferred = true, r.inference_type = $inferenceType, r.derived_from = $derivedFrom`,
          {
            source: c.source,
            target: c.target,
            type: c.relationType,
            description: c.description,
            documentDate,
            docTs: docTimestamp(documentDate),
            inf: config.validToInfinity,
            sourceClass: prov.sourceClass,
            sourceAuthority: prov.sourceAuthority,
            sourceRef: prov.sourceRef,
            inferenceType: c.inferenceType,
            derivedFrom: c.derivedFrom,
          }
        );
        const before: InferenceBefore = { source: c.source, type: c.relationType, target: c.target };
        await recordHeal(
          tx,
          "inference",
          c.targetRef,
          before,
          { inferenceType: c.inferenceType, derivedFrom: c.derivedFrom },
          reasoning
        );
        return true;
      })
    )
  ).then(async (created) => {
    // Keep the new edge's endpoints in next cycle's dirty scope so belief revision can re-check it.
    if (created) await markNodesDirty([c.source, c.target]);
    return created;
  });
}

/**
 * Belief revision: retire any active inferred edge whose premises no longer ALL hold (a premise was
 * superseded by the timeline healer, merged by dedup, or otherwise no longer active). Deterministic
 * (no judge) — an inference with a dead premise is simply no longer supported. Audited + reversible.
 * Returns the number of inferred edges retired.
 */
export async function reviseBeliefs(): Promise<number> {
  const inf = config.validToInfinity;

  // 1) Load the inferred layer: the lowest-authority derived edges, a small bounded subset of all
  //    edges. Every active inferred edge is checked, exactly as before.
  const inferred = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
       WHERE coalesce(r.inferred, false) = true AND r.valid_to = $inf
       RETURN a.id AS source, r.type AS type, b.id AS target, coalesce(r.derived_from, []) AS derivedFrom`,
      { inf }
    );
    return res.records.map((r) => ({
      source: r.get("source") as string,
      type: r.get("type") as string,
      target: r.get("target") as string,
      derivedFrom: (r.get("derivedFrom") ?? []) as string[],
    }));
  });
  if (inferred.length === 0) return 0;

  // 2) Verify premise liveness with a TARGETED batched lookup of only the premise keys the inferred
  //    layer actually references — instead of materializing the ENTIRE active-edge set every cycle
  //    (the old O(all-edges) scan that did not shrink with the dirty set). Identical orphan
  //    semantics; cost is bounded by the inferred layer, not the whole graph. Premise keys are
  //    `source|type|target` (edgeKey); we re-resolve each against the live graph.
  const premiseKeys = [...new Set(inferred.flatMap((e) => e.derivedFrom))];
  const activeKeys =
    premiseKeys.length === 0
      ? new Set<string>()
      : await withSession(async (session) => {
          const res = await session.run(
            `UNWIND $keys AS pk
             WITH pk, split(pk, '|') AS parts
             MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
             WHERE a.id = parts[0] AND r.type = parts[1] AND b.id = parts[2]
               AND r.valid_to = $inf AND a.status = 'active' AND b.status = 'active'
             RETURN DISTINCT pk AS key`,
            { keys: premiseKeys, inf }
          );
          return new Set(res.records.map((r) => r.get("key") as string));
        });

  const revertedRefs = await loadRevertedRefs();
  let retired = 0;
  for (const e of inferred) {
    const targetRef = edgeKey(e.source, e.type, e.target);
    if (revertedRefs.has(targetRef)) continue; // a human un-retired this — leave it
    // Orphaned if it has no premises, or any premise is no longer an active edge.
    const orphaned = e.derivedFrom.length === 0 || !e.derivedFrom.every((k) => activeKeys.has(k));
    if (!orphaned) continue;

    const ok = await graphMutationLock.runExclusive(() =>
      withSession((session) =>
        session.executeWrite(async (tx) => {
          const res = await tx.run(
            `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
             WHERE coalesce(r.inferred, false) = true AND r.valid_to = $inf
             SET r.valid_to = $today
             RETURN count(r) AS n`,
            { source: e.source, type: e.type, target: e.target, inf, today: todayIso() }
          );
          if (Number(res.records[0]?.get("n") ?? 0) === 0) return false;
          const before: RetireBefore = {
            source: e.source,
            type: e.type,
            target: e.target,
            prevValidTo: config.validToInfinity,
          };
          await recordHeal(tx, "belief_revision", targetRef, before, { reason: "premise_retired" });
          return true;
        })
      )
    );
    if (ok) retired += 1;
  }
  if (retired > 0) log.info("belief revision retired stale inferences", { retired });
  return retired;
}

/**
 * One reasoner pass: first revise beliefs (retire inferences whose premises died), then derive new
 * inferences from current facts (judge-confirmed). Returns total mutations applied.
 */
export async function runReasonerHealer(ctx?: HealContext): Promise<number> {
  if (!config.reasonerEnabled) return 0;
  const c = ctx ?? fullHealContext(config.reasonerBudgetPerCycle);

  // NOTE: belief revision (reviseBeliefs) is now driven UNCONDITIONALLY by runAllHealers every cycle —
  // this healer is throttled by the adaptive controller, so reconciling the derived layer here would
  // starve it on a settled graph. This pass only derives NEW inferences.

  // Scope pushed into detection Cypher (no full-graph scan on a settled graph).
  const candidates = await detect(c.scope);
  c.report.candidates = candidates.length;
  if (candidates.length === 0) return 0;

  const [rejected, revertedRefs] = await Promise.all([loadRejected(), loadRevertedRefs()]);
  let judgeCalls = 0;
  let inferred = 0;

  for (const cand of candidates) {
    if (revertedRefs.has(cand.targetRef) || c.frozen.has(cand.targetRef)) continue; // reverted or flapping
    if (rejected.has(cand.targetRef)) continue; // already judged INVALID
    if (judgeCalls >= c.budget) {
      log.info("reasoner budget reached", { budget: c.budget });
      break;
    }

    let verdict: boolean;
    let calls: number;
    let trace: JudgeVerdict;
    try {
      // Derived edges are the riskiest mutation in the system — always judge with escalation.
      ({ verdict, calls, trace } = await confirmedJudge(
        () =>
          judgeInference({
            subjectLabel: cand.sourceLabel,
            objectLabel: cand.targetLabel,
            relationType: cand.relationType,
            inferenceType: cand.inferenceType,
            premises: cand.premises,
          }),
        true,
        c.escalateSamples
      ));
    } catch (err) {
      log.warn("inference judge failed; deferring", { err: (err as Error).message });
      continue; // fail safe — no inference, no memo, retry next cycle
    }
    judgeCalls += calls;

    if (!verdict) {
      // Only settle a CONFIDENT rejection; an unparseable judge (confidence:0) is re-judged next cycle.
      if (trace.confidence > 0) {
        await memoizeReject(cand.targetRef);
        rejected.add(cand.targetRef);
      }
      continue;
    }
    if (await commitInference(cand, trace)) inferred += 1;
  }

  c.report.judgeCalls = judgeCalls;
  c.report.mutations = inferred;
  if (judgeCalls > 0) {
    log.info("reasoner pass complete", { candidates: candidates.length, judgeCalls, inferred });
  }
  return inferred;
}
