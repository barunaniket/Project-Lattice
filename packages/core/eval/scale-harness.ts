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
 *   ann             — compare the opt-in LSH full pass vs the exact full pass: recall (the tradeoff) +
 *                     speedup across sizes. In-memory, no DB, no LLM.
 *
 *   LATTICE_SCALE_SIZES=500,1000,2000,4000   LATTICE_SCALE_DIM=256   LATTICE_SCALE_N=10000
 *   npx tsx --env-file=.env packages/core/eval/scale-harness.ts
 */

import "dotenv/config";
import { performance } from "node:perf_hooks";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { buildCandidates, type NodeRow } from "../src/healers/dedup.js";
import { unpackEmbedding } from "../src/embedding-codec.js";
import { runAllHealers, healTimings } from "../src/healers/index.js";
import { config } from "../src/config.js";
import { makeNodeRows, seedGraph } from "./synthetic.js";

function fmt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

/** ANN: measure the opt-in LSH full pass vs the exact full pass — recall (the tradeoff) + speedup. */
function annBench(sizes: number[], dim: number): void {
  console.log(`\n=== ANN: opt-in LSH blocking — recall vs speedup (dim=${dim}, L=${config.dedupAnnTables}, K=${config.dedupAnnBits}) ===\n`);
  console.log("    nodes |  exact |    ann | speedup | exact-cands | ann-recall");
  console.log("  --------+--------+--------+---------+-------------+-----------");
  const key = (c: { a: { id: string }; b: { id: string } }) => (c.a.id < c.b.id ? `${c.a.id}|${c.b.id}` : `${c.b.id}|${c.a.id}`);
  for (const n of sizes) {
    const nodes = makeNodeRows(n, dim);
    const t0 = performance.now(); const exact = buildCandidates(nodes, null, { ann: false }); const em = performance.now() - t0;
    const t1 = performance.now(); const ann = buildCandidates(nodes, null, { ann: true }); const am = performance.now() - t1;
    const annSet = new Set(ann.map(key));
    const recall = exact.length ? exact.filter((c) => annSet.has(key(c))).length / exact.length : 1;
    console.log(
      `  ${String(n).padStart(7)} | ${fmt(em).padStart(6)} | ${fmt(am).padStart(6)} | ${(em / am).toFixed(1).padStart(6)}x | ${String(exact.length).padStart(11)} | ${(recall * 100).toFixed(1).padStart(8)}%`
    );
  }
  console.log(
    "\n  ANN is the OPT-IN sub-quadratic full pass (LATTICE_DEDUP_ANN=1, default OFF). Speedup grows with n;\n" +
    "  recall < 100% is the deliberate tradeoff (pure-cosine pairs LSH missed) — raise L (tables) to recover it.\n" +
    "  Note: at this synthetic data's realistic dup shape, lexical blocking already catches most dups exactly."
  );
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
    embedding: unpackEmbedding(x.get("embedding")), createdAt: Number(x.get("createdAt") ?? 0),
  }));
  const t1 = performance.now();
  const cands = buildCandidates(nodes, null);
  const candMs = performance.now() - t1;
  console.log(`  loaded ${nodes.length} nodes from Memgraph in ${fmt(loadMs)}`);
  console.log(`  buildCandidates(full) over ${((n * (n - 1)) / 2).toLocaleString()} pairs in ${fmt(candMs)} → ${cands.length} candidates`);
  console.log(`  (incremental scope would make this O(|dirty|×n) instead — the fix lever)`);
}

/**
 * CYCLE: the whole heal loop at volume — seed N, then run K real runAllHealers() cycles and print
 * per-healer wall-clock from healTimings(). Cycle 1 is COLD (initSchema marks everything dirty →
 * full pass + cache warm); later cycles are the SETTLED steady state (empty dirty set → the idle
 * fast-path, which is what the 60s loop pays forever). Judges may be unreachable — healers fail safe,
 * so detection/scan cost (the thing that scales with N) is still fully exercised. No LLM spend.
 */
async function cycleBench(n: number, dim: number, cycles: number): Promise<void> {
  await withSession((s) => s.run("MATCH (x) DETACH DELETE x"));
  await initSchema(); // also seeds heal_dirty=true on every node → cycle 1 is the honest cold pass
  await seedGraph(n, dim);

  console.log(`\n=== CYCLE: runAllHealers() at ${n} nodes (dim=${dim}, ${cycles} cycles) ===\n`);
  for (let i = 1; i <= cycles; i++) {
    const t0 = performance.now();
    const summary = await runAllHealers();
    const total = performance.now() - t0;
    const t = healTimings();
    const per = Object.entries(t)
      .map(([k, v]) => `${k}=${fmt(v as number)}`)
      .join(" ");
    console.log(
      `  cycle ${i} (${i === 1 ? "cold" : "settled"}): total=${fmt(total)} | ${per} | mutations=${summary.total}`
    );
  }
}

async function main(): Promise<void> {
  const mode = (process.env.LATTICE_SCALE_MODE ?? "micro").toLowerCase();
  const dim = Number(process.env.LATTICE_SCALE_DIM ?? 256);
  if (mode === "micro") {
    const sizes = (process.env.LATTICE_SCALE_SIZES ?? "500,1000,2000,4000").split(",").map((x) => parseInt(x.trim(), 10)).filter(Boolean);
    microBench(sizes, dim);
  } else if (mode === "ann") {
    const sizes = (process.env.LATTICE_SCALE_SIZES ?? "500,1000,2000,4000").split(",").map((x) => parseInt(x.trim(), 10)).filter(Boolean);
    annBench(sizes, dim);
  } else if (mode === "seed") {
    await seedGraph(Number(process.env.LATTICE_SCALE_N ?? 10000), dim);
  } else if (mode === "dbscan") {
    await dbScanBench(Number(process.env.LATTICE_SCALE_N ?? 10000), dim);
  } else if (mode === "cycle") {
    await cycleBench(
      Number(process.env.LATTICE_SCALE_N ?? 10000),
      dim,
      Number(process.env.LATTICE_SCALE_CYCLES ?? 4)
    );
  } else {
    console.error(`unknown LATTICE_SCALE_MODE: ${mode} (micro | ann | seed | dbscan | cycle)`);
  }
  await closeDriver();
}

main().catch(async (err) => {
  console.error("SCALE HARNESS FAILED:", err);
  await closeDriver();
  process.exit(1);
});
