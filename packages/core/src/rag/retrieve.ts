/**
 * Hybrid retrieval (GraphRAG): find the closest passages, then enrich with the brain's surrounding
 * context — the people/systems/decisions connected to whatever those passages mention. If the brain
 * has no context for them, gracefully return passages only.
 */

import { search, SearchHit } from "./vectorstore.js";
import { withSession } from "../db.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:retrieve");

export interface ContextEntity {
  id: string;
  type: string;
  label: string;
}
export interface ContextEdge {
  source: string;
  target: string;
  type: string;
  description: string | null;
  active: boolean;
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
  }>;
  context: { entities: ContextEntity[]; relationships: ContextEdge[] };
  usedGraph: boolean;
}

/** Pull a 1-hop active neighborhood around the given entity ids from the brain. */
async function graphContext(entityIds: string[]): Promise<{ entities: ContextEntity[]; relationships: ContextEdge[] }> {
  if (entityIds.length === 0) return { entities: [], relationships: [] };
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (n:LatticeNode) WHERE n.id IN $ids AND coalesce(n.status,'active') = 'active'
      OPTIONAL MATCH (n)-[r:CONNECTION]-(m:LatticeNode)
      WHERE coalesce(m.status,'active') = 'active'
      RETURN n.id AS nId, n.type AS nType, n.label AS nLabel,
             m.id AS mId, m.type AS mType, m.label AS mLabel,
             startNode(r).id AS rSrc, endNode(r).id AS rDst, r.type AS rType,
             r.description AS rDesc, r.valid_to AS rValidTo
      `,
      { ids: entityIds }
    );

    const entities = new Map<string, ContextEntity>();
    const relationships: ContextEdge[] = [];
    const seenEdge = new Set<string>();

    for (const rec of res.records) {
      const nId = rec.get("nId");
      if (nId) entities.set(nId, { id: nId, type: rec.get("nType"), label: rec.get("nLabel") });
      const mId = rec.get("mId");
      if (mId) entities.set(mId, { id: mId, type: rec.get("mType"), label: rec.get("mLabel") });

      const rType = rec.get("rType");
      if (rType) {
        const src = rec.get("rSrc");
        const dst = rec.get("rDst");
        const key = `${src}|${rType}|${dst}`;
        if (!seenEdge.has(key)) {
          seenEdge.add(key);
          relationships.push({
            source: src,
            target: dst,
            type: rType,
            description: rec.get("rDesc") ?? null,
            active: rec.get("rValidTo") === config.validToInfinity,
          });
        }
      }
    }
    return { entities: [...entities.values()], relationships };
  });
}

/** Retrieve passages for a question, enriched with brain context when available. */
export async function retrieve(question: string, k = config.retrieveTopK): Promise<RetrievalResult> {
  const hits: SearchHit[] = await search(question, k);

  const entityIds = [...new Set(hits.flatMap((h) => h.entityIds))];
  let context = { entities: [] as ContextEntity[], relationships: [] as ContextEdge[] };
  try {
    if (entityIds.length > 0) context = await graphContext(entityIds);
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
    })),
    context,
    usedGraph: context.entities.length > 0,
  };
}
