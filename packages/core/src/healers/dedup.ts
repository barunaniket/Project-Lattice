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
import { embed, cosineSimilarity, judgeDuplicate } from "../llm.js";
import { config } from "../config.js";
import { recordHeal, DedupBefore, EdgeSnapshot } from "../heal-audit.js";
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

async function readActiveNodes(): Promise<NodeRow[]> {
  return withSession(async (session) => {
    const res = await session.run(`
      MATCH (n:LatticeNode)
      WHERE coalesce(n.status, 'active') = 'active'
      RETURN n.id AS id, n.type AS type, n.label AS label,
             n.embedding AS embedding, n.created_at AS createdAt
    `);
    return res.records.map((r) => ({
      id: r.get("id"),
      type: r.get("type"),
      label: r.get("label"),
      embedding: (r.get("embedding") as number[] | null) ?? null,
      createdAt: Number(r.get("createdAt") ?? 0),
    }));
  });
}

async function loadDistinctMemo(): Promise<Set<string>> {
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:DistinctPair) RETURN p.key AS key`);
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveDistinctMemo(key: string): Promise<void> {
  await withSession((s) =>
    s.run(`MERGE (p:DistinctPair { key: $key }) ON CREATE SET p.created_at = $now`, {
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
            vec,
            label: n.label,
          })
        )
      );
      n.embedding = vec;
      used += 1;
    } catch (err) {
      log.warn("embedding backfill failed", { id: n.id, err: (err as Error).message });
    }
  }
  return used;
}

interface Candidate {
  a: NodeRow;
  b: NodeRow;
  sim: number;
}

/**
 * Build above-threshold candidate pairs, highest similarity first.
 * Same-type pairs use simThreshold; DIFFERENT-type pairs use the stricter crossTypeSimThreshold,
 * so the same entity extracted under inconsistent types (e.g. a token typed Condition vs Action)
 * can still be caught and merged, without loosely merging genuinely different concepts.
 */
export function buildCandidates(nodes: NodeRow[]): Candidate[] {
  const embedded = nodes.filter((n) => n.embedding !== null);
  const candidates: Candidate[] = [];
  for (let i = 0; i < embedded.length; i++) {
    for (let j = i + 1; j < embedded.length; j++) {
      const a = embedded[i];
      const b = embedded[j];
      const sim = cosineSimilarity(a.embedding as number[], b.embedding as number[]);
      const threshold = a.type === b.type ? config.simThreshold : config.crossTypeSimThreshold;
      if (sim >= threshold) candidates.push({ a, b, sim });
    }
  }
  candidates.sort((x, y) => y.sim - x.sim);
  return candidates;
}

/** Atomically merge `duplicate` into `survivor`: remap edges, tombstone, audit. */
async function mergeNodes(survivor: NodeRow, duplicate: NodeRow): Promise<void> {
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
          { survivorId: survivor.id, duplicateId: duplicate.id }
        );

        // 3. Remap inbound edges (skip would-be self-loops; preserve survivor's existing edges).
        await tx.run(
          `MATCH (a:LatticeNode)-[r:CONNECTION]->(d:LatticeNode { id: $dup })
           WHERE a.id <> $survivor
           MERGE (a)-[nr:CONNECTION { type: r.type }]->(s:LatticeNode { id: $survivor })
             ON CREATE SET nr = properties(r), nr.consolidated_by_event = $eventId
           DELETE r`,
          { dup: duplicate.id, survivor: survivor.id, eventId }
        );

        // 4. Remap outbound edges.
        await tx.run(
          `MATCH (d:LatticeNode { id: $dup })-[r:CONNECTION]->(b:LatticeNode)
           WHERE b.id <> $survivor
           MERGE (s:LatticeNode { id: $survivor })-[nr:CONNECTION { type: r.type }]->(b)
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

        log.info("merged duplicate into survivor", {
          survivor: survivor.id,
          duplicate: duplicate.id,
          eventId,
        });
      })
    )
  );
}

/** Run one dedup pass. Returns the number of merges performed. */
export async function runDedupHealer(): Promise<number> {
  const nodes = await readActiveNodes();
  await backfillEmbeddings(nodes, config.dedupBudgetPerCycle);

  const candidates = buildCandidates(nodes);
  if (candidates.length === 0) return 0;

  const distinctMemo = await loadDistinctMemo();
  const consumed = new Set<string>(); // ids tombstoned this cycle — skip further pairs touching them
  let judgeCalls = 0;
  let merges = 0;

  for (const c of candidates) {
    if (judgeCalls >= config.dedupBudgetPerCycle) {
      log.info("dedup budget reached; remaining pairs deferred to next cycle", {
        budget: config.dedupBudgetPerCycle,
        deferred: candidates.length - judgeCalls,
      });
      break;
    }
    if (consumed.has(c.a.id) || consumed.has(c.b.id)) continue;

    const key = memoKey(c.a, c.b);
    if (distinctMemo.has(key)) continue;

    judgeCalls += 1;
    let isDuplicate: boolean;
    try {
      isDuplicate = await judgeDuplicate(c.a.label, c.b.label);
    } catch (err) {
      // LLM unreachable -> fail safe: do NOT merge, and do NOT memo (retry next cycle).
      log.warn("duplicate judge failed; leaving nodes separate", { err: (err as Error).message });
      continue;
    }
    if (!isDuplicate) {
      await saveDistinctMemo(key);
      distinctMemo.add(key);
      continue;
    }

    const { survivor, duplicate } = chooseSurvivor(c.a, c.b);
    await mergeNodes(survivor, duplicate);
    consumed.add(duplicate.id);
    merges += 1;
  }

  if (merges > 0 || judgeCalls > 0) {
    log.info("dedup pass complete", { candidates: candidates.length, judgeCalls, merges });
  }
  return merges;
}
