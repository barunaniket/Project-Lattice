/**
 * Hybrid retrieval (GraphRAG): find the closest passages, then enrich with the brain's surrounding
 * context — a bounded MULTI-HOP connected subgraph around whatever those passages mention, so the brain
 * can answer relational questions ("which accounts are affected by the SOP Priya's team changed?") that
 * a single-hop lookup can't. Every entity/edge carries a confidence score. Degrades gracefully: if the
 * brain has no context, return passages only.
 */

import { search, SearchHit } from "./vectorstore.js";
import { withSession } from "../db.js";
import { recordQueryHits } from "../salience.js";
import { ensureVisibilityCache, canSeeClass, canSeeInferred, type Role } from "../access.js";
import { computeConfidence, computeConfidenceBreakdown } from "../confidence.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:retrieve");

const DAY_MS = 24 * 60 * 60_000;
function ageDaysOf(documentDate: string | null): number | null {
  if (!documentDate) return null;
  const t = Date.parse(documentDate);
  return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / DAY_MS) : null;
}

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
  /** Provenance class of the fact ('doc'|'comms'|…) — what visibility rules key on. */
  sourceClass: string | null;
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
 * Bounded BFS out from the seed entities, then the induced subgraph among everything collected —
 * in ONE Cypher round trip. Memgraph's native `*BFS` expansion gives shortest-hop semantics without
 * variable-length path explosion; the filter lambda keeps every traversed node active. Nodes are
 * kept closest-first up to `maxNodes` (so a highly-connected hub can never blow up the context
 * window), then the induced edges are collected among the kept set in the same statement.
 * (Was ~4 sequential round trips per /ask: one per hop + node details + induced edges.)
 */
export async function graphContextMultiHop(
  seedIds: string[],
  hops: number,
  maxNodes: number,
  at: string | null = null
): Promise<{ entities: ContextEntity[]; relationships: ContextEdge[] }> {
  if (seedIds.length === 0) return { entities: [], relationships: [] };
  // Trusted internal ints — Memgraph needs range/LIMIT bounds as literals, not params.
  const hopBound = Math.max(1, Math.floor(hops));
  const nodeCap = Math.max(1, Math.floor(maxNodes));

  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (s:LatticeNode) WHERE s.id IN $seeds AND s.status = 'active'
      OPTIONAL MATCH (s)-[rels:CONNECTION *BFS 1..${hopBound} (e, x | x.status = 'active')]-(m:LatticeNode)
      // Seeds at hop 0 + every reached node at its BFS (shortest) distance; drop OPTIONAL-miss nulls.
      WITH collect(DISTINCT { node: s, hop: 0 }) +
           [row IN collect(DISTINCT { node: m, hop: size(rels) }) WHERE row.node IS NOT NULL] AS rows
      UNWIND rows AS row
      WITH row.node AS n, min(row.hop) AS hop
      WITH n, hop ORDER BY hop ASC LIMIT ${nodeCap}
      // MEMGRAPH QUIRK: a NULL value inside a map that is CARRIED through later pipeline stages
      // silently empties the downstream OPTIONAL MATCH results — every field here must be coalesced.
      // authority uses a -1 sentinel (real range 0..1); decoded back to null in JS below.
      WITH collect({ id: coalesce(n.id, ''), type: coalesce(n.type, ''), label: coalesce(n.label, ''),
                     authority: coalesce(n.source_authority, -1),
                     corroboration: coalesce(n.corroboration, 0), hop: hop }) AS nodes,
           collect(n) AS kept, collect(n.id) AS keptIds
      // Induced subgraph among the kept nodes (membership by id — node-value IN comparisons are
      // unreliable). When 'at' is given, keep only edges VALID at that instant
      // (valid_from <= at < valid_to) — "Infinity" sorts after any YYYY-MM-DD string.
      UNWIND kept AS a
      OPTIONAL MATCH (a)-[r:CONNECTION]->(b:LatticeNode)
      WHERE b.id IN keptIds
        AND ($at IS NULL OR (coalesce(r.valid_from, '') <= $at AND $at < r.valid_to))
      WITH nodes, collect(CASE WHEN r IS NULL THEN NULL ELSE {
        source: a.id, target: b.id, type: r.type, description: r.description,
        validTo: r.valid_to, authority: r.source_authority, sourceClass: r.source_class,
        documentDate: r.document_date, corroboration: coalesce(r.corroboration, 0),
        inferred: coalesce(r.inferred, false), inferenceType: r.inference_type
      } END) AS edgesRaw
      RETURN nodes, [e IN edgesRaw WHERE e IS NOT NULL] AS edges
      `,
      { seeds: [...new Set(seedIds)], at }
    );
    if (res.records.length === 0) return { entities: [], relationships: [] };

    const nodeRows = (res.records[0].get("nodes") as any[]) ?? [];
    const entities: ContextEntity[] = nodeRows.map((row) => {
      // -1 is the "no authority recorded" sentinel (see the Memgraph null-in-carried-map quirk above).
      const authority = row.authority != null && Number(row.authority) >= 0 ? Number(row.authority) : null;
      const corroboration = Number(row.corroboration ?? 0);
      return {
        id: row.id,
        type: row.type,
        label: row.label,
        corroboration,
        confidence: computeConfidence({ sourceAuthority: authority, corroboration }),
        hops: Number(row.hop ?? 0),
      };
    });

    const edgeRows = (res.records[0].get("edges") as any[]) ?? [];
    const relationships: ContextEdge[] = [];
    const seenEdge = new Set<string>();
    for (const row of edgeRows) {
      const key = `${row.source}|${row.type}|${row.target}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      const authority = row.authority != null ? Number(row.authority) : null;
      const corroboration = Number(row.corroboration ?? 0);
      const bd = computeConfidenceBreakdown({
        sourceAuthority: authority,
        corroboration,
        type: row.type,
        sourceClass: row.sourceClass ?? null,
        ageDays: ageDaysOf(row.documentDate ?? null),
      });
      relationships.push({
        source: row.source,
        target: row.target,
        type: row.type,
        description: row.description ?? null,
        // In a point-in-time view every returned edge was valid at `at`, so it's "active as of then".
        active: at != null ? true : row.validTo === config.validToInfinity,
        corroboration,
        confidence: bd.calibrated,
        inferred: row.inferred === true,
        inferenceType: row.inferenceType ?? null,
        sourceClass: row.sourceClass ?? null,
      });
    }

    return { entities, relationships };
  });
}

/**
 * Retrieve passages for a question, enriched with a bounded multi-hop brain subgraph when available.
 * `opts.at` (YYYY-MM-DD) restricts graph facts to those valid at that instant — a point-in-time view.
 */
export async function retrieve(
  question: string,
  k = config.retrieveTopK,
  opts: { at?: string; viewer?: Role } = {}
): Promise<RetrievalResult> {
  let hits: SearchHit[] = await search(question, k);

  // ACCESS (enforced BELOW synthesis — the answer LLM must never see restricted evidence, because
  // generated prose can't be post-filtered). Passages are dropped BEFORE their entities seed the
  // graph walk, so hidden documents don't leak through enrichment either.
  if (opts.viewer) {
    await ensureVisibilityCache();
    hits = hits.filter((h) => canSeeClass(opts.viewer!, h.sourceClass ?? null));
  }

  const entityIds = [...new Set(hits.flatMap((h) => h.entityIds))];
  recordQueryHits(entityIds); // salience: retrieval attention (in-memory, never throws)
  let context = { entities: [] as ContextEntity[], relationships: [] as ContextEdge[] };
  try {
    if (entityIds.length > 0) {
      context = await graphContextMultiHop(entityIds, config.retrieveHops, config.retrieveMaxNodes, opts.at ?? null);
    }
  } catch (err) {
    log.warn("graph enrichment failed; returning passages only", { err: (err as Error).message });
  }

  if (opts.viewer) {
    // Fact-level filter: stated facts by their class rule; inferred facts by the conservative
    // most-restrictive rule (premise visibility isn't cheaply provable — fail closed).
    context.relationships = context.relationships.filter((rel) =>
      rel.inferred ? canSeeInferred(opts.viewer!) : canSeeClass(opts.viewer!, rel.sourceClass)
    );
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
