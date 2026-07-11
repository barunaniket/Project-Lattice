/**
 * Tier-2 resolution worker (Rudolfo Ceze §3.4) — async, judge-gated, NEVER in the mutation lock.
 *
 * Pulls `pending` :Mention rows (entities committed WITHOUT a Tier-1 strong-anchor resolution), generates
 * WEAK-SIGNAL candidates against existing entities (normalized-name / alias / embedding), and asks the
 * judge (`judgeSameEntity`) whether they denote the same real thing. A confirmed MATCH merges through the
 * standard dedup-merge machinery (tombstone + edge remap + alias learn + reversible :HealEvent) and writes
 * a bitemporal SAME_AS record. The judge runs OFF-LOCK here; only the final merge transaction takes the
 * lock — so a saturated/dead judge lane never blocks commits or reads.
 *
 * Fail-safe throughout:
 *   - no weak-signal candidate                 -> mention resolves to its own (new) entity, no judge call.
 *   - conflicting strong anchors (§3.3 guard)  -> can never be the same; candidate dropped, never judged.
 *   - judge DISTINCT (confident)               -> mention resolves to self; verdict memoized (TTL).
 *   - judge DISTINCT (unparseable, conf 0)     -> mention resolves to self; NOT memoized (re-checkable).
 *   - judge network error/timeout              -> mention stays pending (retry w/ backoff, then DLQ).
 * Below-threshold on every signal is Tier 3 (human defer) — added in the next slice.
 */

import { withSession } from "./db.js";
import { config } from "./config.js";
import { unpackEmbedding } from "./embedding-codec.js";
import { cosineSimilarity, judgeSameEntity, type JudgeVerdict } from "./llm.js";
import { normalizeForLink } from "./entity-linking.js";
import { mergeNodes, chooseSurvivor, memoKey, type NodeRow } from "./healers/dedup.js";
import { recordAlias } from "./alias.js";
import { markNodesDirty } from "./healers/heal-scope.js";
import {
  claimNextMention,
  markMentionResolved,
  markMentionFailureOrRetry,
  type MentionRecord,
} from "./mentions.js";
import { createLogger } from "./logger.js";

const log = createLogger("resolve-worker");

interface LoadedEntity extends NodeRow {
  status: string;
  mergedInto: string | null;
  refs: string[];
}

interface WeakCandidate {
  node: NodeRow;
  signal: string;
  score: number;
}

/** Load the mention's provisional entity (with status + anchors) — null if it vanished entirely. */
async function loadEntity(id: string): Promise<LoadedEntity | null> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (e:LatticeNode { id: $id })
       RETURN e.id AS id, e.type AS type, e.label AS label, e.embedding AS embedding,
              e.created_at AS createdAt, e.status AS status, e.merged_into AS mergedInto, e.external_refs AS refs`,
      { id }
    );
    if (res.records.length === 0) return null;
    const r = res.records[0];
    return {
      id: r.get("id") as string,
      type: r.get("type") as string,
      label: (r.get("label") as string) ?? "",
      embedding: unpackEmbedding(r.get("embedding")),
      createdAt: Number(r.get("createdAt") ?? 0),
      status: (r.get("status") as string) ?? "active",
      mergedInto: (r.get("mergedInto") as string) ?? null,
      refs: (r.get("refs") as string[]) ?? [],
    };
  });
}

/** Significant tokens of a label (length>1), longest first, capped — the candidate-blocking surface. */
function significantTokens(label: string, cap = 3): string[] {
  return [...new Set(normalizeForLink(label).split(" ").filter((t) => t.length > 1))]
    .sort((a, b) => b.length - a.length)
    .slice(0, cap);
}

/**
 * Two entities hold CONFLICTING strong anchors (§3.3 false-merge guard) when they share an anchor TYPE
 * (email, slack_uid, …) but no value of that type — definitively different real things; never merge them.
 */
export function conflictingAnchors(a: string[], b: string[]): boolean {
  const byType = (keys: string[]): Map<string, Set<string>> => {
    const m = new Map<string, Set<string>>();
    for (const k of keys) {
      const i = k.indexOf(":");
      if (i <= 0) continue;
      const t = k.slice(0, i);
      if (!m.has(t)) m.set(t, new Set());
      m.get(t)!.add(k.slice(i + 1));
    }
    return m;
  };
  const A = byType(a);
  const B = byType(b);
  for (const [t, av] of A) {
    const bv = B.get(t);
    if (!bv) continue;
    let overlap = false;
    for (const v of av) if (bv.has(v)) overlap = true;
    if (!overlap) return true; // same anchor type, disjoint values → different entities
  }
  return false;
}

/**
 * Generate weak-signal merge candidates for the entity: existing active entities proposed by a
 * normalized-name match, an alias-table hit, or embedding similarity over name-token-overlapping nodes.
 * Candidates with conflicting strong anchors are dropped (§3.3). Best score first, capped.
 */
async function weakSignalCandidates(entity: LoadedEntity): Promise<WeakCandidate[]> {
  const tokens = significantTokens(entity.label);
  if (tokens.length === 0) return [];
  const targetNorm = normalizeForLink(entity.label);
  const max = Math.floor(config.resolveCandidateMax);

  const { tokRows, aliasRows } = await withSession(async (s) => {
    // Token-CONTAINS blocking (catches "Bob Smith" ~ "Robert Smith" via the shared "smith").
    const tokRes = await s.run(
      `UNWIND $tokens AS tok
       MATCH (n:LatticeNode)
       WHERE n.status = 'active' AND n.id <> $selfId AND toLower(n.label) CONTAINS tok
       WITH DISTINCT n
       RETURN n.id AS id, n.type AS type, n.label AS label, n.embedding AS embedding,
              n.created_at AS createdAt, n.external_refs AS refs
       LIMIT ${max}`,
      { tokens, selfId: entity.id }
    );
    // Alias-table hits: an existing entity a prior merge taught is called by this display name.
    const aliasRes = await s.run(
      `MATCH (a:EntityAlias) WHERE toLower(a.alias) = toLower($label)
       MATCH (n:LatticeNode { id: a.canonical_id }) WHERE n.status = 'active' AND n.id <> $selfId
       RETURN n.id AS id, n.type AS type, n.label AS label, n.embedding AS embedding,
              n.created_at AS createdAt, n.external_refs AS refs`,
      { label: entity.label }
    );
    return { tokRows: tokRes.records, aliasRows: aliasRes.records };
  });

  const aliasIds = new Set(aliasRows.map((r) => r.get("id") as string));
  const byId = new Map<string, { node: NodeRow; refs: string[] }>();
  for (const r of [...tokRows, ...aliasRows]) {
    const id = r.get("id") as string;
    if (!byId.has(id)) {
      byId.set(id, {
        node: {
          id,
          type: r.get("type") as string,
          label: (r.get("label") as string) ?? "",
          embedding: unpackEmbedding(r.get("embedding")),
          createdAt: Number(r.get("createdAt") ?? 0),
        },
        refs: (r.get("refs") as string[]) ?? [],
      });
    }
  }

  const out: WeakCandidate[] = [];
  for (const { node, refs } of byId.values()) {
    if (conflictingAnchors(entity.refs, refs)) continue; // §3.3 — never merge across conflicting anchors
    let signal: string;
    let score: number;
    if (normalizeForLink(node.label) === targetNorm && targetNorm.length > 0) {
      signal = "normalized-name";
      score = 1;
    } else if (aliasIds.has(node.id)) {
      signal = "alias";
      score = 0.98;
    } else if (entity.embedding && node.embedding) {
      score = cosineSimilarity(entity.embedding, node.embedding);
      signal = "embedding";
      if (score < config.resolveSimThreshold) continue; // below the weak-signal bar → not a candidate
    } else {
      continue; // only a bare token overlap, no embedding to confirm → not strong enough to judge
    }
    out.push({ node, signal, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, max);
}

// --- SAME-ENTITY DISTINCT memo (own store, TTL) — a settled mention-pair isn't re-judged. ---
async function loadSameEntityMemo(): Promise<Set<string>> {
  const cutoff = Date.now() - config.sameEntityMemoTtlMs;
  return withSession(async (s) => {
    const res = await s.run(`MATCH (p:SameEntityPair) WHERE coalesce(p.created_at, 0) > $cutoff RETURN p.key AS key`, {
      cutoff,
    });
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}
async function saveSameEntityMemo(key: string): Promise<void> {
  await withSession((s) => s.run(`MERGE (p:SameEntityPair { key: $key }) SET p.created_at = $now`, { key, now: Date.now() }));
}

/** Resolve one claimed mention. Calls `onJudge` immediately before any judge-lane call (budget accounting). */
async function resolveMention(m: MentionRecord, memo: Set<string>, onJudge: () => void): Promise<{ merged: boolean }> {
  const entity = await loadEntity(m.entityId);
  if (!entity || entity.status !== "active") {
    // Its entity was already merged/removed by another path — nothing to resolve; point at the survivor.
    await markMentionResolved(m.id, entity?.mergedInto ?? m.entityId, "already-resolved", 1);
    return { merged: false };
  }

  const candidates = await weakSignalCandidates(entity);
  if (candidates.length === 0) {
    await markMentionResolved(m.id, entity.id, "new-entity", 1);
    return { merged: false };
  }

  const best = candidates[0];
  const key = memoKey({ id: entity.id, label: entity.label }, { id: best.node.id, label: best.node.label });
  if (memo.has(key)) {
    await markMentionResolved(m.id, entity.id, "distinct-memo", 1);
    return { merged: false };
  }

  onJudge();
  const trace: JudgeVerdict = await judgeSameEntity({
    mentionName: entity.label,
    mentionType: entity.type,
    mentionSourceClass: m.sourceClass,
    candidateLabel: best.node.label,
    candidateType: best.node.type,
    signal: best.signal,
  });

  if (!trace.verdict) {
    if (trace.confidence > 0) {
      await saveSameEntityMemo(key);
      memo.add(key);
    }
    await markMentionResolved(m.id, entity.id, "distinct", trace.confidence);
    return { merged: false };
  }

  // Confirmed same real entity → merge through the standard machinery + a bitemporal SAME_AS record.
  const { survivor, duplicate } = chooseSurvivor(entity, best.node);
  await mergeNodes(survivor, duplicate, trace, { confidence: trace.confidence, method: "tier2-same-entity" });
  await recordAlias(duplicate.label, survivor.id, survivor.label);
  await markNodesDirty([survivor.id]);
  await markMentionResolved(m.id, survivor.id, "tier2-judge", trace.confidence);
  log.info("tier-2 merge", { survivor: survivor.id, duplicate: duplicate.id, signal: best.signal, conf: trace.confidence });
  return { merged: true };
}

/**
 * One resolve pass: drain pending mentions up to the mention batch cap, bounded by the judge budget
 * (candidate-less mentions cost no judge call). Returns the number of mentions processed.
 */
export async function runResolvePass(): Promise<number> {
  if (!config.resolveTier2Enabled) return 0;
  const memo = await loadSameEntityMemo();
  let processed = 0;
  let judgeCalls = 0;
  let merges = 0;

  while (processed < config.resolveWorkerBatch && judgeCalls < config.resolveWorkerBudget) {
    const m = await claimNextMention();
    if (!m) break;
    processed += 1;
    try {
      const { merged } = await resolveMention(m, memo, () => (judgeCalls += 1));
      if (merged) merges += 1;
    } catch (err) {
      // Judge network error/timeout (or any transient failure) → stay pending, retry with backoff.
      await markMentionFailureOrRetry(m.id, m.attempts, err as Error);
    }
  }

  if (processed > 0) log.info("resolve pass complete", { processed, judgeCalls, merges });
  return processed;
}
