/**
 * Sustained soak — runs the REAL heal loop over a large synthetic graph for many cycles and records a
 * time-series of latency + memory, so "we guess it holds at volume" becomes a measured curve. $0 API.
 *
 * What it measures (the headline deliverable of the scale-proof workstream):
 *   - Cycle 1 is the BULK-BOOTSTRAP pass: the seed marks every node `heal_dirty`, so the first heal
 *     cycle is a full (scope=null) candidate pass — exactly the O(n²) wall (~18h→~2–4h @100k finding).
 *   - Cycles 2..M re-dirty a small random sample to simulate ongoing ingest, exercising the incremental
 *     dirty-set path → steady-state cycle time + the memory slope (leak detector) over time.
 *   - Two memory signals: the Node process RSS/heap (catches heal-code leaks — growing memo maps, the
 *     HealController, etc.) AND Memgraph's own `SHOW STORAGE INFO` (catches the 1024-dim embedding
 *     storage cost at volume).
 *
 * Cost: $0. Point the judge lane at the free fake judge so heal cycles never spend a credit:
 *   1) npm run scale:judge                 # starts the fake judge on :11499
 *   2) LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1 npm run soak
 *
 * Knobs:
 *   LATTICE_SOAK_N=10000               nodes to seed (10k / 50k / 100k)
 *   LATTICE_SOAK_DIM=256               synthetic embedding dim (production is 1024 — set it to match)
 *   LATTICE_SOAK_CYCLES=60             heal cycles to run
 *   LATTICE_SOAK_DIRTY_PER_CYCLE=100   nodes re-dirtied each cycle after the bootstrap (ingest churn)
 *   LATTICE_SOAK_SKIP_SEED=1           run against an already-seeded graph (no wipe, no seed)
 *   LATTICE_SOAK_REPORT=path.csv       report path (default eval/soak-report-<N>-<ts>.csv)
 *   LATTICE_SOAK_ALLOW_REMOTE_JUDGE=1  permit a non-localhost judge (otherwise refuse — $0 guard rail)
 */

import "dotenv/config";
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { runAllHealers, type HealSummary } from "../src/healers/index.js";
import { markNodesDirty } from "../src/healers/heal-scope.js";
import { config } from "../src/config.js";
import { seedGraph } from "./synthetic.js";

const num = (k: string, d: number): number => Number(process.env[k] ?? d);
const flag = (k: string): boolean => ["1", "true", "yes"].includes((process.env[k] ?? "").toLowerCase());

function fmt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

/** Least-squares slope of ys over xs (ys per unit x). Used as the memory-leak signal (MB/cycle). */
function slope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  return sxx === 0 ? 0 : sxy / sxx;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Parse a Memgraph storage-info value ("782.88MiB", "11.53GiB", "0B", "unlimited") into MB, or null. */
function toMb(s: unknown): number | null {
  const m = String(s ?? "").trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB)?$/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  const f: Record<string, number> = {
    b: 1 / 1048576, kib: 1 / 1024, mib: 1, gib: 1024, tib: 1048576, kb: 1 / 1024, mb: 1, gb: 1024,
  };
  return v * (f[(m[2] ?? "b").toLowerCase()] ?? 1 / 1048576);
}

/**
 * Best-effort Memgraph memory via `SHOW STORAGE INFO`. Values are unit-suffixed strings; key names vary
 * by version. `memory_tracked` ≈ graph+query data allocations (the 1024-dim embedding storage signal);
 * `memory_res` ≈ the Memgraph process RSS. Never throws — returns nulls on error.
 */
async function storageInfo(): Promise<{ trackedMb: number | null; resMb: number | null }> {
  try {
    return await withSession(async (s) => {
      const res = await s.run("SHOW STORAGE INFO");
      const map = new Map<string, unknown>();
      for (const r of res.records) map.set(String(r.get(r.keys[0]) ?? "").toLowerCase(), r.get(r.keys[1]));
      return {
        trackedMb: toMb(map.get("memory_tracked") ?? map.get("query+graph_memory_tracked")),
        resMb: toMb(map.get("memory_res") ?? map.get("memory_usage")),
      };
    });
  } catch {
    return { trackedMb: null, resMb: null };
  }
}

/** Re-dirty a random sample of active nodes to simulate ongoing ingest churn between cycles. */
async function reDirtySample(k: number): Promise<number> {
  if (k <= 0) return 0;
  // Memgraph requires LIMIT to be an integer LITERAL (the driver sends JS numbers as floats).
  const ids = await withSession(async (s) => {
    const res = await s.run(
      `MATCH (n:LatticeNode) WHERE n.status = 'active' WITH n ORDER BY rand() LIMIT ${Math.floor(k)} RETURN n.id AS id`
    );
    return res.records.map((r) => r.get("id") as string);
  });
  await markNodesDirty(ids);
  return ids.length;
}

interface Sample {
  cycle: number;
  elapsedS: number;
  cycleMs: number;
  heals: number;
  nodeRssMb: number;
  nodeHeapMb: number;
  mgTrackedMb: number | null;
  mgResMb: number | null;
}

async function main(): Promise<void> {
  const N = num("LATTICE_SOAK_N", 10000);
  const DIM = num("LATTICE_SOAK_DIM", 256);
  const CYCLES = num("LATTICE_SOAK_CYCLES", 60);
  const DIRTY = num("LATTICE_SOAK_DIRTY_PER_CYCLE", 100);
  const skipSeed = flag("LATTICE_SOAK_SKIP_SEED");

  // --- $0 guard rail: refuse to soak against a non-local (paid) judge unless explicitly allowed. ---
  const judgeUrl = config.judgeBaseUrl ?? "";
  const judgeIsLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(judgeUrl);
  if (!judgeIsLocal && !flag("LATTICE_SOAK_ALLOW_REMOTE_JUDGE")) {
    console.error(
      `\n[soak] REFUSING TO RUN: judge lane points at a non-local endpoint (${judgeUrl || "unset"}).\n` +
      `       A soak fires many judge calls — against a paid endpoint that costs real money.\n` +
      `       Fix: start the free fake judge and point at it —\n` +
      `         npm run scale:judge\n` +
      `         LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1 npm run soak\n` +
      `       Or set LATTICE_SOAK_ALLOW_REMOTE_JUDGE=1 to override (you accept the cost).\n`
    );
    process.exit(2);
  }
  const usingFakeJudge = /:11499/.test(judgeUrl);
  console.log(
    `\n=== SOAK: N=${N} dim=${DIM} cycles=${CYCLES} dirty/cycle=${DIRTY} ===\n` +
    `judge: ${judgeUrl || "(default)"}${usingFakeJudge ? "  [fake judge — $0, instant]" : judgeIsLocal ? "  [local]" : "  [REMOTE — costs money]"}\n` +
    (DIM !== 1024 ? `note: production embedding dim is 1024; this run uses ${DIM} (per-pair cosine ~${(1024 / DIM).toFixed(1)}x lighter)\n` : "")
  );

  await initSchema();
  if (!skipSeed) {
    await withSession((s) => s.run("MATCH (x) DETACH DELETE x"));
    await seedGraph(N, DIM);
  } else {
    console.log("[soak] LATTICE_SOAK_SKIP_SEED set — running against the existing graph (no wipe/seed).");
  }

  const samples: Sample[] = [];
  const startWall = performance.now();
  let totalHeals = 0;

  for (let cycle = 1; cycle <= CYCLES; cycle++) {
    // After the bootstrap pass (cycle 1), simulate ingest churn so later cycles do incremental work.
    if (cycle > 1 && DIRTY > 0) await reDirtySample(DIRTY);

    const t0 = performance.now();
    let summary: HealSummary;
    try {
      summary = await runAllHealers();
    } catch (err) {
      console.error(`[soak] heal cycle ${cycle} threw — recording and continuing:`, (err as Error).message);
      summary = { timeline: 0, dedup: 0, redundancy: 0, integrity: 0, contradiction: 0, reasoner: 0, total: 0 };
    }
    const cycleMs = performance.now() - t0;
    totalHeals += summary.total;

    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc) gc(); // if run with --expose-gc, get a truer RSS (optional; soak works fine without it)
    const mem = process.memoryUsage();
    const mg = await storageInfo();
    const sample: Sample = {
      cycle,
      elapsedS: (performance.now() - startWall) / 1000,
      cycleMs,
      heals: summary.total,
      nodeRssMb: mem.rss / (1024 * 1024),
      nodeHeapMb: mem.heapUsed / (1024 * 1024),
      mgTrackedMb: mg.trackedMb,
      mgResMb: mg.resMb,
    };
    samples.push(sample);

    const tag = cycle === 1 ? " (bootstrap full pass)" : "";
    console.log(
      `  cycle ${String(cycle).padStart(3)}/${CYCLES} | ${fmt(cycleMs).padStart(8)} | heals ${String(sample.heals).padStart(4)} | ` +
      `node rss ${sample.nodeRssMb.toFixed(0)}mb heap ${sample.nodeHeapMb.toFixed(0)}mb | ` +
      `mg ${sample.mgTrackedMb != null ? sample.mgTrackedMb.toFixed(0) + "mb" : "n/a"}${tag}`
    );
  }

  // --- report ---
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const here = join(fileURLToPath(new URL(".", import.meta.url)));
  const reportPath = process.env.LATTICE_SOAK_REPORT ?? join(here, `soak-report-${N}-${ts}.csv`);
  const header = "cycle,elapsed_s,cycle_ms,heals,node_rss_mb,node_heap_mb,mg_tracked_mb,mg_res_mb";
  const lines = samples.map((s) =>
    [s.cycle, s.elapsedS.toFixed(1), s.cycleMs.toFixed(1), s.heals, s.nodeRssMb.toFixed(1), s.nodeHeapMb.toFixed(1),
     s.mgTrackedMb?.toFixed(1) ?? "", s.mgResMb?.toFixed(1) ?? ""].join(",")
  );
  writeFileSync(reportPath, [header, ...lines].join("\n") + "\n");

  // --- summary ---
  const steady = samples.filter((s) => s.cycle > 1);
  const bootstrapMs = samples[0]?.cycleMs ?? 0;
  const steadyMs = steady.map((s) => s.cycleMs);
  const cycles = samples.map((s) => s.cycle);
  const rssSlope = slope(cycles, samples.map((s) => s.nodeRssMb)); // MB per cycle
  const rssGrowth = (samples.at(-1)?.nodeRssMb ?? 0) - (samples[0]?.nodeRssMb ?? 0);
  const mgFirst = samples.find((s) => s.mgTrackedMb != null)?.mgTrackedMb ?? null;
  const mgLast = [...samples].reverse().find((s) => s.mgTrackedMb != null)?.mgTrackedMb ?? null;
  const wallS = (performance.now() - startWall) / 1000;
  // Heuristic leak flag: RSS climbing > 0.5 MB/cycle AND total growth meaningful vs the heap.
  const leakSuspect = rssSlope > 0.5 && rssGrowth > 50;

  console.log(`\n=== SOAK SUMMARY (N=${N}, ${CYCLES} cycles, ${fmt(wallS * 1000)} wall) ===`);
  console.log(`  bootstrap (cycle 1, full pass): ${fmt(bootstrapMs)}`);
  console.log(`  steady-state cycle time:        median ${fmt(median(steadyMs))}  (min ${fmt(Math.min(...steadyMs, bootstrapMs))} / max ${fmt(Math.max(...steadyMs, 0))})`);
  console.log(`  total heals applied:            ${totalHeals}${usingFakeJudge ? "  (expected ~0 with fake judge)" : ""}`);
  console.log(`  node RSS: ${(samples[0]?.nodeRssMb ?? 0).toFixed(0)}mb → ${(samples.at(-1)?.nodeRssMb ?? 0).toFixed(0)}mb  (slope ${rssSlope.toFixed(2)} MB/cycle, growth ${rssGrowth.toFixed(0)}mb)`);
  if (mgFirst != null && mgLast != null) console.log(`  Memgraph tracked mem: ${mgFirst.toFixed(0)}mb → ${mgLast.toFixed(0)}mb (graph+query allocations)`);
  console.log(`  leak signal: ${leakSuspect ? "⚠️  RSS trending UP — investigate (memo maps / controller state)" : "✅ flat (no obvious leak)"}`);
  console.log(`\n  report: ${reportPath}\n`);

  await closeDriver();
}

main().catch(async (err) => {
  console.error("SOAK FAILED:", err);
  await closeDriver();
  process.exit(1);
});
