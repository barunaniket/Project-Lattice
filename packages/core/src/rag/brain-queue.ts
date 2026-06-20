/**
 * Durable :BrainTask queue — the work list of fact-bearing chunks waiting for brain extraction.
 *
 * Mirrors the :IngestDoc inbox pattern (ingest.ts): content-hash ids make enqueue idempotent,
 * claims flip pending->processing so a crash is recoverable, and exhausted tasks go to a `failed`
 * dead-letter state. Lives in Memgraph (not Qdrant) because Qdrant is for search, not task queues.
 *
 * Lifecycle: pending -> processing -> done | (retry) pending | (exhausted) failed
 */

import { createHash } from "node:crypto";
import { withSession } from "../db.js";
import { config } from "../config.js";
import { Provenance } from "../provenance.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:brain-queue");

function taskId(docId: string, chunkIndex: number): string {
  return "brain_" + createHash("sha256").update(`${docId}:${chunkIndex}`).digest("hex").slice(0, 16);
}

export interface BrainTask {
  id: string;
  docId: string;
  chunkIndex: number;
  documentDate: string | null;
  attempts: number;
  sourceClass: string | null;
  sourceAuthority: number | null;
  sourceRef: string | null;
}

/** Idempotently enqueue a chunk for brain extraction (carrying its source provenance). */
export async function enqueueBrainTask(
  docId: string,
  chunkIndex: number,
  documentDate?: string,
  provenance?: Provenance
): Promise<void> {
  await withSession((s) =>
    s.run(
      `MERGE (t:BrainTask { id: $id })
       ON CREATE SET t.doc_id = $docId, t.chunk_index = $chunkIndex, t.document_date = $documentDate,
                     t.source_class = $sourceClass, t.source_authority = $sourceAuthority, t.source_ref = $sourceRef,
                     t.status = 'pending', t.attempts = 0, t.created_at = $now, t.next_attempt_at = 0`,
      {
        id: taskId(docId, chunkIndex),
        docId,
        chunkIndex,
        documentDate: documentDate ?? null,
        sourceClass: provenance?.sourceClass ?? null,
        sourceAuthority: provenance?.sourceAuthority ?? null,
        sourceRef: provenance?.sourceRef ?? null,
        now: Date.now(),
      }
    )
  );
}

/** Claim the oldest ready pending task, flipping it to processing. Null when nothing is ready. */
export async function claimNextBrainTask(): Promise<BrainTask | null> {
  const now = Date.now();
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (t:BrainTask)
       WHERE t.status = 'pending' AND coalesce(t.next_attempt_at, 0) <= $now
       WITH t ORDER BY t.created_at ASC LIMIT 1
       SET t.status = 'processing', t.claimed_at = $now
       RETURN t.id AS id, t.doc_id AS docId, t.chunk_index AS chunkIndex,
              t.document_date AS documentDate, t.attempts AS attempts,
              t.source_class AS sourceClass, t.source_authority AS sourceAuthority, t.source_ref AS sourceRef`,
      { now }
    );
    if (res.records.length === 0) return null;
    const r = res.records[0];
    return {
      id: r.get("id"),
      docId: r.get("docId"),
      chunkIndex: Number(r.get("chunkIndex") ?? 0),
      documentDate: r.get("documentDate") ?? null,
      attempts: Number(r.get("attempts") ?? 0),
      sourceClass: r.get("sourceClass") ?? null,
      sourceAuthority: r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : null,
      sourceRef: r.get("sourceRef") ?? null,
    };
  });
}

export async function markBrainTaskDone(id: string): Promise<void> {
  await withSession((s) =>
    s.run(`MATCH (t:BrainTask { id: $id }) SET t.status = 'done', t.done_at = $now, t.error = null`, {
      id,
      now: Date.now(),
    })
  );
}

export async function markBrainTaskFailureOrRetry(id: string, attempts: number, err: Error): Promise<void> {
  const nextAttempts = attempts + 1;
  const exhausted = nextAttempts >= config.maxBrainAttempts;
  await withSession((s) =>
    s.run(
      `MATCH (t:BrainTask { id: $id })
       SET t.attempts = $nextAttempts, t.status = $status, t.error = $error, t.next_attempt_at = $nextAt`,
      {
        id,
        nextAttempts,
        status: exhausted ? "failed" : "pending",
        error: err.message,
        nextAt: Date.now() + config.ingestBackoffBaseMs * 2 ** attempts,
      }
    )
  );
  if (exhausted) log.error("brain task moved to DLQ", { id, attempts: nextAttempts, err });
}

/** On startup, re-queue tasks stuck in 'processing' from a previous crash. */
export async function recoverBrainTasks(): Promise<number> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (t:BrainTask { status: 'processing' }) SET t.status = 'pending', t.next_attempt_at = 0 RETURN count(t) AS n`
    );
    const n = Number(res.records[0]?.get("n") ?? 0);
    if (n > 0) log.warn("recovered in-flight brain tasks", { count: n });
    return n;
  });
}

/** Queue depth by status (for /metrics and /graph). */
export async function brainQueueCounts(): Promise<{ pending: number; processing: number; done: number; failed: number }> {
  return withSession(async (s) => {
    const res = await s.run(`MATCH (t:BrainTask) RETURN t.status AS status, count(t) AS n`);
    const counts = { pending: 0, processing: 0, done: 0, failed: 0 };
    for (const r of res.records) {
      const status = r.get("status") as keyof typeof counts;
      if (status in counts) counts[status] = Number(r.get("n") ?? 0);
    }
    return counts;
  });
}
