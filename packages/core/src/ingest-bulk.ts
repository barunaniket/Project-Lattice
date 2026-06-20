/**
 * Bulk backfill — the producer side of the bulk path.
 *
 * For each document: chunk it, batch-embed every chunk into RAG (cheap, fully searchable), flag the
 * fact-bearing chunks, mark them `brain_pass`, and enqueue exactly those as :BrainTasks. The async
 * brain-drain loop (in the daemon) does the expensive extraction later. Idempotent on content hash.
 */

import { createHash } from "node:crypto";
import { chunkText } from "./rag/chunk.js";
import { indexChunks, ChunkRecord } from "./rag/vectorstore.js";
import { flagFactChunks } from "./rag/flag.js";
import { enqueueBrainTask } from "./rag/brain-queue.js";
import { provenanceFor, SourceClass } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("ingest-bulk");

export interface BulkDoc {
  text: string;
  documentDate?: string;
  source?: string;
  author?: string;
  channel?: string;
  /** Optional stable id; defaults to a content hash (idempotent re-runs). */
  id?: string;
  // Knowledge-source provenance. Bulk defaults to 'doc'; override per-doc (e.g. a chat export = 'comms').
  sourceClass?: SourceClass;
  sourceAuthority?: number;
  sourceRef?: string;
}

export interface BulkResult {
  docId: string;
  chunks: number;
  flagged: number;
}

function docIdOf(doc: BulkDoc): string {
  return doc.id ?? "doc_" + createHash("sha256").update(doc.text.trim()).digest("hex").slice(0, 16);
}

/** Backfill one document: index all chunks for search, flag + queue the fact-bearing ones. */
export async function backfillDoc(doc: BulkDoc): Promise<BulkResult> {
  const docId = docIdOf(doc);
  const chunks = chunkText(doc.text);
  if (chunks.length === 0) return { docId, chunks: 0, flagged: 0 };

  const flaggedIdx = new Set(await flagFactChunks(chunks));
  const prov = provenanceFor(doc.sourceClass ?? "doc", doc.sourceRef ?? doc.source ?? docId, doc.sourceAuthority);

  const records: ChunkRecord[] = chunks.map((c) => ({
    docId,
    chunkIndex: c.index,
    text: c.text,
    source: doc.source,
    author: doc.author,
    channel: doc.channel,
    documentDate: doc.documentDate,
    brainPass: flaggedIdx.has(c.index),
    sourceClass: prov.sourceClass,
    sourceAuthority: prov.sourceAuthority,
    sourceRef: prov.sourceRef ?? undefined,
  }));

  await indexChunks(records); // RAG: everything searchable now (batched embed)
  for (const idx of flaggedIdx) await enqueueBrainTask(docId, idx, doc.documentDate, prov);

  log.info("backfilled document", { docId, chunks: chunks.length, flagged: flaggedIdx.size });
  return { docId, chunks: chunks.length, flagged: flaggedIdx.size };
}

/** Backfill many documents sequentially. Returns per-doc results. */
export async function backfillDocs(docs: BulkDoc[]): Promise<BulkResult[]> {
  const results: BulkResult[] = [];
  for (const doc of docs) results.push(await backfillDoc(doc));
  const totals = results.reduce(
    (a, r) => ({ chunks: a.chunks + r.chunks, flagged: a.flagged + r.flagged }),
    { chunks: 0, flagged: 0 }
  );
  log.info("bulk backfill complete", { docs: results.length, ...totals });
  return results;
}
