/**
 * Hybrid retrieval (GraphRAG): find the closest passages, then enrich with the brain's surrounding
 * context — a bounded MULTI-HOP connected subgraph around whatever those passages mention, so the brain
 * can answer relational questions ("which accounts are affected by the SOP Priya's team changed?") that
 * a single-hop lookup can't. Every entity/edge carries a confidence score. Degrades gracefully: if the
 * brain has no context, return passages only.
 */

import { search, SearchHit } from "./vectorstore.js";
import { withSession } from "../db.js";
import { computeConfidence } from "../confidence.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:retrieve");

export interface ContextEntity {
  id: string;
  type: string;
  label: string;
  corroboration: number;
  confidence: number;
  /** Hop distance from the seed entities (0 = a seed, 1 = neighbour, …). */
  hops: number;
}
export interface ContextEdge {
  source: string;
  target: string;
  type: string;
  description: string | null;
  active: boolean;
  corroboration: number;
  confidence: number;
  /** True = brain-DERIVED (reasoner), not stated in any source. */
  inferred: boolean;
  /** 'transitive' | 'ownership' | … (null for stated facts). */
  inferenceType: string | null;
}
export interface RetrievalResult {
  passages: Array<{
    text: string;
    score: number;
    docId: string;
    source?: string;
    documentDate?: string;
    sourceClass?: string;
    sourceAuthority?: number;
    sourceRef?: string;
    confidence?: number;
  }>;
  context: { entities: ContextEntity[]; relationships: ContextEdge[] };
  usedGraph: boolean;
}

/**
 * Bounded BFS out from the seed entities, then the induced subgraph among everything collected.
 * Runs one Cypher per hop (neighbours of the current frontier), dedups, and stops at `maxNodes` — so a
 * highly-connected hub can never blow up the context window.
 */
async function graphContextMultiHop(
  seedIds: string[],
  hops: number,
  maxNodes: number
): Promise<{ entities: ContextEntity[]; relationships: ContextEdge[] }> {
  if (seedIds.length === 0) return { entities: [], relationships: [] };

  return withSession(async (session) => {
    // hopOf: id -> shortest hop distance from a seed.
    const hopOf = new Map<string, number>();
    for (const id of seedIds) hopOf.set(id, 0);
    let frontier = [...new Set(seedIds)];

    for (let hop = 1; hop <= hops && hopOf.size < maxNodes; hop++) {
      const res = await session.run(
        `
        MATCH (n:LatticeNode)-[r:CONNECTION]-(m:LatticeNode)
        WHERE n.id IN $frontier AND m.status = 'active'
        RETURN DISTINCT m.id AS id
        `,
        { frontier }
      );
      const next: string[] = [];
      for (const rec of res.records) {
        const id = rec.get("id");
        if (id && !hopOf.has(id)) {
          if (hopOf.size >= maxNodes) break;
          hopOf.set(id, hop);
          next.push(id);
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }

    const ids = [...hopOf.keys()];

    // Node details for everything collected (active only).
    const nodesRes = await session.run(
      `
      MATCH (n:LatticeNode)
      WHERE n.id IN $ids AND n.status = 'active'
      RETURN n.id AS id, n.type AS type, n.label AS label,
             n.source_authority AS authority, coalesce(n.corroboration, 0) AS corroboration
      `,
      { ids }
    );
    const entities: ContextEntity[] = nodesRes.records.map((rec) => {
      const authority = rec.get("authority") != null ? Number(rec.get("authority")) : null;
      const corroboration = Number(rec.get("corroboration") ?? 0);
      const id = rec.get("id");
      return {
        id,
        type: rec.get("type"),
        label: rec.get("label"),
        corroboration,
        confidence: computeConfidence({ sourceAuthority: authority, corroboration }),
        hops: hopOf.get(id) ?? 0,
      };
    });

    // Induced subgraph: edges whose BOTH endpoints are in the collected set.
    const edgesRes = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE a.id IN $ids AND b.id IN $ids
      RETURN a.id AS source, b.id AS target, r.type AS type, r.description AS description,
             r.valid_to AS validTo, r.source_authority AS authority,
             coalesce(r.corroboration, 0) AS corroboration,
             coalesce(r.inferred, false) AS inferred, r.inference_type AS inferenceType
      `,
      { ids }
    );
    const relationships: ContextEdge[] = [];
    const seenEdge = new Set<string>();
    for (const rec of edgesRes.records) {
      const source = rec.get("source");
      const target = rec.get("target");
      const type = rec.get("type");
      const key = `${source}|${type}|${target}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      const authority = rec.get("authority") != null ? Number(rec.get("authority")) : null;
      const corroboration = Number(rec.get("corroboration") ?? 0);
      relationships.push({
        source,
        target,
        type,
        description: rec.get("description") ?? null,
        active: rec.get("validTo") === config.validToInfinity,
        corroboration,
        confidence: computeConfidence({ sourceAuthority: authority, corroboration }),
        inferred: rec.get("inferred") === true,
        inferenceType: rec.get("inferenceType") ?? null,
      });
    }

    return { entities, relationships };
  });
}

/** Retrieve passages for a question, enriched with a bounded multi-hop brain subgraph when available. */
export async function retrieve(question: string, k = config.retrieveTopK): Promise<RetrievalResult> {
  const hits: SearchHit[] = await search(question, k);

  const entityIds = [...new Set(hits.flatMap((h) => h.entityIds))];
  let context = { entities: [] as ContextEntity[], relationships: [] as ContextEdge[] };
  try {
    if (entityIds.length > 0) {
      context = await graphContextMultiHop(entityIds, config.retrieveHops, config.retrieveMaxNodes);
    }
  } catch (err) {
    log.warn("graph enrichment failed; returning passages only", { err: (err as Error).message });
  }

  return {
    passages: hits.map((h) => ({
      text: h.text,
      score: h.score,
      docId: h.docId,
      source: h.source,
      documentDate: h.documentDate,
      sourceClass: h.sourceClass,
      sourceAuthority: h.sourceAuthority,
      sourceRef: h.sourceRef,
      confidence: computeConfidence({ sourceAuthority: h.sourceAuthority }),
    })),
    context,
    usedGraph: context.entities.length > 0,
  };
}
