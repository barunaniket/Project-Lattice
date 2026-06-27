/**
 * Scale harness — proves (or breaks) the engine at volume WITHOUT spending a cent on LLM APIs.
 *
 * The key insight: the heal loop's LLM cost is BUDGET-CAPPED per cycle (dedupBudgetPerCycle, etc.), so it
 * does not grow with graph size. What grows is the GRAPH ALGORITHMS — `buildCandidates` (O(n²) all-pairs
 * cosine + per-pair label normalization) and the full-graph scans. Those need no paid API to stress, so
 * this harness uses synthetic nodes with SYNTHETIC deterministic embeddings (no embedding API) and a
 * direct Cypher seed (no extraction). The only LLM in a heal cycle — the judge — can be pointed at the
 * free local stub (`fake-judge.ts`) for full-loop runs.
 *
 * Modes (LATTICE_SCALE_MODE):
 *   micro (default) — time buildCandidates() in-memory across sizes. Zero DB, zero LLM, runs in seconds.
 *                     The headline: watch the O(n²) wall and the O(n²) normalizeLabel calls.
 *   seed            — write N synthetic nodes+edges into Memgraph (planted dups + supersessions + chains)
 *                     so you can run the real healers against volume (with the fake judge → free).
 *   dbscan          — seed N, then time the REAL DB node-load + full buildCandidates at scale (no LLM).
 *
 *   LATTICE_SCALE_SIZES=500,1000,2000,4000   LATTICE_SCALE_DIM=256   LATTICE_SCALE_N=10000
 *   npx tsx --env-file=.env packages/core/eval/scale-harness.ts
 */

import "dotenv/config";
import { performance } from "node:perf_hooks";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { buildCandidates, type NodeRow } from "../src/healers/dedup.js";
import { config } from "../src/config.js";

const INF = config.validToInfinity;
const NODE_TYPES = ["System", "Person", "Process", "Policy", "Condition", "Action"];

// --- deterministic PRNG (mulberry32) so runs are reproducible without a real RNG/seed dependency ---
function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A synthetic unit vector of length `dim`, seeded — stands in for an embedding (no API call). */
function unitVec(r: () => number, dim: number, base?: number[], noise = 0): number[] {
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

function fmt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

/** MICRO: time the pure O(n²) candidate generation across sizes. No DB, no LLM. */
function microBench(sizes: number[], dim: number): void {
  console.log(`\n=== MICRO: buildCandidates() (full O(n^2), scope=null) — dim=${dim} ===`);
  console.log("(per-pair cost scales linearly with embedding dim; production dim = 1024)\n");
  console.log("    nodes |        pairs |     time |   ms/1k-pairs | candidates | extrapolation");
  console.log("  --------+-------------+----------+---------------+------------+----------------");
  let prev: { n: number; ms: number } | null = null;
  for (const n of sizes) {
    const nodes = makeNodeRows(n, dim);
    const pairs = (n * (n - 1)) / 2;
    const t0 = performance.now();
    const cands = buildCandidates(nodes, null);
    const ms = performance.now() - t0;
    const per1k = (ms / pairs) * 1000;
    // extrapolate to 100k from THIS point assuming pure O(n^2)
    const at100k = (ms * (100_000 / n) ** 2);
    const ratio = prev ? ` (${(ms / prev.ms).toFixed(1)}x for ${(n / prev.n).toFixed(0)}x nodes)` : "";
    console.log(
      `  ${String(n).padStart(7)} | ${String(pairs).padStart(11)} | ${fmt(ms).padStart(8)} | ${per1k.toFixed(3).padStart(13)} | ${String(cands.length).padStart(10)} | ~${fmt(at100k)} @100k${ratio}`
    );
    prev = { n, ms };
  }
  console.log(
    "\n  Reading it: time should ~4x each time nodes ~2x (the O(n^2) signature). The @100k column is the\n" +
    "  projected single-call cost of a full (non-incremental) candidate pass at 100k nodes."
  );
}

// --- DB seeding for full-scale / dbscan runs (synthetic, no extraction, no embedding API) ---

async function seedGraph(n: number, dim: number, batch = 2000): Promise<void> {
  const rows = makeNodeRows(n, dim);
  console.log(`[scale] seeding ${n} nodes (dim=${dim}) in batches of ${batch}…`);
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    await withSession((s) =>
      s.run(
        `UNWIND $rows AS r
         CREATE (nd:LatticeNode { id: r.id })
         SET nd.label = r.label, nd.type = r.type, nd.status = 'active', nd.created_at = r.createdAt,
             nd.source_class = 'doc', nd.source_authority = 0.8, nd.source_refs = ['scale-harness'],
             nd.corroboration = 1, nd.embedding = r.embedding, nd.embedding_label = r.label, nd.heal_dirty = true`,
        { rows: slice.map((x) => ({ id: x.id, label: x.label, type: x.type, createdAt: x.createdAt, embedding: x.embedding })) }
      )
    );
    process.stderr.write(`\r[scale] seeded ${Math.min(i + batch, n)}/${n}`);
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
  console.log(`[scale] seed complete: ${n} nodes + a ${chain}-long dependency chain.`);
}

/** DBSCAN: seed N, then time the REAL DB node-load + full buildCandidates at scale. No LLM. */
async function dbScanBench(n: number, dim: number): Promise<void> {
  await initSchema();
  await withSession((s) => s.run("MATCH (x) DETACH DELETE x"));
  await seedGraph(n, dim);

  console.log(`\n=== DBSCAN: real node-load + full buildCandidates at ${n} nodes ===`);
  const t0 = performance.now();
  const recs = await withSession((s) =>
    s.run(`MATCH (nd:LatticeNode) WHERE nd.status = 'active' RETURN nd.id AS id, nd.type AS type, nd.label AS label, nd.embedding AS embedding, nd.created_at AS createdAt`)
  ).then((r) => r.records);
  const loadMs = performance.now() - t0;
  const nodes: NodeRow[] = recs.map((x) => ({
    id: x.get("id"), type: x.get("type"), label: x.get("label"),
    embedding: (x.get("embedding") as number[]) ?? null, createdAt: Number(x.get("createdAt") ?? 0),
  }));
  const t1 = performance.now();
  const cands = buildCandidates(nodes, null);
  const candMs = performance.now() - t1;
  console.log(`  loaded ${nodes.length} nodes from Memgraph in ${fmt(loadMs)}`);
  console.log(`  buildCandidates(full) over ${((n * (n - 1)) / 2).toLocaleString()} pairs in ${fmt(candMs)} → ${cands.length} candidates`);
  console.log(`  (incremental scope would make this O(|dirty|×n) instead — the fix lever)`);
}

async function main(): Promise<void> {
  const mode = (process.env.LATTICE_SCALE_MODE ?? "micro").toLowerCase();
  const dim = Number(process.env.LATTICE_SCALE_DIM ?? 256);
  if (mode === "micro") {
    const sizes = (process.env.LATTICE_SCALE_SIZES ?? "500,1000,2000,4000").split(",").map((x) => parseInt(x.trim(), 10)).filter(Boolean);
    microBench(sizes, dim);
  } else if (mode === "seed") {
    await seedGraph(Number(process.env.LATTICE_SCALE_N ?? 10000), dim);
  } else if (mode === "dbscan") {
    await dbScanBench(Number(process.env.LATTICE_SCALE_N ?? 10000), dim);
  } else {
    console.error(`unknown LATTICE_SCALE_MODE: ${mode} (micro | seed | dbscan)`);
  }
  await closeDriver();
}

main().catch(async (err) => {
  console.error("SCALE HARNESS FAILED:", err);
  await closeDriver();
  process.exit(1);
});
