/**
 * Healer: semantic deduplication (embedding pre-filter + memo + soft-merge).
 *
 * Scaling fix over the original O(n^2)-LLM-calls-every-cycle approach:
 *   1. Bucket active nodes by type.
 *   2. Within a bucket, compute cosine similarity on stored embeddings and only send pairs
 *      above `simThreshold` to the LLM judge.
 *   3. Memoize DISTINCT verdicts as :DistinctPair {key} keyed by ids+label-hashes, so settled
 *      pairs are never re-judged until a label actually changes.
 *   4. Cap LLM judge calls per cycle (dedupBudgetPerCycle).
 *
 * Safety fix: a confirmed duplicate is SOFT-deleted (tombstoned) and its edges remapped to the
 * survivor in a single transaction, with a full before-snapshot recorded for revert. Nothing is
 * hard-deleted.
 */

import { createHash } from "node:crypto";
import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { embed, cosineSimilarity, judgeDuplicate, type JudgeVerdict } from "../llm.js";
import { packEmbedding } from "../embedding-codec.js";
import { config } from "../config.js";
import { recordHeal, DedupBefore, EdgeSnapshot } from "../heal-audit.js";
import { recordAlias } from "../alias.js";
import { markNodesDirty } from "./heal-scope.js";
import { getActiveNodes, evictFromCache } from "./dedup-cache.js";
import { proposeMerge } from "./review-queue.js";
import { prep, GENERIC_LABEL_WORDS, nearDupTokens, numeronymMatch, type Prepped } from "./dedup-prep.js";
import { annCandidatePairs } from "./dedup-ann.js";
import { probeIncrementalCandidates, reindexNode } from "./dedup-index.js";
import { fullHealContext, confirmedJudge, type HealContext } from "./heal-context.js";
import { loadAnchorDupCandidates, clearAnchorDupCandidate } from "./anchor-candidates.js";

// Re-exported so dedup-ann.ts / dedup-index.ts keep importing `Prepped` from here unchanged.
export type { Prepped } from "./dedup-prep.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:dedup");

export interface NodeRow {
  id: string;
  type: string;
  label: string;
  embedding: number[] | null;
  createdAt: number;
}

function labelHash(label: string): string {
  return createHash("sha256").update(label).digest("hex").slice(0, 12);
}

/** Order-independent, label-sensitive memo key for a pair. */
export function memoKey(a: { id: string; label: string }, b: { id: string; label: string }): string {
  const ents = [a, b].sort((x, y) => (x.id < y.id ? -1 : 1));
  return createHash("sha256")
    .update(`${ents[0].id}|${labelHash(ents[0].label)}|${ents[1].id}|${labelHash(ents[1].label)}`)
    .digest("hex");
}

/**
 * Acronym/initialism detector: does one label look like the initials of the other?
 * e.g. "CIS" vs "Customer Identity Service". Catches abbreviation duplicates that the
 * embedding pre-filter misses (a bare acronym isn't vector-similar to its full name).
 */
export function isAcronymPair(labelA: string, labelB: string): boolean {
  const initials = (s: string) =>
    s.trim().split(/\s+/).filter(Boolean).map((w) => w[0]).join("").toUpperCase();
  const letters = (s: string) => s.replace(/[^a-z0-9]/gi, "").toUpperCase();
  const check = (acr: string, full: string): boolean => {
    const a = letters(acr);
    const fullWords = full.trim().split(/\s+/).filter(Boolean);
    return (
      acr.trim().split(/\s+/).length === 1 &&
      fullWords.length >= 2 &&
      a.length >= 2 &&
      a.length <= 6 &&
      a === initials(full)
    );
  };
  return check(labelA, labelB) || check(labelB, labelA);
}

/**
 * Near-duplicate by NAME containment: do the smaller label's meaningful tokens (after dropping
 * generic words like "Service"/"System") fully appear in the larger's? Catches descriptive
 * prefix/suffix dupes ("Billing System" vs "Acme Billing System", "Recommendation Engine" vs
 * "Recommendation Service") that sit just under the cosine threshold. This only WIDENS the candidate
 * set — the LLM judge still decides MATCH/DISTINCT — so an over-inclusive hit (e.g. "Warehouse System"
 * vs "Data Warehouse") just costs one judge call and gets memoized DISTINCT.
 */
export function isNearDuplicate(labelA: string, labelB: string): boolean {
  const toks = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w && !GENERIC_LABEL_WORDS.has(w))
    );
  const A = toks(labelA);
  const B = toks(labelB);
  if (A.size === 0 || B.size === 0) return false;
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  return [...small].every((t) => big.has(t));
}

/**
 * Survivor = oldest node (smallest created_at); tie-break shorter id, then lexicographic id.
 * Deterministic, unlike the original "shorter id" rule.
 */
export function chooseSurvivor<T extends { id: string; createdAt: number }>(a: T, b: T): { survivor: T; duplicate: T } {
  let survivorIsA: boolean;
  if (a.createdAt !== b.createdAt) survivorIsA = a.createdAt < b.createdAt;
  else if (a.id.length !== b.id.length) survivorIsA = a.id.length < b.id.length;
  else survivorIsA = a.id <= b.id;
  return survivorIsA ? { survivor: a, duplicate: b } : { survivor: b, duplicate: a };
}

async function loadDistinctMemo(): Promise<Set<string>> {
  // TTL: only memos newer than the cutoff are "settled". Expired ones drop out so the pair is
  // re-judged — a wrong DISTINCT verdict self-corrects instead of being permanent.
  const cutoff = Date.now() - config.distinctMemoTtlMs;
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:DistinctPair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveDistinctMemo(key: string): Promise<void> {
  // SET (not ON CREATE SET) so a re-confirmed DISTINCT refreshes its TTL clock.
  await withSession((s) =>
    s.run(`MERGE (p:DistinctPair { key: $key }) SET p.created_at = $now`, {
      key,
      now: Date.now(),
    })
  );
}

/** Backfill embeddings for nodes that have a label but no vector (e.g. ingest-time API failure). */
async function backfillEmbeddings(nodes: NodeRow[], budget: number): Promise<number> {
  let used = 0;
  for (const n of nodes) {
    if (used >= budget) break;
    if (n.embedding !== null || !n.label) continue;
    try {
      const vec = await embed(n.label);
      await graphMutationLock.runExclusive(() =>
        withSession((s) =>
          s.run(`MATCH (x:LatticeNode { id: $id }) SET x.embedding = $vec, x.embedding_label = $label`, {
            id: n.id,
            vec: packEmbedding(vec), // stored packed (base64 Float32)
            label: n.label,
          })
        )
      );
      n.embedding = vec;
      reindexNode(prep(n)); // now embeddable — add it to the blocking index (no-op unless ANN on)
      used += 1;
    } catch (err) {
      log.warn("embedding backfill failed", { id: n.id, err: (err as Error).message });
    }
  }
  return used;
}

export interface Candidate {
  a: NodeRow;
  b: NodeRow;
  sim: number;
  /**
   * Set when this pair came from a durable :AnchorDupCandidate (§3.4 anchor-corroborated hand-off).
   * Cleared once the healer reaches a settled verdict (merged, or confidently distinct) so the durable
   * candidate isn't re-injected forever; left in place on a deferral/judge-failure so it retries.
   */
  anchorKey?: string;
}

/**
 * Build above-threshold candidate pairs, highest similarity first.
 * Same-type pairs use simThreshold; DIFFERENT-type pairs use the stricter crossTypeSimThreshold,
 * so the same entity extracted under inconsistent types (e.g. a token typed Condition vs Action)
 * can still be caught and merged, without loosely merging genuinely different concepts.
 *
 * SCALE (exact, no recall change): each node's normalized form + structural keys are precomputed ONCE
 * (`prep`, O(n)) instead of inside the pair loop — the original re-ran normalizeLabel for every pair, so
 * a single label was normalized thousands of times (the scale-harness finding). This is a large
 * constant-factor win that produces the IDENTICAL candidate set. The pair loop itself is still O(n²) in
 * cosine; making it sub-quadratic needs an ANN/LSH index over embeddings and carries a recall tradeoff
 * (a pure-cosine pair with no lexical/structural overlap could be missed) — tracked as the next step in
 * docs/subsystems/SCALE.md, not folded silently into this exact fix.
 */
export function buildCandidates(nodes: NodeRow[], scope?: Set<string> | null, opts?: { ann?: boolean }): Candidate[] {
  // `opts.ann` forces the full-pass strategy (used by the scale harness + recall test to compare both
  // deterministically); production omits it and reads the config flag.
  const useAnn = opts?.ann ?? config.dedupAnnEnabled;
  const prepped = nodes.filter((n) => n.embedding !== null).map(prep);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const pairKey = (a: NodeRow, b: NodeRow) => (a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);

  // The cosine + structural confirm. No dedup HERE: only the scoped loop can reach a pair twice (from
  // both endpoints), so it dedups inline. The full + ANN paths each yield every pair exactly once, so
  // they skip the `seen` Set entirely — CRITICAL at scale: a `seen` over all O(n²) pairs is ~2GB at 10k
  // and OOMs at 100k (a soak finding). Candidate output is unchanged (seen never filtered those paths).
  const evaluate = (a: Prepped, b: Prepped): void => {
    const sim = cosineSimilarity(a.node.embedding as number[], b.node.embedding as number[]);
    const threshold = a.node.type === b.node.type ? config.simThreshold : config.crossTypeSimThreshold;
    // All flags use PRECOMPUTED per-node forms (same semantics as isAcronymPair / isNearDuplicate /
    // isNumeronymPair / normEqual, just not re-derived per pair). Candidate-gen only WIDENS the set — the
    // LLM judge still decides MATCH/DISTINCT — so a stray hit just costs one judge call, never a merge.
    const acronym = (a.acrKey !== null && a.acrKey === b.initKey) || (b.acrKey !== null && b.acrKey === a.initKey);
    const near = nearDupTokens(a.tokens, b.tokens); // "Billing System" ~ "Acme Billing System"
    const numeronym = numeronymMatch(a, b); // "K8s" ~ "Kubernetes"
    const normEqual = a.norm.length > 0 && a.norm === b.norm; // "UserServiceV2" ~ "user_service"
    const flagged = acronym || near || numeronym || normEqual;
    if (sim >= threshold || flagged) candidates.push({ a: a.node, b: b.node, sim: flagged ? Math.max(sim, 0.98) : sim });
  };

  if (scope && scope.size > 0) {
    // Incremental: only compare pairs that TOUCH a changed node. O(|scope| x n) cosines instead of the
    // full O(n^2) — the key scale win, since on a settled graph only a handful of nodes are dirty. A pair
    // with BOTH ends in scope is reached from both loops, so this path (and ONLY this path) dedups via
    // `seen` (bounded by O(|scope|·n), small). (Already sub-quadratic, so ANN is not applied here.)
    const scoped = prepped.filter((p) => scope.has(p.node.id));
    for (const a of scoped) for (const b of prepped) {
      if (a.node.id === b.node.id) continue;
      const key = pairKey(a.node, b.node);
      if (seen.has(key)) continue;
      seen.add(key);
      evaluate(a, b);
    }
  } else if (useAnn) {
    // OPT-IN sub-quadratic full pass: LSH + lexical blocking proposes plausible pairs (already unique);
    // `evaluate` still confirms each with the exact cosine + structural check. Approximate by design.
    for (const [i, j] of annCandidatePairs(prepped)) evaluate(prepped[i], prepped[j]);
  } else {
    // Default: exact full O(n^2) all-pairs pass. i<j visits each pair exactly once — no dedup Set needed.
    for (let i = 0; i < prepped.length; i++) for (let j = i + 1; j < prepped.length; j++) evaluate(prepped[i], prepped[j]);
  }
  candidates.sort((x, y) => y.sim - x.sim);
  return candidates;
}

/**
 * Atomically merge `duplicate` into `survivor`: remap edges, tombstone, audit.
 *
 * `sameAs` (Tier-2 resolution, §3.4): when present, a bitemporal `SAME_AS` equivalence edge
 * `(duplicate)-[:SAME_AS]->(survivor)` is written in the SAME transaction — the durable, auditable
 * record of the judge-confirmed identity claim, created already-retired (valid_from = valid_to = now,
 * "retired when merged"). It carries the judge trace and is stamped with the heal event id so
 * `revertHeal` removes it cleanly. The dedup healer omits `sameAs` (no behavior change).
 */
export async function mergeNodes(
  survivor: NodeRow,
  duplicate: NodeRow,
  reasoning?: JudgeVerdict | null,
  sameAs?: { confidence: number; method: string } | null
): Promise<void> {
  await graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        // 1. Snapshot the duplicate (node props + its edges) for revert.
        const dupProps = (await tx.run(`MATCH (d:LatticeNode { id: $id }) RETURN properties(d) AS p`, {
          id: duplicate.id,
        })).records[0]?.get("p") as Record<string, unknown>;

        const inbound: EdgeSnapshot[] = (
          await tx.run(
            `MATCH (a:LatticeNode)-[r:CONNECTION]->(d:LatticeNode { id: $id })
             RETURN a.id AS from, r.type AS type, properties(r) AS props`,
            { id: duplicate.id }
          )
        ).records.map((r) => ({
          from: r.get("from"),
          to: duplicate.id,
          type: r.get("type"),
          props: r.get("props"),
        }));

        const outbound: EdgeSnapshot[] = (
          await tx.run(
            `MATCH (d:LatticeNode { id: $id })-[r:CONNECTION]->(b:LatticeNode)
             RETURN b.id AS to, r.type AS type, properties(r) AS props`,
            { id: duplicate.id }
          )
        ).records.map((r) => ({
          from: duplicate.id,
          to: r.get("to"),
          type: r.get("type"),
          props: r.get("props"),
        }));

        const before: DedupBefore = {
          duplicateId: duplicate.id,
          survivorId: survivor.id,
          duplicateNode: dupProps,
          inbound,
          outbound,
        };

        // 2. Record the heal first so we can stamp remapped edges with its id.
        const eventId = await recordHeal(
          tx,
          "dedup",
          `${duplicate.id}->${survivor.id}`,
          before,
          { survivorId: survivor.id, duplicateId: duplicate.id },
          reasoning
        );

        // 3. Remap inbound edges (skip would-be self-loops; preserve survivor's existing edges).
        // Pre-MATCH the survivor so MERGE only creates the RELATIONSHIP, never a duplicate node
        // (binding `s` inside the MERGE would let Cypher create a second survivor -> unique-id
        // constraint violation).
        await tx.run(
          `MATCH (s:LatticeNode { id: $survivor })
           MATCH (a:LatticeNode)-[r:CONNECTION]->(d:LatticeNode { id: $dup })
           WHERE a.id <> $survivor
           MERGE (a)-[nr:CONNECTION { type: r.type }]->(s)
             ON CREATE SET nr = properties(r), nr.consolidated_by_event = $eventId
           DELETE r`,
          { dup: duplicate.id, survivor: survivor.id, eventId }
        );

        // 4. Remap outbound edges (survivor pre-matched for the same reason).
        await tx.run(
          `MATCH (s:LatticeNode { id: $survivor })
           MATCH (d:LatticeNode { id: $dup })-[r:CONNECTION]->(b:LatticeNode)
           WHERE b.id <> $survivor
           MERGE (s)-[nr:CONNECTION { type: r.type }]->(b)
             ON CREATE SET nr = properties(r), nr.consolidated_by_event = $eventId
           DELETE r`,
          { dup: duplicate.id, survivor: survivor.id, eventId }
        );

        // 5. Drop any leftover edges between duplicate and survivor (the skipped self-loops).
        await tx.run(`MATCH (d:LatticeNode { id: $dup })-[r:CONNECTION]-() DELETE r`, {
          dup: duplicate.id,
        });

        // 6. Soft-delete: tombstone the duplicate (never hard-deleted).
        await tx.run(
          `MATCH (d:LatticeNode { id: $dup })
           SET d.status = 'tombstoned', d.merged_into = $survivor, d.tombstoned_at = $now`,
          { dup: duplicate.id, survivor: survivor.id, now: Date.now() }
        );

        // 7. (Tier-2 only) Record the bitemporal SAME_AS equivalence edge, stamped with the heal id so
        // the revert removes it. Created already-retired (valid_from = valid_to = now) — the merge that
        // fulfils the claim happens in this same transaction. SAME_AS is a distinct relationship type,
        // so the CONNECTION-only healers/queries never touch it.
        if (sameAs) {
          await tx.run(
            `MATCH (d:LatticeNode { id: $dup }), (s:LatticeNode { id: $survivor })
             CREATE (d)-[:SAME_AS {
               confidence: $confidence, method: $method, judge_trace: $trace,
               valid_from: $now, valid_to: $now, resolved_by_event: $eventId
             }]->(s)`,
            {
              dup: duplicate.id,
              survivor: survivor.id,
              confidence: sameAs.confidence,
              method: sameAs.method,
              trace: reasoning ? JSON.stringify(reasoning) : null,
              now: Date.now(),
              eventId,
            }
          );
        }

        log.info("merged duplicate into survivor", {
          survivor: survivor.id,
          duplicate: duplicate.id,
          eventId,
          sameAs: !!sameAs,
        });
      })
    )
  );
}

/** Run one dedup pass. Returns the number of merges performed. */
export async function runDedupHealer(ctx?: HealContext): Promise<number> {
  const cx = ctx ?? fullHealContext(config.dedupBudgetPerCycle);
  // Scope-before-load: the active set is served from the in-process cache, which re-reads only the
  // dirty scope nodes from Memgraph this cycle (or fully (re)warms) instead of hauling every
  // embedding every cycle. Identical node set → identical candidates.
  const nodes = await getActiveNodes(cx.scope);
  await backfillEmbeddings(nodes, cx.budget);

  // Candidate generation. With the opt-in incremental index ON (LATTICE_DEDUP_ANN), probe each dirty
  // node's blocking buckets (sub-linear) instead of the exact O(|scope|×n) cosine scan — the index is
  // kept warm incrementally by the cache's scoped refresh in getActiveNodes() above. Otherwise the exact
  // path (scoped dirty-set, or full pass). A pair the probe proposes is judged identically (same exact
  // cosine + structural confirm), and the LLM judge still gates every merge.
  const simCandidates =
    cx.scope && cx.scope.size > 0 && config.dedupAnnEnabled
      ? probeIncrementalCandidates(cx.scope)
      : buildCandidates(nodes, cx.scope);

  // Anchor-corroborated candidates (Rudolfo §3.4): ambiguous-anchor pairs the resolver refused to guess
  // on (the graph already held duplicates sharing a bridging identity). Judge them FIRST — strong
  // external-identity evidence, not lexical luck — but still judge-gated (the anchors are in CONFLICT, so
  // priority is the value, never an auto-merge). Loaded up to a per-cycle cap so they can't starve the
  // similarity pass; any beyond it wait for the next cycle (deferred, never dropped). sim=1 keeps them at
  // the front and drives the high-stakes multi-sample vote when cross-type.
  const anchorCands = await loadAnchorDupCandidates(config.anchorDedupBatch);
  const priority: Candidate[] = anchorCands.map((ac) => ({ a: ac.a, b: ac.b, sim: 1, anchorKey: ac.key }));

  const candidates = [...priority, ...simCandidates];
  cx.report.candidates = candidates.length;
  if (candidates.length === 0) return 0;

  const distinctMemo = await loadDistinctMemo();
  const consumed = new Set<string>(); // ids tombstoned this cycle — skip further pairs touching them
  let judgeCalls = 0;
  let merges = 0;

  for (const c of candidates) {
    if (judgeCalls >= cx.budget) {
      log.info("dedup budget reached; remaining pairs deferred to next cycle", {
        budget: cx.budget,
        deferred: candidates.length - judgeCalls,
      });
      break;
    }
    // One endpoint already merged away this cycle → the pair is moot; an anchor candidate is settled.
    if (consumed.has(c.a.id) || consumed.has(c.b.id)) {
      if (c.anchorKey) await clearAnchorDupCandidate(c.anchorKey);
      continue;
    }

    const key = memoKey(c.a, c.b);
    // Previously settled DISTINCT → an anchor candidate has its verdict; stop re-injecting it.
    if (distinctMemo.has(key)) {
      if (c.anchorKey) await clearAnchorDupCandidate(c.anchorKey);
      continue;
    }
    if (cx.frozen.has(key)) continue; // flapping merge — frozen for review (leave anchor candidate to retry)

    let verdict: boolean;
    let calls: number;
    let trace: JudgeVerdict;
    try {
      // High-stakes merges get a consensus vote: borderline similarity (ambiguous) OR a CROSS-TYPE
      // merge (merging two different entity kinds, e.g. System+Process, is the riskiest merge). A
      // near-certain same-type match (acronym/containment, sim≈0.98) is decided in a single call.
      ({ verdict, calls, trace } = await confirmedJudge(
        () => judgeDuplicate(c.a.label, c.b.label),
        c.sim < 0.92 || c.a.type !== c.b.type,
        cx.escalateSamples
      ));
    } catch (err) {
      // LLM unreachable -> fail safe: do NOT merge, and do NOT memo (retry next cycle).
      log.warn("duplicate judge failed; leaving nodes separate", { err: (err as Error).message });
      continue;
    }
    judgeCalls += calls;
    if (!verdict) {
      // Only settle a CONFIDENT DISTINCT; an unparseable judge (confidence:0) is re-judged next cycle
      // (memoizing it would freeze the split — and skip the human review-proposal — on a non-answer).
      if (trace.confidence > 0) {
        await saveDistinctMemo(key);
        distinctMemo.add(key);
        // Strong structural signal but the judge said DISTINCT -> don't lose it silently; surface for a
        // human. (The Metrics Service / Metrics API split is exactly this case.) An anchor-corroborated
        // pair the judge split is precisely such a case, and sim=1 always trips this review proposal.
        if (c.sim >= config.dedupReviewSimThreshold) {
          await proposeMerge(c.a.id, c.b.id, c.a.label, c.b.label, c.sim, "high similarity but judge ruled distinct");
        }
        // Settled verdict → clear the durable anchor candidate (an unparseable non-answer leaves it).
        if (c.anchorKey) await clearAnchorDupCandidate(c.anchorKey);
      }
      continue;
    }

    const { survivor, duplicate } = chooseSurvivor(c.a, c.b);
    await mergeNodes(survivor, duplicate, trace);
    // Teach the extractor this alias so it stops creating the duplicate at the source (#2).
    await recordAlias(duplicate.label, survivor.id, survivor.label);
    await markNodesDirty([survivor.id]); // survivor absorbed edges — re-check it next cycle
    consumed.add(duplicate.id);
    merges += 1;
    // Settled verdict (merged) → clear the durable anchor candidate that surfaced this pair.
    if (c.anchorKey) await clearAnchorDupCandidate(c.anchorKey);
  }

  // Evict the duplicates merged away this cycle: a tombstoned duplicate may be OUT of this cycle's
  // scope (only one end of a candidate pair must be dirty), so the scoped refresh alone wouldn't drop
  // it — evict it directly so the next pass never compares against a tombstoned ghost.
  if (consumed.size > 0) evictFromCache([...consumed]);

  cx.report.judgeCalls = judgeCalls;
  cx.report.mutations = merges;
  if (merges > 0 || judgeCalls > 0) {
    log.info("dedup pass complete", { candidates: candidates.length, judgeCalls, merges });
  }
  return merges;
}
