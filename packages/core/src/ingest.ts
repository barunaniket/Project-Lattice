/**
 * Durable ingestion inbox + drain loop.
 *
 * Replaces the never-wired BullMQ/apoc path with a Memgraph-backed durable queue, so the
 * system needs no Redis to be crash-safe. A document is enqueued as an :IngestDoc and the
 * drain loop processes it exactly-once-ish (idempotent commit), with bounded retries and a
 * terminal `failed` state acting as a dead-letter queue.
 *
 * Lifecycle of an :IngestDoc.status: pending -> processing -> done
 *                                              \-> (retry) -> pending
 *                                              \-> (exhausted) -> failed (DLQ)
 */

import { createHash } from "node:crypto";
import { withSession } from "./db.js";
import { graphMutationLock } from "./lock.js";
import { streamAndExtractGraph } from "./extractor.js";
import { getExistingSystemEntities, reconcileAndCommitGraph } from "./database.js";
import { chunkText } from "./rag/chunk.js";
import { indexChunks, setChunkEntities } from "./rag/vectorstore.js";
import { isImportant } from "./rag/importance.js";
import { summarizeForExtraction } from "./rag/summarize.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("ingest");

function todayIso(): string {
  return new Date().toISOString().split("T")[0];
}

/** Stable content-addressed id so re-enqueueing the same text is a no-op. */
function docId(text: string): string {
  return "doc_" + createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

export interface EnqueueResult {
  id: string;
  created: boolean;
}

/**
 * Durably enqueue a document for ingestion. Idempotent on content: enqueuing the same text
 * twice returns the existing id without creating a duplicate or disturbing its status.
 */
export async function enqueueDocument(text: string, documentDate?: string): Promise<EnqueueResult> {
  const id = docId(text);
  const now = Date.now();
  return withSession(async (session) => {
    const res = await session.run(
      `
      MERGE (d:IngestDoc { id: $id })
      ON CREATE SET d.text = $text, d.document_date = $documentDate, d.status = 'pending',
                    d.attempts = 0, d.created_at = $now, d.next_attempt_at = 0, d.error = null,
                    d.was_created = true
      ON MATCH SET d.was_created = false
      RETURN d.was_created AS created
      `,
      { id, text, documentDate: documentDate ?? todayIso(), now }
    );
    const created = res.records[0]?.get("created") === true;
    log.info(created ? "document enqueued" : "document already queued", { id, created });
    return { id, created };
  });
}

/**
 * Claim the oldest ready `pending` document (FIFO by created_at), flipping it to
 * `processing` in the same query so a crashed run leaves a recoverable marker.
 * Returns null when nothing is ready.
 */
async function claimNext(): Promise<{ id: string; text: string; documentDate: string; attempts: number } | null> {
  const now = Date.now();
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (d:IngestDoc)
      WHERE d.status = 'pending' AND coalesce(d.next_attempt_at, 0) <= $now
      WITH d ORDER BY d.created_at ASC LIMIT 1
      SET d.status = 'processing', d.claimed_at = $now
      RETURN d.id AS id, d.text AS text, d.document_date AS documentDate, d.attempts AS attempts
      `,
      { now }
    );
    if (res.records.length === 0) return null;
    const r = res.records[0];
    return {
      id: r.get("id"),
      text: r.get("text"),
      documentDate: r.get("documentDate"),
      attempts: Number(r.get("attempts") ?? 0),
    };
  });
}

async function markDone(id: string): Promise<void> {
  await withSession((s) =>
    s.run(`MATCH (d:IngestDoc { id: $id }) SET d.status = 'done', d.error = null, d.done_at = $now`, {
      id,
      now: Date.now(),
    })
  );
}

async function markFailureOrRetry(id: string, attempts: number, err: Error): Promise<void> {
  const nextAttempts = attempts + 1;
  const exhausted = nextAttempts >= config.maxIngestAttempts;
  const nextAttemptAt = Date.now() + config.ingestBackoffBaseMs * 2 ** attempts;
  await withSession((s) =>
    s.run(
      `MATCH (d:IngestDoc { id: $id })
       SET d.attempts = $nextAttempts,
           d.status = $status,
           d.error = $error,
           d.next_attempt_at = $nextAttemptAt`,
      {
        id,
        nextAttempts,
        status: exhausted ? "failed" : "pending",
        error: err.message,
        nextAttemptAt,
      }
    )
  );
  if (exhausted) {
    log.error("document moved to DLQ (failed)", { id, attempts: nextAttempts, err });
  } else {
    log.warn("document will retry", { id, attempts: nextAttempts, nextAttemptAt });
  }
}

/**
 * Process a claimed document through the hybrid pipeline:
 *   1. RAG (always)      — chunk + embed + index into Qdrant (cheap, lossless, searchable).
 *   2. Brain (selective) — only if `isImportant`: summarize long docs, extract entities, reconcile.
 *   3. Link             — tag the doc's chunks with the extracted entity ids (the RAG↔brain bridge).
 */
async function processDoc(doc: { id: string; text: string; documentDate: string; attempts: number }): Promise<void> {
  try {
    // 1. RAG: always make it searchable.
    const chunks = chunkText(doc.text);
    const indexed = await indexChunks(
      chunks.map((c) => ({ docId: doc.id, chunkIndex: c.index, text: c.text, documentDate: doc.documentDate }))
    );

    // 2. Brain: study only durable content.
    if (await isImportant(doc.text)) {
      const existing = await getExistingSystemEntities();
      const studyText = await summarizeForExtraction(doc.text);
      const fragment = await streamAndExtractGraph(studyText, existing);
      fragment.document_date = doc.documentDate; // provenance: the doc's date wins

      await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(fragment, doc.id));

      // 3. Bridge: link the searchable chunks to the entities the brain learned.
      await setChunkEntities(doc.id, chunks.length, fragment.nodes.map((n) => n.id));
      log.info("document ingested (brain + rag)", { id: doc.id, chunks: indexed, entities: fragment.nodes.length });
    } else {
      log.info("document ingested (rag only)", { id: doc.id, chunks: indexed });
    }
    await markDone(doc.id);
  } catch (err) {
    await markFailureOrRetry(doc.id, doc.attempts, err as Error);
  }
}

/**
 * One drain tick: process ready documents until the queue is empty or `maxPerTick` is hit
 * (keeps a single tick bounded so the loop stays responsive). Returns the number processed.
 */
export async function drainOnce(maxPerTick = 10): Promise<number> {
  let processed = 0;
  while (processed < maxPerTick) {
    const doc = await claimNext();
    if (doc === null) break;
    await processDoc(doc);
    processed += 1;
  }
  return processed;
}

/**
 * Recovery: on startup, reset any docs stuck in `processing` (from a crash mid-run) back
 * to `pending` so they are re-claimed. Safe because the commit is idempotent.
 */
export async function recoverInFlight(): Promise<number> {
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (d:IngestDoc { status: 'processing' })
       SET d.status = 'pending', d.next_attempt_at = 0
       RETURN count(d) AS n`
    );
    const n = Number(res.records[0]?.get("n") ?? 0);
    if (n > 0) log.warn("recovered in-flight documents", { count: n });
    return n;
  });
}
