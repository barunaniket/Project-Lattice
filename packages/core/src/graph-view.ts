/**
 * Read-only projection of the live graph for the frontend canvas.
 *
 * Surfaces the new model so the UI can show self-healing as it happens: node status
 * (active vs tombstoned/merged), edge validity windows (active vs retired by the timeline
 * healer), recent heal events, and the ingestion queue breakdown.
 */

import { withSession } from "./db.js";
import { brainQueueCounts } from "./rag/brain-queue.js";
import { computeConfidence, computeConfidenceBreakdown, type ConfidenceBreakdown } from "./confidence.js";
import { communityCount } from "./sensemaking.js";
import { insightCount } from "./insights/insights.js";
import { openContradictionCount } from "./contradictions.js";
import { config } from "./config.js";

const DAY_MS = 24 * 60 * 60_000;
/** Age in days of a fact authored on `documentDate` (null if undated — recency then ignored). */
function ageDaysOf(documentDate: string | null): number | null {
  if (!documentDate) return null;
  const t = Date.parse(documentDate);
  return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / DAY_MS) : null;
}

export interface GraphViewNode {
  id: string;
  type: string;
  label: string;
  status: string; // 'active' | 'tombstoned'
  mergedInto: string | null;
  sourceClass: string | null;
  sourceAuthority: number | null;
  corroboration: number; // # of distinct sources that asserted this node
  confidence: number; // 0..1 trust score (authority + corroboration)
}

export interface GraphViewEdge {
  source: string;
  target: string;
  type: string;
  description: string | null;
  documentDate: string | null;
  validTo: string | null;
  active: boolean; // valid_to === Infinity sentinel
  sourceClass: string | null;
  sourceAuthority: number | null;
  corroboration: number;
  confidence: number;
  confidenceBreakdown: ConfidenceBreakdown; // source/agreement/recency decomposition
  inferred: boolean; // true = brain-DERIVED (reasoner), not extracted from source
  inferenceType: string | null; // 'transitive' | 'ownership' | ... (null for stated facts)
  derivedFrom: string[]; // premise edge keys this conclusion rests on (empty for stated facts)
}

export interface GraphViewHeal {
  id: string;
  kind: string;
  ts: number;
  targetRef: string;
  reverted: boolean;
}

/** A brain-DERIVED causal link (causal.ts), kept separate from the stated CONNECTION edges. */
export interface GraphViewCausalEdge {
  source: string;
  target: string;
  lagDays: number;
  confidence: number;
  causeChange: string | null;
  effectChange: string | null;
}

export interface GraphView {
  nodes: GraphViewNode[];
  edges: GraphViewEdge[];
  causalEdges: GraphViewCausalEdge[];
  heals: GraphViewHeal[];
  ingest: { pending: number; processing: number; done: number; failed: number };
  brainQueue: { pending: number; processing: number; done: number; failed: number };
  communities: number;
  insights: number;
  /** Open :Contradiction records — places the company currently disagrees with itself (D5). */
  contradictions: number;
  /** Total node/edge counts in the graph (the returned nodes/edges are a bounded freshest-first slice). */
  totalNodes: number;
  totalEdges: number;
  /** True when the graph exceeds the view cap — the canvas is showing a recent slice, not everything. */
  truncated: boolean;
  generatedAt: number;
}

// Short-lived cache so frequent frontend polls don't re-scan the whole graph every time.
let viewCache: { healLimit: number; view: GraphView; at: number } | null = null;

export async function getGraphView(healLimit = 25, at: string | null = null): Promise<GraphView> {
  const now = Date.now();
  // Only the live (at=null) view is cached — point-in-time queries are rare and shouldn't evict it.
  if (at == null && viewCache && viewCache.healLimit === healLimit && now - viewCache.at < config.graphCacheTtlMs) {
    return viewCache.view;
  }
  // Bound the payload: the canvas can't render (and a browser can't receive) a 100k-node graph on a
  // 3s poll. Return a FRESHEST-FIRST slice capped at `graphViewMaxNodes`, plus total counts so the UI
  // can say "showing N of M". A trusted internal int (Memgraph needs LIMIT as a literal).
  const nodeCap = Math.max(1, Math.floor(config.graphViewMaxNodes));
  const view = await withSession(async (session) => {
    // Separate counts — a single combined query with `MATCH ()-[:CONNECTION]->()` would drop the row
    // entirely on a graph with zero edges (cartesian with an empty match), zeroing the node count too.
    const nodeCountRes = await session.run(`MATCH (n:LatticeNode) RETURN count(n) AS c`);
    const edgeCountRes = await session.run(`MATCH ()-[r:CONNECTION]->() RETURN count(r) AS c`);
    const totalNodes = Number(nodeCountRes.records[0]?.get("c") ?? 0);
    const totalEdges = Number(edgeCountRes.records[0]?.get("c") ?? 0);

    const nodesRes = await session.run(`
      MATCH (n:LatticeNode)
      RETURN n.id AS id, n.type AS type, n.label AS label,
             coalesce(n.status, 'active') AS status, n.merged_into AS mergedInto,
             n.source_class AS sourceClass, n.source_authority AS sourceAuthority,
             coalesce(n.corroboration, 0) AS corroboration
      ORDER BY coalesce(n.last_seen, n.created_at, 0) DESC
      LIMIT ${nodeCap}
    `);
    const nodes: GraphViewNode[] = nodesRes.records.map((r) => {
      const sourceAuthority = r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : null;
      const corroboration = Number(r.get("corroboration") ?? 0);
      return {
        id: r.get("id"),
        type: r.get("type"),
        label: r.get("label"),
        status: r.get("status"),
        mergedInto: r.get("mergedInto") ?? null,
        sourceClass: r.get("sourceClass") ?? null,
        sourceAuthority,
        corroboration,
        confidence: computeConfidence({ sourceAuthority, corroboration }),
      };
    });

    // Edges are the INDUCED subgraph among the returned nodes (both endpoints in the slice) — so the
    // edge payload is bounded by the node cap too, and every edge the canvas draws has both ends present.
    const nodeIdSet = nodes.map((n) => n.id);
    // When `at` is set, keep only edges valid at that instant (valid_from <= at < valid_to) — a
    // point-in-time projection. "Infinity" sorts after any YYYY-MM-DD, so string comparison is correct.
    const edgesRes = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE a.id IN $nodeIds AND b.id IN $nodeIds
        AND ($at IS NULL OR (coalesce(r.valid_from, '') <= $at AND $at < r.valid_to))
      RETURN a.id AS source, b.id AS target, r.type AS type, r.description AS description,
             r.document_date AS documentDate, r.valid_to AS validTo,
             r.source_class AS sourceClass, r.source_authority AS sourceAuthority,
             coalesce(r.corroboration, 0) AS corroboration,
             coalesce(r.inferred, false) AS inferred, r.inference_type AS inferenceType,
             coalesce(r.derived_from, []) AS derivedFrom
    `,
      { at, nodeIds: nodeIdSet }
    );
    const edges: GraphViewEdge[] = edgesRes.records.map((r) => {
      const validTo = r.get("validTo") ?? null;
      const sourceAuthority = r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : null;
      const corroboration = Number(r.get("corroboration") ?? 0);
      const type = r.get("type");
      const sourceClass = r.get("sourceClass") ?? null;
      const documentDate = r.get("documentDate") ?? null;
      const bd = computeConfidenceBreakdown({ sourceAuthority, corroboration, type, sourceClass, ageDays: ageDaysOf(documentDate) });
      return {
        source: r.get("source"),
        target: r.get("target"),
        type,
        description: r.get("description") ?? null,
        documentDate,
        validTo,
        active: at != null ? true : validTo === config.validToInfinity,
        sourceClass,
        sourceAuthority,
        corroboration,
        confidence: bd.calibrated,
        confidenceBreakdown: bd,
        inferred: r.get("inferred") === true,
        inferenceType: r.get("inferenceType") ?? null,
        derivedFrom: (r.get("derivedFrom") ?? []) as string[],
      };
    });

    // Brain-derived causal links (separate relationship type; not part of the stated CONNECTION graph).
    // Induced among the returned nodes for the same bounded-payload reason as the CONNECTION edges.
    const causalRes = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CAUSES]->(b:LatticeNode)
      WHERE a.id IN $nodeIds AND b.id IN $nodeIds
      RETURN a.id AS source, b.id AS target, coalesce(r.lag_days, 0) AS lagDays,
             coalesce(r.confidence, 0) AS confidence, r.cause_change AS causeChange, r.effect_change AS effectChange
    `,
      { nodeIds: nodeIdSet }
    );
    const causalEdges: GraphViewCausalEdge[] = causalRes.records.map((r) => ({
      source: r.get("source"),
      target: r.get("target"),
      lagDays: Number(r.get("lagDays") ?? 0),
      confidence: Number(r.get("confidence") ?? 0),
      causeChange: r.get("causeChange") ?? null,
      effectChange: r.get("effectChange") ?? null,
    }));

    // LIMIT must be an integer literal in Memgraph; healLimit is a trusted internal int.
    const limit = Math.max(1, Math.floor(healLimit));
    const healsRes = await session.run(`MATCH (e:HealEvent) RETURN e ORDER BY e.ts DESC LIMIT ${limit}`);
    const heals: GraphViewHeal[] = healsRes.records.map((r) => {
      const e = r.get("e").properties;
      return {
        id: e.id,
        kind: e.kind,
        ts: Number(e.ts ?? 0),
        targetRef: e.target_ref,
        reverted: e.reverted === true,
      };
    });

    const ingestRes = await session.run(`
      MATCH (d:IngestDoc)
      RETURN d.status AS status, count(d) AS n
    `);
    const ingest = { pending: 0, processing: 0, done: 0, failed: 0 };
    for (const rec of ingestRes.records) {
      const status = rec.get("status") as keyof typeof ingest;
      if (status in ingest) ingest[status] = Number(rec.get("n") ?? 0);
    }

    const brainQueue = await brainQueueCounts();
    const communities = await communityCount();
    const insights = await insightCount();
    const contradictions = await openContradictionCount();
    return {
      nodes, edges, causalEdges, heals, ingest, brainQueue, communities, insights, contradictions,
      totalNodes, totalEdges, truncated: totalNodes > nodes.length, generatedAt: Date.now(),
    };
  });
  if (at == null) viewCache = { healLimit, view, at: Date.now() };
  return view;
}
