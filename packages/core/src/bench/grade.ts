/** 4-gateway benchmark grader (throwaway) — grades infra + healing + provenance + RAG vs ground truth. */
import { readFileSync } from "node:fs";
import { config } from "../config.js";

const base = `http://localhost:${config.healthPort}`;
const corpus = JSON.parse(readFileSync(process.argv[2] || "bench-corpus.json", "utf8"));
const gt = corpus.groundTruth;
const get = async (p: string): Promise<any> => (await fetch(base + p)).json();

const g = await get("/graph");
const nodes = g.nodes ?? [], edges = g.edges ?? [], heals = g.heals ?? [];
const active = nodes.filter((n: any) => n.status === "active");
const tomb = nodes.filter((n: any) => n.status !== "active");
const retired = edges.filter((e: any) => !e.active);
const byKind: Record<string, number> = {};
for (const h of heals) byKind[h.kind] = (byKind[h.kind] ?? 0) + 1;

// Provenance: count active nodes by source_class + authority.
const byClass: Record<string, { count: number; authorities: Set<number> }> = {};
for (const n of active) {
  const c = n.sourceClass ?? "null";
  byClass[c] = byClass[c] ?? { count: 0, authorities: new Set() };
  byClass[c].count++;
  if (n.sourceAuthority != null) byClass[c].authorities.add(n.sourceAuthority);
}
const classSummary: Record<string, any> = {};
for (const [c, v] of Object.entries(byClass)) classSummary[c] = { count: v.count, authorities: [...v.authorities] };

// Best-source-wins across classes: the company is asserted by doc+structured+external -> expect 1.0.
const companyNode = active.find((n: any) => n.label === gt.multiClassEntity);

// RAG needle.
let ragHit = false, ragTop = "";
try {
  const q = await get(`/query?q=${encodeURIComponent(gt.rag.query)}`);
  const ps = (q.passages ?? []) as any[];
  ragTop = ps.map((p) => `${p.sourceClass}:${(p.text ?? "").slice(0, 40)}`).join(" | ");
  ragHit = ps.some((p) => String(p.text ?? "").toLowerCase().includes(String(gt.rag.expect).toLowerCase()));
} catch (e) { ragTop = `query failed: ${(e as Error).message}`; }

console.log(JSON.stringify({
  graph: { nodesActive: active.length, tombstoned: tomb.length, edgesActive: edges.length - retired.length, edgesRetired: retired.length },
  healsByKind: byKind,
  provenanceByClass: classSummary,
  bestSourceWins_company: companyNode
    ? { label: companyNode.label, sourceClass: companyNode.sourceClass, sourceAuthority: companyNode.sourceAuthority, expect: 1.0 }
    : "company node not found",
  planted: { ownerTransfers: gt.ownerTransfers.length, dedupHints: gt.dedupHints, fillerMessages: gt.fillerCount },
  retiredEdges: retired.map((e: any) => `${e.source} -[${e.type}]-> ${e.target}`),
  tombstonedNodes: tomb.map((n: any) => `${n.label} -> ${n.mergedInto}`),
  rag: { query: gt.rag.query, expect: gt.rag.expect, hit: ragHit, top: ragTop.slice(0, 220) },
}, null, 2));

console.log("\nACTIVE NODES (label | class | authority) — filler should NOT appear:");
console.log(active.sort((a: any, b: any) => (b.sourceAuthority ?? 0) - (a.sourceAuthority ?? 0))
  .map((n: any) => `  ${(n.label ?? "").padEnd(24)} | ${String(n.sourceClass).padEnd(11)} | ${n.sourceAuthority}`).join("\n"));
