/**
 * Read-only projection of the live graph for the frontend canvas.
 *
 * Surfaces the new model so the UI can show self-healing as it happens: node status
 * (active vs tombstoned/merged), edge validity windows (active vs retired by the timeline
 * healer), recent heal events, and the ingestion queue breakdown.
 */

import { withSession } from "./db.js";
import { brainQueueCounts } from "./rag/brain-queue.js";
import { computeConfidence } from "./confidence.js";
import { communityCount } from "./sensemaking.js";
import { insightCount } from "./insights/insights.js";
import { config } from "./config.js";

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

export interface GraphView {
  nodes: GraphViewNode[];
  edges: GraphViewEdge[];
  heals: GraphViewHeal[];
  ingest: { pending: number; processing: number; done: number; failed: number };
  brainQueue: { pending: number; processing: number; done: number; failed: number };
  communities: number;
  insights: number;
  generatedAt: number;
}

// Short-lived cache so frequent frontend polls don't re-scan the whole graph every time.
let viewCache: { healLimit: number; view: GraphView; at: number } | null = null;

export async function getGraphView(healLimit = 25): Promise<GraphView> {
  const now = Date.now();
  if (viewCache && viewCache.healLimit === healLimit && now - viewCache.at < config.graphCacheTtlMs) {
    return viewCache.view;
  }
  const view = await withSession(async (session) => {
    const nodesRes = await session.run(`
      MATCH (n:LatticeNode)
      RETURN n.id AS id, n.type AS type, n.label AS label,
             coalesce(n.status, 'active') AS status, n.merged_into AS mergedInto,
             n.source_class AS sourceClass, n.source_authority AS sourceAuthority,
             coalesce(n.corroboration, 0) AS corroboration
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

    const edgesRes = await session.run(`
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      RETURN a.id AS source, b.id AS target, r.type AS type, r.description AS description,
             r.document_date AS documentDate, r.valid_to AS validTo,
             r.source_class AS sourceClass, r.source_authority AS sourceAuthority,
             coalesce(r.corroboration, 0) AS corroboration,
             coalesce(r.inferred, false) AS inferred, r.inference_type AS inferenceType,
             coalesce(r.derived_from, []) AS derivedFrom
    `);
    const edges: GraphViewEdge[] = edgesRes.records.map((r) => {
      const validTo = r.get("validTo") ?? null;
      const sourceAuthority = r.get("sourceAuthority") != null ? Number(r.get("sourceAuthority")) : null;
      const corroboration = Number(r.get("corroboration") ?? 0);
      return {
        source: r.get("source"),
        target: r.get("target"),
        type: r.get("type"),
        description: r.get("description") ?? null,
        documentDate: r.get("documentDate") ?? null,
        validTo,
        active: validTo === config.validToInfinity,
        sourceClass: r.get("sourceClass") ?? null,
        sourceAuthority,
        corroboration,
        confidence: computeConfidence({ sourceAuthority, corroboration }),
        inferred: r.get("inferred") === true,
        inferenceType: r.get("inferenceType") ?? null,
        derivedFrom: (r.get("derivedFrom") ?? []) as string[],
      };
    });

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
    return { nodes, edges, heals, ingest, brainQueue, communities, insights, generatedAt: Date.now() };
  });
  viewCache = { healLimit, view, at: Date.now() };
  return view;
}
