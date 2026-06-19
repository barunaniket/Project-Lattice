/**
 * Qdrant vector store wrapper — the RAG "filing cabinet" that keeps full-text chunks searchable.
 *
 * Reuses the existing embed() helper (so chunk + node embeddings share one model/space). Every
 * operation degrades gracefully: if Qdrant is unreachable the calls log and no-op, so ingestion
 * and the brain keep working even when the RAG layer is down.
 */

import { createHash } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import { embed } from "../llm.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:vectorstore");

const client = new QdrantClient({
  url: config.qdrantUrl,
  apiKey: config.qdrantApiKey || undefined,
});

let ready = false;

export interface ChunkRecord {
  docId: string;
  chunkIndex: number;
  text: string;
  source?: string;
  author?: string;
  channel?: string;
  documentDate?: string;
  entityIds?: string[];
}

export interface SearchHit {
  id: string;
  score: number;
  text: string;
  docId: string;
  chunkIndex: number;
  entityIds: string[];
  source?: string;
  documentDate?: string;
}

/** Deterministic UUID per (doc, chunk) so re-ingesting a document overwrites rather than duplicates. */
function chunkPointId(docId: string, idx: number): string {
  const h = createHash("sha256").update(`${docId}:${idx}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Create the collection if missing. Sets `ready`; safe to call repeatedly. Never throws. */
export async function ensureCollection(): Promise<boolean> {
  try {
    const existing = await client.getCollections();
    if (!existing.collections.some((c) => c.name === config.qdrantCollection)) {
      await client.createCollection(config.qdrantCollection, {
        vectors: { size: config.embeddingDim, distance: "Cosine" },
      });
      log.info("created qdrant collection", { collection: config.qdrantCollection, dim: config.embeddingDim });
    }
    ready = true;
    return true;
  } catch (err) {
    ready = false;
    log.warn("qdrant unavailable; RAG layer disabled this run", { err: (err as Error).message });
    return false;
  }
}

export function isReady(): boolean {
  return ready;
}

/** Embed + upsert chunks. No-op (returns 0) if Qdrant is unavailable. */
export async function indexChunks(records: ChunkRecord[]): Promise<number> {
  if (!ready || records.length === 0) return 0;
  try {
    const points = [];
    for (const r of records) {
      const vector = await embed(r.text);
      points.push({
        id: chunkPointId(r.docId, r.chunkIndex),
        vector,
        payload: {
          text: r.text,
          doc_id: r.docId,
          chunk_index: r.chunkIndex,
          source: r.source ?? null,
          author: r.author ?? null,
          channel: r.channel ?? null,
          document_date: r.documentDate ?? null,
          entity_ids: r.entityIds ?? [],
        },
      });
    }
    await client.upsert(config.qdrantCollection, { wait: true, points });
    return points.length;
  } catch (err) {
    log.warn("indexChunks failed", { err: (err as Error).message });
    return 0;
  }
}

/** Attach the brain's extracted entity IDs to a document's chunks (the RAG↔brain link). */
export async function setChunkEntities(docId: string, chunkCount: number, entityIds: string[]): Promise<void> {
  if (!ready || chunkCount === 0) return;
  try {
    const ids = Array.from({ length: chunkCount }, (_, i) => chunkPointId(docId, i));
    await client.setPayload(config.qdrantCollection, { payload: { entity_ids: entityIds }, points: ids, wait: true });
  } catch (err) {
    log.warn("setChunkEntities failed", { docId, err: (err as Error).message });
  }
}

/** Embed the query (as a QUERY, not a passage) and return the top-k most similar chunks. */
export async function search(query: string, k = config.retrieveTopK): Promise<SearchHit[]> {
  if (!ready) return [];
  try {
    const vector = await embed(query, "query");
    const res = await client.search(config.qdrantCollection, {
      vector,
      limit: k,
      with_payload: true,
      score_threshold: config.retrieveMinScore,
    });
    return res.map((p) => {
      const payload = (p.payload ?? {}) as Record<string, unknown>;
      return {
        id: String(p.id),
        score: p.score,
        text: (payload.text as string) ?? "",
        docId: (payload.doc_id as string) ?? "",
        chunkIndex: (payload.chunk_index as number) ?? 0,
        entityIds: (payload.entity_ids as string[]) ?? [],
        source: (payload.source as string) ?? undefined,
        documentDate: (payload.document_date as string) ?? undefined,
      };
    });
  } catch (err) {
    log.warn("search failed", { err: (err as Error).message });
    return [];
  }
}
