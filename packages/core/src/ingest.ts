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
import { reconcileAndCommitGraph, precomputeFragmentEmbeddings } from "./database.js";
import { selectRelevantEntities } from "./entity-linking.js";
import { chunkText } from "./rag/chunk.js";
import { indexChunks, setChunkEntities } from "./rag/vectorstore.js";
import { isImportant } from "./rag/importance.js";
import { provenanceFor, Provenance, SourceClass } from "./provenance.js";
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
export async function enqueueDocument(
  text: string,
  documentDate?: string,
  provenance?: Provenance
): Promise<EnqueueResult> {
  const id = docId(text);
  const now = Date.now();
  // Daily stream defaults to 'comms' (informal, low authority) unless the caller specifies otherwise.
  const prov = provenance ?? provenanceFor("comms", id);
  return withSession(async (session) => {
    const res = await session.run(
      `
      MERGE (d:IngestDoc { id: $id })
      ON CREATE SET d.text = $text, d.document_date = $documentDate, d.status = 'pending',
                    d.attempts = 0, d.created_at = $now, d.next_attempt_at = 0, d.error = null,
                    d.source_class = $sourceClass, d.source_authority = $sourceAuthority, d.source_ref = $sourceRef,
                    d.was_created = true
      ON MATCH SET d.was_created = false
      RETURN d.was_created AS created
      `,
      {
        id,
        text,
        documentDate: documentDate ?? todayIso(),
        now,
        sourceClass: prov.sourceClass,
        sourceAuthority: prov.sourceAuthority,
        sourceRef: prov.sourceRef,
      }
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
interface ClaimedDoc {
  id: string;
  text: string;
  documentDate: string;
  attempts: number;
  prov: Provenance;
}

async function claimNext(): Promise<ClaimedDoc | null> {
  const now = Date.now();
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (d:IngestDoc)
      WHERE d.status = 'pending' AND coalesce(d.next_attempt_at, 0) <= $now
      WITH d ORDER BY d.created_at ASC LIMIT 1
      SET d.status = 'processing', d.claimed_at = $now
      RETURN d.id AS id, d.text AS text, d.document_date AS documentDate, d.attempts AS attempts,
             d.source_class AS sourceClass, d.source_authority AS sourceAuthority, d.source_ref AS sourceRef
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
      prov: provenanceFor(
        (r.get("sourceClass") as SourceClass) ?? "comms",
        r.get("sourceRef") ?? r.get("id"),
        r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : undefined
      ),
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
 * STAGE B — index + cheap gate. Always RAG-index (so the message is searchable / visible in the
 * frontend immediately), then run the cheap importance gate. Chatter is marked `done` (RAG only).
 * Important messages are parked as `ready_brain` for the batch-brain loop (STAGE C) to extract in
 * ONE call alongside other same-day messages — instead of one slow extraction call per message.
 */
async function processIndex(doc: ClaimedDoc): Promise<void> {
  try {
    const chunks = chunkText(doc.text);
    const indexed = await indexChunks(
      chunks.map((c) => ({
        docId: doc.id,
        chunkIndex: c.index,
        text: c.text,
        documentDate: doc.documentDate,
        sourceClass: doc.prov.sourceClass,
        sourceAuthority: doc.prov.sourceAuthority,
        sourceRef: doc.prov.sourceRef ?? undefined,
      }))
    );

    if (await isImportant(doc.text)) {
      await markReadyForBrain(doc.id, chunks.length);
      log.info("document indexed; queued for brain batch", { id: doc.id, chunks: indexed });
    } else {
      await markDone(doc.id);
      log.info("document ingested (rag only)", { id: doc.id, chunks: indexed });
    }
  } catch (err) {
    await markFailureOrRetry(doc.id, doc.attempts, err as Error);
  }
}

/** Park an important doc for the batch-brain loop, remembering its chunk count for later linking. */
async function markReadyForBrain(id: string, chunkCount: number): Promise<void> {
  await withSession((s) =>
    s.run(`MATCH (d:IngestDoc { id: $id }) SET d.status = 'ready_brain', d.chunk_count = $chunkCount`, {
      id,
      chunkCount,
    })
  );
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
    await processIndex(doc);
    processed += 1;
  }
  return processed;
}

// ---------------------------------------------------------------------------
// STAGE C — batch-brain loop. Collects `ready_brain` messages of the SAME document_date and
// extracts them in ONE call (hybrid flush: dailyBatchSize reached OR oldest waited too long).
// ---------------------------------------------------------------------------

interface BrainBatchDoc { id: string; text: string; documentDate: string; chunkCount: number; attempts: number; prov: Provenance }

/**
 * Decide whether a batch is ready and, if so, claim it. Picks the document_date of the OLDEST
 * waiting `ready_brain` doc, then flushes that date-group when it has `dailyBatchSize` messages OR
 * its oldest member has waited `dailyBatchMaxWaitMs`. Claimed docs flip to `processing_brain`.
 * Returns [] when nothing is ready to flush yet.
 */
async function claimBrainBatch(): Promise<BrainBatchDoc[]> {
  const now = Date.now();
  return withSession(async (session) => {
    // Oldest waiting doc → its date + age decide the flush. Skip docs still in backoff (next_attempt_at
    // in the future) so a failed/poison batch isn't re-claimed before its backoff elapses.
    const head = await session.run(
      `MATCH (d:IngestDoc { status: 'ready_brain' })
       WHERE coalesce(d.next_attempt_at, 0) <= $now
       RETURN d.document_date AS date, d.created_at AS createdAt
       ORDER BY d.created_at ASC LIMIT 1`,
      { now }
    );
    if (head.records.length === 0) return [];
    const date = head.records[0].get("date");
    const oldestAt = Number(head.records[0].get("createdAt") ?? now);

    const cnt = await session.run(
      `MATCH (d:IngestDoc { status: 'ready_brain', document_date: $date })
       WHERE coalesce(d.next_attempt_at, 0) <= $now
       RETURN count(d) AS n`,
      { date, now }
    );
    const count = Number(cnt.records[0]?.get("n") ?? 0);
    const aged = now - oldestAt >= config.dailyBatchMaxWaitMs;
    if (count < config.dailyBatchSize && !aged) return []; // hybrid trigger not met yet

    // LIMIT must be an integer literal in Memgraph; dailyBatchSize is a trusted internal int.
    const limit = Math.max(1, Math.floor(config.dailyBatchSize));
    const res = await session.run(
      `MATCH (d:IngestDoc { status: 'ready_brain', document_date: $date })
       WHERE coalesce(d.next_attempt_at, 0) <= $now
       WITH d ORDER BY d.created_at ASC LIMIT ${limit}
       SET d.status = 'processing_brain', d.claimed_at = $now
       RETURN d.id AS id, d.text AS text, d.document_date AS documentDate,
              d.chunk_count AS chunkCount, d.attempts AS attempts,
              d.source_class AS sourceClass, d.source_authority AS sourceAuthority, d.source_ref AS sourceRef`,
      { date, now }
    );
    return res.records.map((r) => ({
      id: r.get("id"),
      text: r.get("text"),
      documentDate: r.get("documentDate"),
      chunkCount: Number(r.get("chunkCount") ?? 0),
      attempts: Number(r.get("attempts") ?? 0),
      prov: provenanceFor(
        (r.get("sourceClass") as SourceClass) ?? "comms",
        r.get("sourceRef") ?? r.get("id"),
        r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : undefined
      ),
    }));
  });
}

/** Reset a failed batch's docs to `ready_brain` (retry) or `failed` (DLQ) when attempts exhausted. */
async function failBrainBatch(docs: BrainBatchDoc[], err: Error): Promise<void> {
  const now = Date.now();
  for (const d of docs) {
    const nextAttempts = d.attempts + 1;
    const exhausted = nextAttempts >= config.maxIngestAttempts;
    // Exponential backoff so a POISON batch doesn't tight-loop the most expensive LLM call every
    // ingest-brain tick (the single-doc path already backs off; the batch path did not). claimBrainBatch
    // honors next_attempt_at, so a failed batch waits before it is re-claimed.
    const nextAttemptAt = now + config.ingestBackoffBaseMs * 2 ** d.attempts;
    await withSession((s) =>
      s.run(
        `MATCH (x:IngestDoc { id: $id })
         SET x.attempts = $nextAttempts, x.status = $status, x.error = $error, x.next_attempt_at = $nextAttemptAt`,
        {
          id: d.id,
          nextAttempts,
          status: exhausted ? "failed" : "ready_brain",
          error: err.message,
          nextAttemptAt,
        }
      )
    );
  }
  log.warn("brain batch failed", { docs: docs.length, err: err.message });
}

/**
 * One batch-brain tick: claim a ready batch, extract its combined text in ONE call, reconcile once,
 * link each doc's chunks, and mark all done. Returns the number of messages processed (0 if no
 * batch was ready). Each message is delimited + dated in the prompt so facts keep their provenance.
 */
export async function drainBrainBatchOnce(): Promise<number> {
  const batch = await claimBrainBatch();
  if (batch.length === 0) return 0;

  // Phase 1 — the EXPENSIVE shared step: extract the combined text in ONE call and commit atomically. A
  // failure here means NOTHING was committed, so the whole batch legitimately retries (now with backoff).
  let entityIds: string[];
  try {
    const combined = batch
      .map((d, i) => `=== message ${i + 1} (${d.documentDate}) ===\n${d.text}`)
      .join("\n\n");
    // Entity linking: only the entities this batch plausibly mentions ride the prompt (full list on
    // small graphs) — not the whole graph.
    const existing = await selectRelevantEntities(combined);
    const fragment = await streamAndExtractGraph(combined, existing);
    fragment.document_date = batch[0].documentDate; // whole batch shares one date

    // Embed new/changed nodes BEFORE taking the lock (embed-before-lock) so the embedding network call
    // doesn't block healers; the commit resolves vectors from this cache. All daily-batch docs share one
    // source class; attribute the batch's facts to its provenance.
    const embeddings = await precomputeFragmentEmbeddings(fragment);
    await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(fragment, batch[0].prov, embeddings));
    entityIds = fragment.nodes.map((n) => n.id);
  } catch (err) {
    await failBrainBatch(batch, err as Error);
    return 0;
  }

  // Phase 2 — per-doc finalize. The facts are ALREADY committed (and reconcile is idempotent), so a
  // per-doc chunk-link / mark-done failure must NOT roll back the batch: doing so would re-run the
  // expensive extraction AND spuriously drive healthy, already-committed sibling docs into the DLQ.
  // Finalize each doc independently; a failure resets only THAT doc (safe to re-process — idempotent).
  let done = 0;
  for (const d of batch) {
    try {
      if (d.chunkCount > 0) await setChunkEntities(d.id, d.chunkCount, entityIds);
      await markDone(d.id);
      done += 1;
    } catch (err) {
      await failBrainBatch([d], err as Error); // reset only this doc, not its committed siblings
      log.warn("brain batch: per-doc finalize failed (facts already committed)", {
        id: d.id,
        err: (err as Error).message,
      });
    }
  }
  log.info("brain batch ingested", {
    messages: batch.length,
    finalized: done,
    date: batch[0].documentDate,
    entities: entityIds.length,
  });
  return done;
}

/**
 * Recovery: on startup, reset any docs stuck in `processing` (from a crash mid-run) back
 * to `pending` so they are re-claimed. Safe because the commit is idempotent.
 */
export async function recoverInFlight(): Promise<number> {
  return withSession(async (session) => {
    // 'processing' (mid-index) -> pending; 'processing_brain' (mid-batch) -> ready_brain. Both are
    // idempotent to re-run (re-index overwrites; reconcile is content-addressed).
    const a = await session.run(
      `MATCH (d:IngestDoc { status: 'processing' }) SET d.status = 'pending', d.next_attempt_at = 0 RETURN count(d) AS n`
    );
    const b = await session.run(
      `MATCH (d:IngestDoc { status: 'processing_brain' }) SET d.status = 'ready_brain' RETURN count(d) AS n`
    );
    const n = Number(a.records[0]?.get("n") ?? 0) + Number(b.records[0]?.get("n") ?? 0);
    if (n > 0) log.warn("recovered in-flight documents", { count: n });
    return n;
  });
}
