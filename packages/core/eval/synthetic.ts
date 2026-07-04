/**
 * Synthetic graph generation + seeding — shared by the scale harness (`scale-harness.ts`) and the
 * sustained-soak driver (`soak.ts`). Kept in its own module (no `main()` side-effect) so importing the
 * helpers never kicks off another harness's run.
 *
 * The whole point is $0 cost: deterministic synthetic embeddings (no embedding API) + a direct Cypher
 * seed (no extraction). Scale = graph-algorithm cost, not LLM cost, so this is the right free proxy.
 */

import { withSession } from "../src/db.js";
import { config } from "../src/config.js";
import { packEmbedding } from "../src/embedding-codec.js";
import type { NodeRow } from "../src/healers/dedup.js";

export const INF = config.validToInfinity;
export const NODE_TYPES = ["System", "Person", "Process", "Policy", "Condition", "Action"];

/** Deterministic PRNG (mulberry32) so runs are reproducible without a real RNG/seed dependency. */
export function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A synthetic unit vector of length `dim`, seeded — stands in for an embedding (no API call). */
export function unitVec(r: () => number, dim: number, base?: number[], noise = 0): number[] {
  const v = new Array<number>(dim);
  let norm = 0;
  for (let i = 0; i < dim; i++) {
    const x = base ? base[i] + (r() - 0.5) * noise : r() - 0.5;
    v[i] = x; norm += x * x;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}

/**
 * Generate `n` synthetic NodeRows. Every `dupEvery`-th node is a near-duplicate of a prior node (a
 * tweaked label + a high-cosine embedding) so the dedup candidate + merge path is genuinely exercised;
 * the rest get near-orthogonal random vectors. The O(n²) comparison cost is paid regardless of matches.
 */
export function makeNodeRows(n: number, dim: number, dupEvery = 20): NodeRow[] {
  const r = rng(0x1a771ce);
  const rows: NodeRow[] = [];
  for (let i = 0; i < n; i++) {
    const type = NODE_TYPES[i % NODE_TYPES.length];
    const isDup = i > 0 && i % dupEvery === 0;
    if (isDup) {
      const src = rows[i - 1];
      rows.push({
        id: `sn_${i}`,
        type: src.type,
        label: `${src.label} (alias)`, // a near-dup label that normalizeLabel will line up
        embedding: unitVec(r, dim, src.embedding as number[], 0.05),
        createdAt: i,
      });
    } else {
      rows.push({ id: `sn_${i}`, type, label: `${type} Service ${i}`, embedding: unitVec(r, dim), createdAt: i });
    }
  }
  return rows;
}

/**
 * Seed `n` synthetic nodes (+ a dependency chain) into Memgraph. Every node is committed with
 * `heal_dirty = true`, so the first heal cycle after seeding is a full (bulk-bootstrap) pass — exactly
 * the path that hits the O(n²) candidate wall. No extraction, no embedding API.
 */
export async function seedGraph(n: number, dim: number, batch = 2000): Promise<void> {
  const rows = makeNodeRows(n, dim);
  console.log(`[synthetic] seeding ${n} nodes (dim=${dim}) in batches of ${batch}…`);
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    await withSession((s) =>
      s.run(
        `UNWIND $rows AS r
         CREATE (nd:LatticeNode { id: r.id })
         SET nd.label = r.label, nd.type = r.type, nd.status = 'active', nd.created_at = r.createdAt,
             nd.source_class = 'doc', nd.source_authority = 0.8, nd.source_refs = ['scale-harness'],
             nd.corroboration = 1, nd.embedding = r.embedding, nd.embedding_label = r.label, nd.heal_dirty = true`,
        // Store packed (base64 Float32) — matches production storage so the harness measures the real
        // marshaling cost, not a legacy list-of-doubles the daemon no longer writes.
        { rows: slice.map((x) => ({ id: x.id, label: x.label, type: x.type, createdAt: x.createdAt, embedding: x.embedding ? packEmbedding(x.embedding) : null })) }
      )
    );
    process.stderr.write(`\r[synthetic] seeded ${Math.min(i + batch, n)}/${n}`);
  }
  process.stderr.write("\n");
  // Plant a dependency chain so timeline/reasoner have real work. NOTE: Memgraph requires LIMIT to be an
  // integer LITERAL (the driver sends JS numbers as floats) — inline a trusted int, never a param.
  const chain = Math.min(n, 2000);
  await withSession((s) =>
    s.run(
      `MATCH (a:LatticeNode) WITH a ORDER BY a.id LIMIT ${Math.floor(chain)}
       WITH collect(a) AS ns
       UNWIND range(0, size(ns)-2) AS i
       WITH ns[i] AS x, ns[i+1] AS y
       CREATE (x)-[e:CONNECTION { type: 'DEPENDS_ON' }]->(y)
       SET e.created_at = x.created_at, e.description = 'synthetic dependency', e.document_date = '2026-01-15',
           e.doc_ts = $jan, e.valid_from = '2026-01-15', e.valid_to = $inf,
           e.source_class = 'doc', e.source_authority = 0.8, e.source_refs = ['scale-harness'],
           e.corroboration = 1, e.inferred = false`,
      { jan: Date.parse("2026-01-15"), inf: INF }
    )
  );
  console.log(`[synthetic] seed complete: ${n} nodes + a ${chain}-long dependency chain.`);
}
