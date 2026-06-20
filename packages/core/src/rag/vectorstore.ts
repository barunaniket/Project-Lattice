/**
 * Qdrant vector store wrapper — the RAG "filing cabinet" that keeps full-text chunks searchable.
 *
 * Reuses the existing embed() helper (so chunk + node embeddings share one model/space). Every
 * operation degrades gracefully: if Qdrant is unreachable the calls log and no-op, so ingestion
 * and the brain keep working even when the RAG layer is down.
 */

import { createHash } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import { embed, embedBatch } from "../llm.js";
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
  brainPass?: boolean; // flagged as fact-bearing -> queued for brain extraction
  // Knowledge-source provenance (doc | structured | comms | external) + trust weight + origin ref.
  sourceClass?: string;
  sourceAuthority?: number;
  sourceRef?: string;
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
  sourceClass?: string;
  sourceAuthority?: number;
  sourceRef?: string;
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

/** Drop and recreate the chunk collection (used by `npm run reset` for a clean-slate run). */
export async function resetCollection(): Promise<void> {
  try {
    await client.deleteCollection(config.qdrantCollection);
    log.info("dropped qdrant collection", { collection: config.qdrantCollection });
  } catch (err) {
    log.warn("drop collection skipped", { err: (err as Error).message });
  }
  ready = false;
  await ensureCollection();
}

/** Batch-embed + upsert chunks. No-op (returns 0) if Qdrant is unavailable. */
export async function indexChunks(records: ChunkRecord[]): Promise<number> {
  if (!ready || records.length === 0) return 0;
  try {
    const vectors = await embedBatch(records.map((r) => r.text), "passage");
    const points = records.map((r, i) => ({
      id: chunkPointId(r.docId, r.chunkIndex),
      vector: vectors[i],
      payload: {
        text: r.text,
        doc_id: r.docId,
        chunk_index: r.chunkIndex,
        source: r.source ?? null,
        author: r.author ?? null,
        channel: r.channel ?? null,
        document_date: r.documentDate ?? null,
        entity_ids: r.entityIds ?? [],
        brain_pass: r.brainPass ?? false,
        source_class: r.sourceClass ?? null,
        source_authority: r.sourceAuthority ?? null,
        source_ref: r.sourceRef ?? null,
      },
    }));
    await client.upsert(config.qdrantCollection, { wait: true, points });
    return points.length;
  } catch (err) {
    log.warn("indexChunks failed", { err: (err as Error).message });
    return 0;
  }
}

/** Fetch a single chunk's text + metadata by (doc, index). Null if missing/unavailable. */
export async function getChunk(docId: string, chunkIndex: number): Promise<{ text: string; entityIds: string[] } | null> {
  if (!ready) return null;
  try {
    const res = await client.retrieve(config.qdrantCollection, {
      ids: [chunkPointId(docId, chunkIndex)],
      with_payload: true,
    });
    const p = res[0]?.payload as Record<string, unknown> | undefined;
    if (!p) return null;
    return { text: (p.text as string) ?? "", entityIds: (p.entity_ids as string[]) ?? [] };
  } catch (err) {
    log.warn("getChunk failed", { docId, chunkIndex, err: (err as Error).message });
    return null;
  }
}

/**
 * Return the text of a flagged chunk together with its `window` neighbours on each side, in order.
 * Gives the brain extractor enough context that a fact split across a boundary isn't lost.
 */
export async function getNeighbors(docId: string, chunkIndex: number, window = config.flagNeighborWindow): Promise<string> {
  if (!ready) return "";
  const ids: string[] = [];
  for (let i = chunkIndex - window; i <= chunkIndex + window; i++) {
    if (i >= 0) ids.push(chunkPointId(docId, i));
  }
  try {
    const res = await client.retrieve(config.qdrantCollection, { ids, with_payload: true });
    // Order by chunk_index so neighbours read in sequence.
    return res
      .map((p) => p.payload as Record<string, unknown>)
      .filter(Boolean)
      .sort((a, b) => ((a.chunk_index as number) ?? 0) - ((b.chunk_index as number) ?? 0))
      .map((p) => (p.text as string) ?? "")
      .join("\n");
  } catch (err) {
    log.warn("getNeighbors failed", { docId, chunkIndex, err: (err as Error).message });
    return "";
  }
}

/** Attach entity IDs to specific chunk indices of a document (used by the async brain pass). */
export async function tagChunkEntities(docId: string, indices: number[], entityIds: string[]): Promise<void> {
  if (!ready || indices.length === 0) return;
  try {
    const ids = indices.filter((i) => i >= 0).map((i) => chunkPointId(docId, i));
    await client.setPayload(config.qdrantCollection, { payload: { entity_ids: entityIds }, points: ids, wait: true });
  } catch (err) {
    log.warn("tagChunkEntities failed", { docId, err: (err as Error).message });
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
        sourceClass: (payload.source_class as string) ?? undefined,
        sourceAuthority: (payload.source_authority as number) ?? undefined,
        sourceRef: (payload.source_ref as string) ?? undefined,
      };
    });
  } catch (err) {
    log.warn("search failed", { err: (err as Error).message });
    return [];
  }
}
