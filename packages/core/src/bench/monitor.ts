/** 4-gateway benchmark monitor (throwaway) — polls the LIVE daemon (:8088) every 15s for durationSec. */
import { appendFileSync, writeFileSync } from "node:fs";
import { config } from "../config.js";

const base = `http://localhost:${config.healthPort}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const getJson = async (p: string): Promise<any> => { try { return await (await fetch(base + p)).json(); } catch { return null; } };

const out = process.argv[2] || "bench-metrics.jsonl";
const durationSec = process.argv[3] ? Number(process.argv[3]) : 600;
writeFileSync(out, "");
const t0 = Date.now();
const samples: any[] = [];
process.stderr.write(`[monitor] polling ${base} every 15s for ${durationSec}s\n`);
process.stderr.write(`[monitor]   t   nodes(act/tomb) edges(act/ret)  ingest(p/done) brain(p/done)  heals  errs\n`);

while ((Date.now() - t0) / 1000 < durationSec) {
  const t = Math.round((Date.now() - t0) / 1000);
  const [m, g] = await Promise.all([getJson("/metrics"), getJson("/graph")]);
  let errs = 0;
  for (const hb of m?.loops ?? []) errs += hb.errors;
  const nodes = g?.nodes ?? [], edges = g?.edges ?? [], heals = g?.heals ?? [];
  const byKind: Record<string, number> = {};
  for (const h of heals) byKind[h.kind] = (byKind[h.kind] ?? 0) + 1;
  const tomb = nodes.filter((n: any) => n.status !== "active").length;
  const ret = edges.filter((e: any) => !e.active).length;
  const ing = g?.ingest ?? {}, brn = g?.brainQueue ?? {};
  const s = { t, nodesActive: nodes.length - tomb, tomb, edgesActive: edges.length - ret, ret, byKind, ing, brn, errs };
  samples.push(s); appendFileSync(out, JSON.stringify(s) + "\n");
  const H = Object.values(byKind).reduce((a, b) => a + b, 0);
  process.stderr.write(
    `[monitor] ${String(t).padStart(4)}s  ${String(s.nodesActive).padStart(3)}/${String(tomb).padEnd(2)}  ` +
    `${String(s.edgesActive).padStart(3)}/${String(ret).padEnd(2)}  ing ${ing.pending ?? 0}/${ing.done ?? 0}  ` +
    `brn ${brn.pending ?? 0}/${brn.done ?? 0}  H${H}(${JSON.stringify(byKind)}) E${errs}\n`
  );
  await sleep(15000);
}
const last = samples[samples.length - 1];
const report = {
  durationSec, samples: samples.length,
  finalGraph: { nodesActive: last?.nodesActive, tombstoned: last?.tomb, edgesActive: last?.edgesActive, edgesRetired: last?.ret },
  healsByKind: last?.byKind ?? {},
  peakIngestPending: Math.max(...samples.map((x) => x.ing.pending ?? 0)),
  peakBrainPending: Math.max(...samples.map((x) => x.brn.pending ?? 0)),
  ingestDone: last?.ing.done, brainDone: last?.brn.done, totalErrors: last?.errs,
};
process.stderr.write("\n========== BENCH REPORT ==========\n" + JSON.stringify(report, null, 2) + "\n==================================\n");
appendFileSync(out, "REPORT " + JSON.stringify(report) + "\n");
