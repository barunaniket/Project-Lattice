/**
 * Durable :Mention staging (Rudolfo Ceze §3.1/§3.4, the Tier-2 work queue).
 *
 * A :Mention is immutable EVIDENCE — "what a source called an entity, once" — separated from the
 * revisable :Entity belief it resolves to. Mirroring the :BrainTask / :IngestDoc durable-queue pattern:
 * content-hash ids make minting idempotent, `status` flips pending→processing so a crash is recoverable
 * (`recoverMentions`), and repeated judge failure sends a mention to a `failed` DLQ.
 *
 *   pending -> processing -> resolved | deferred | (retry) pending | (exhausted) failed
 *
 * For P0 Phase B, a mention is minted per identity-REFERENCE (never per fact, §3.2) for every committed
 * entity that did NOT resolve via a Tier-1 strong anchor — the weak-signal candidates the async resolve
 * worker (`resolve-worker.ts`) judges off-lock. Minting is deterministic and in-lock (atomic with the
 * commit); the judge is not.
 */

import { createHash } from "node:crypto";
import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";
import type { CypherRunner } from "./entity-resolution.js";

const log = createLogger("mentions");

/** content-hash(source_ref + entity + display_name + document_date) — idempotent per reference-per-event. */
export function mentionId(sourceRef: string, entityId: string, displayName: string, documentDate: string): string {
  return "mention_" + createHash("sha256").update(`${sourceRef}|${entityId}|${displayName}|${documentDate}`).digest("hex").slice(0, 16);
}

/** One reference to mint (produced at commit for a non-Tier-1-resolved entity). */
export interface MentionInput {
  entityId: string;
  displayName: string;
  /** The node's strong-anchor keys joined, or null for a pure weak-signal mention. */
  externalId: string | null;
}

/** A claimed mention handed to the resolve worker. */
export interface MentionRecord {
  id: string;
  sourceId: string | null;
  sourceClass: string | null;
  authority: number | null;
  externalId: string | null;
  displayName: string;
  entityId: string;
  documentDate: string | null;
  attempts: number;
  /** The gray-zone candidate stored on a deferred mention (null otherwise) — the /resolve/act target. */
  candidateId: string | null;
}

const SPAN_MAX = 280;

/**
 * Mint pending mentions for the given references, inside the caller's (in-lock) session so the evidence
 * is atomic with the commit. Idempotent (MERGE on the content-hash id). Creates the `(:Mention)-[:MENTIONS]
 * ->(:LatticeNode)` link to the provisional entity. Returns the number of rows minted.
 */
export async function mintMentions(
  session: CypherRunner,
  refs: MentionInput[],
  ctx: { sourceRef: string | null; sourceClass: string | null; authority: number | null; documentDate: string }
): Promise<number> {
  const rows = refs
    .filter((r) => r.entityId && r.displayName)
    .map((r) => ({
      id: mentionId(ctx.sourceRef ?? "unknown", r.entityId, r.displayName, ctx.documentDate),
      entityId: r.entityId,
      displayName: r.displayName.slice(0, SPAN_MAX),
      externalId: r.externalId,
    }));
  if (rows.length === 0) return 0;
  await session.run(
    `UNWIND $rows AS row
     MERGE (m:Mention { id: row.id })
       ON CREATE SET m.source_id = $sourceRef, m.source_class = $sourceClass, m.authority = $authority,
                     m.external_id = row.externalId, m.display_name = row.displayName,
                     m.raw_text_span = row.displayName, m.entity_id = row.entityId,
                     m.document_date = $documentDate, m.status = 'pending', m.attempts = 0,
                     m.created_at = $now, m.next_attempt_at = 0
     WITH m, row
     MATCH (e:LatticeNode { id: row.entityId })
     MERGE (m)-[:MENTIONS]->(e)`,
    {
      rows,
      sourceRef: ctx.sourceRef,
      sourceClass: ctx.sourceClass,
      authority: ctx.authority,
      documentDate: ctx.documentDate,
      now: Date.now(),
    }
  );
  return rows.length;
}

/** Claim the oldest ready pending mention, flipping it to processing. Null when nothing is ready. */
export async function claimNextMention(): Promise<MentionRecord | null> {
  const now = Date.now();
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (m:Mention)
       WHERE m.status = 'pending' AND coalesce(m.next_attempt_at, 0) <= $now
       WITH m ORDER BY m.created_at ASC LIMIT 1
       SET m.status = 'processing', m.claimed_at = $now
       RETURN m.id AS id, m.source_id AS sourceId, m.source_class AS sourceClass, m.authority AS authority,
              m.external_id AS externalId, m.display_name AS displayName, m.entity_id AS entityId,
              m.document_date AS documentDate, m.attempts AS attempts, m.candidate_id AS candidateId`,
      { now }
    );
    if (res.records.length === 0) return null;
    const r = res.records[0];
    return {
      id: r.get("id") as string,
      sourceId: (r.get("sourceId") as string) ?? null,
      sourceClass: (r.get("sourceClass") as string) ?? null,
      authority: r.get("authority") != null ? Number(r.get("authority")) : null,
      externalId: (r.get("externalId") as string) ?? null,
      displayName: (r.get("displayName") as string) ?? "",
      entityId: r.get("entityId") as string,
      documentDate: (r.get("documentDate") as string) ?? null,
      attempts: Number(r.get("attempts") ?? 0),
      candidateId: (r.get("candidateId") as string) ?? null,
    };
  });
}

/** Mark a mention resolved to a (possibly new, possibly merged-into) entity. */
export async function markMentionResolved(
  id: string,
  entityId: string,
  method: string,
  confidence: number
): Promise<void> {
  await withSession((s) =>
    s.run(
      `MATCH (m:Mention { id: $id })
       SET m.status = 'resolved', m.entity_id = $entityId, m.method = $method,
           m.confidence = $confidence, m.resolved_at = $now, m.error = null`,
      { id, entityId, method, confidence, now: Date.now() }
    )
  );
}

/**
 * Mark a mention deferred for human review (Tier 3 — a candidate exists but is below the auto-judge
 * bar on every signal). The best gray-zone candidate is stored so the review queue can present it and
 * `/resolve/act` can merge against it.
 */
export async function markMentionDeferred(
  id: string,
  reason: string,
  candidate: { id: string; label: string; score: number } | null
): Promise<void> {
  await withSession((s) =>
    s.run(
      `MATCH (m:Mention { id: $id })
       SET m.status = 'deferred', m.deferred_at = $now, m.defer_reason = $reason,
           m.candidate_id = $candId, m.candidate_label = $candLabel, m.candidate_score = $candScore`,
      {
        id,
        reason,
        now: Date.now(),
        candId: candidate?.id ?? null,
        candLabel: candidate?.label ?? null,
        candScore: candidate?.score ?? null,
      }
    )
  );
}

/** Retry (back to pending with backoff) or, once exhausted, send to the DLQ. */
export async function markMentionFailureOrRetry(id: string, attempts: number, err: Error): Promise<void> {
  const nextAttempts = attempts + 1;
  const exhausted = nextAttempts >= config.maxMentionAttempts;
  await withSession((s) =>
    s.run(
      `MATCH (m:Mention { id: $id })
       SET m.attempts = $nextAttempts, m.status = $status, m.error = $error, m.next_attempt_at = $nextAt`,
      {
        id,
        nextAttempts,
        status: exhausted ? "failed" : "pending",
        error: err.message,
        nextAt: Date.now() + config.ingestBackoffBaseMs * 2 ** attempts,
      }
    )
  );
  if (exhausted) log.error("mention moved to DLQ", { id, attempts: nextAttempts, err: err.message });
}

/** On startup, re-queue mentions stuck in 'processing' from a previous crash. */
export async function recoverMentions(): Promise<number> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (m:Mention { status: 'processing' }) SET m.status = 'pending', m.next_attempt_at = 0 RETURN count(m) AS n`
    );
    const n = Number(res.records[0]?.get("n") ?? 0);
    if (n > 0) log.warn("recovered in-flight mentions", { count: n });
    return n;
  });
}

/** Queue depth by status (for /metrics and the resolve queue surface). */
export async function mentionQueueCounts(): Promise<{
  pending: number;
  processing: number;
  resolved: number;
  deferred: number;
  failed: number;
}> {
  return withSession(async (s) => {
    const res = await s.run(`MATCH (m:Mention) RETURN m.status AS status, count(m) AS n`);
    const counts = { pending: 0, processing: 0, resolved: 0, deferred: 0, failed: 0 };
    for (const r of res.records) {
      const status = r.get("status") as keyof typeof counts;
      if (status in counts) counts[status] = Number(r.get("n") ?? 0);
    }
    return counts;
  });
}

/** A mention as surfaced on the Tier-3 human-defer queue (Phase C), incl. its proposed candidate. */
export interface QueuedMention {
  id: string;
  displayName: string;
  entityId: string;
  sourceClass: string | null;
  documentDate: string | null;
  status: string;
  deferReason: string | null;
  /** The gray-zone candidate the worker proposed (what a human confirms/rejects against). */
  candidateId: string | null;
  candidateLabel: string | null;
  candidateScore: number | null;
  createdAt: number | null;
}

/** List mentions in a given status (newest first) — powers GET /resolve/queue. */
export async function listMentions(status: string, limit = 100): Promise<QueuedMention[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (m:Mention { status: $status })
       RETURN m.id AS id, m.display_name AS displayName, m.entity_id AS entityId, m.source_class AS sourceClass,
              m.document_date AS documentDate, m.status AS status, m.defer_reason AS deferReason,
              m.candidate_id AS candidateId, m.candidate_label AS candidateLabel, m.candidate_score AS candidateScore,
              m.created_at AS createdAt
       ORDER BY coalesce(m.created_at, 0) DESC LIMIT ${Math.floor(limit)}`,
      { status }
    );
    return res.records.map((r) => ({
      id: r.get("id") as string,
      displayName: (r.get("displayName") as string) ?? "",
      entityId: r.get("entityId") as string,
      sourceClass: (r.get("sourceClass") as string) ?? null,
      documentDate: (r.get("documentDate") as string) ?? null,
      status: r.get("status") as string,
      deferReason: (r.get("deferReason") as string) ?? null,
      candidateId: (r.get("candidateId") as string) ?? null,
      candidateLabel: (r.get("candidateLabel") as string) ?? null,
      candidateScore: r.get("candidateScore") != null ? Number(r.get("candidateScore")) : null,
      createdAt: r.get("createdAt") != null ? Number(r.get("createdAt")) : null,
    }));
  });
}

/** Read one mention by id (for POST /resolve/act). */
export async function getMention(id: string): Promise<MentionRecord | null> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (m:Mention { id: $id })
       RETURN m.id AS id, m.source_id AS sourceId, m.source_class AS sourceClass, m.authority AS authority,
              m.external_id AS externalId, m.display_name AS displayName, m.entity_id AS entityId,
              m.document_date AS documentDate, m.attempts AS attempts, m.candidate_id AS candidateId`,
      { id }
    );
    if (res.records.length === 0) return null;
    const r = res.records[0];
    return {
      id: r.get("id") as string,
      sourceId: (r.get("sourceId") as string) ?? null,
      sourceClass: (r.get("sourceClass") as string) ?? null,
      authority: r.get("authority") != null ? Number(r.get("authority")) : null,
      externalId: (r.get("externalId") as string) ?? null,
      displayName: (r.get("displayName") as string) ?? "",
      entityId: r.get("entityId") as string,
      documentDate: (r.get("documentDate") as string) ?? null,
      attempts: Number(r.get("attempts") ?? 0),
      candidateId: (r.get("candidateId") as string) ?? null,
    };
  });
}
