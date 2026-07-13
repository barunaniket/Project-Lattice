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
  markMentionDeferred,
  markMentionFailureOrRetry,
  getMention,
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
  /** Strong enough to auto-judge (name-exact / alias / embedding ≥ simThreshold). Else → Tier-3 defer. */
  judgeable: boolean;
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
      { label: entity.label, selfId: entity.id }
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
    let judgeable: boolean;
    if (normalizeForLink(node.label) === targetNorm && targetNorm.length > 0) {
      signal = "normalized-name";
      score = 1;
      judgeable = true;
    } else if (aliasIds.has(node.id)) {
      signal = "alias";
      score = 0.98;
      judgeable = true;
    } else if (entity.embedding && node.embedding) {
      score = cosineSimilarity(entity.embedding, node.embedding);
      signal = "embedding";
      if (score < config.resolveDeferThreshold) continue; // below the defer floor → genuinely not a candidate
      // In [deferThreshold, simThreshold): too weak to auto-judge → Tier-3 defer (§3.4). At/above: judge.
      judgeable = score >= config.resolveSimThreshold;
    } else {
      continue; // only a bare token overlap, no embedding to confirm → not strong enough
    }
    out.push({ node, signal, score, judgeable });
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

/**
 * Merge two entities through the standard dedup-merge machinery (reversible :HealEvent) + a bitemporal
 * SAME_AS record, learn the alias, and re-dirty the survivor. Shared by the Tier-2 worker and the Tier-3
 * human-act path. Returns the survivor id.
 */
async function applySameEntityMerge(a: NodeRow, b: NodeRow, trace: JudgeVerdict, method: string): Promise<string> {
  const { survivor, duplicate } = chooseSurvivor(a, b);
  await mergeNodes(survivor, duplicate, trace, { confidence: trace.confidence, method });
  await recordAlias(duplicate.label, survivor.id, survivor.label);
  await markNodesDirty([survivor.id]);
  return survivor.id;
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

  // Tier 3 (§3.4): the strongest candidate is in the gray zone — too weak to auto-judge, too strong to
  // silently treat as new. Defer to a human review queue rather than guess (the system never guesses).
  if (!best.judgeable) {
    await markMentionDeferred(
      m.id,
      `weak signal (${best.signal} ${best.score.toFixed(2)}) below the auto-judge threshold`,
      { id: best.node.id, label: best.node.label, score: best.score }
    );
    return { merged: false };
  }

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
  const survivorId = await applySameEntityMerge(entity, best.node, trace, "tier2-same-entity");
  await markMentionResolved(m.id, survivorId, "tier2-judge", trace.confidence);
  log.info("tier-2 merge", { survivor: survivorId, signal: best.signal, conf: trace.confidence });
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
      log.warn("mention resolve failed; staying pending for retry", { mention: m.id, err: (err as Error).message });
      await markMentionFailureOrRetry(m.id, m.attempts, err as Error);
    }
  }

  if (processed > 0) log.info("resolve pass complete", { processed, judgeCalls, merges });
  return processed;
}

export interface ResolveActResult {
  ok: boolean;
  merged?: boolean;
  survivorId?: string;
  reason?: string;
}

/**
 * Tier-3 human action on a deferred mention (§3.4). `confirm` merges the mention's entity into the
 * proposed candidate (or an explicit `targetId`) through the SAME reversible machinery — still guarded
 * against conflicting strong anchors (§3.3). `reject` records the pair as distinct (memoized) and
 * resolves the mention to its own entity. Idempotent-ish: acting on an already-resolved mention is a
 * safe no-op.
 */
export async function actOnDeferredMention(
  mentionId: string,
  action: "confirm" | "reject",
  actor: string,
  targetId?: string
): Promise<ResolveActResult> {
  const m = await getMention(mentionId);
  if (!m) return { ok: false, reason: "mention not found" };

  const entity = await loadEntity(m.entityId);
  if (!entity || entity.status !== "active") {
    await markMentionResolved(m.id, entity?.mergedInto ?? m.entityId, "already-resolved", 1);
    return { ok: true, merged: false, reason: "entity already resolved" };
  }

  const tId = targetId ?? m.candidateId;
  if (!tId) return { ok: false, reason: "no candidate to act on" };
  const target = await loadEntity(tId);
  if (!target || target.status !== "active" || target.id === entity.id) {
    return { ok: false, reason: "candidate no longer resolvable" };
  }

  const key = memoKey({ id: entity.id, label: entity.label }, { id: target.id, label: target.label });

  if (action === "reject") {
    await saveSameEntityMemo(key);
    await markMentionResolved(m.id, entity.id, "tier3-human-reject", 1);
    return { ok: true, merged: false };
  }

  // confirm — the false-merge guard still holds even under a human confirm (§3.3).
  if (conflictingAnchors(entity.refs, target.refs)) {
    return { ok: false, reason: "conflicting strong anchors — cannot merge" };
  }
  const trace: JudgeVerdict = {
    verdict: true,
    confidence: 1,
    reasoning: `human-confirmed by ${actor}`,
    alternatives: [],
  };
  const survivorId = await applySameEntityMerge(entity, target, trace, "tier3-human");
  await markMentionResolved(m.id, survivorId, "tier3-human-confirm", 1);
  log.info("tier-3 human merge", { mention: m.id, survivor: survivorId, actor });
  return { ok: true, merged: true, survivorId };
}
