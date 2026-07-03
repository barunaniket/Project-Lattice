/**
 * Lattice evaluation harness.
 *
 * Runs the REAL extraction -> reconcile -> heal pipeline over a hand-labeled dataset and reports
 * honest accuracy numbers, separating the two things that matter:
 *   - FINDING: extraction precision/recall (nodes + edges) and relation-type accuracy.
 *   - CONNECTING: end-to-end JOIN purity — does each real-world entity (appearing under different
 *     surface forms across documents) resolve to exactly ONE node in the final healed graph?
 *
 * Point it at a THROWAWAY Memgraph and run with LATTICE_EVAL_WIPE=1 (it clears the graph first
 * for a clean measurement). Extraction is non-deterministic, so numbers vary run to run.
 *
 *   LATTICE_BOLT_URL=bolt://localhost:7689 LATTICE_EVAL_WIPE=1 npm run eval
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { streamAndExtractGraph, GraphFragment } from "../src/extractor.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { selectRelevantEntities } from "../src/entity-linking.js";
import { provenanceFor } from "../src/provenance.js";
import { runAllHealers } from "../src/healers/index.js";

interface Entity { types: string[]; aliases: string[] }
interface ExpEdge { source: string; target: string; types: string[] }
interface Doc { id: string; date: string; text: string; nodes: string[]; edges: ExpEdge[] }
interface Dataset { entities: Record<string, Entity>; documents: Doc[]; joinCritical: string[] }

const here = dirname(fileURLToPath(import.meta.url));
// Dataset is pluggable via LATTICE_EVAL_DATASET (path relative to cwd, or absolute).
const datasetPath = process.env.LATTICE_EVAL_DATASET
  ? join(process.cwd(), process.env.LATTICE_EVAL_DATASET)
  : join(here, "dataset.json");
const data: Dataset = JSON.parse(readFileSync(datasetPath, "utf-8"));
console.log(`[eval] dataset: ${datasetPath}`);

// ---------- deterministic matching ----------
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const tokens = (s: string) => new Set(norm(s).split(" ").filter(Boolean));
const isSubset = (a: Set<string>, b: Set<string>) => [...a].every((t) => b.has(t));

/** Does a free-text label refer to one of an entity's aliases? */
function labelMatchesEntity(label: string, e: Entity): boolean {
  const nl = norm(label);
  const tl = tokens(label);
  for (const alias of e.aliases) {
    const na = norm(alias);
    if (na === nl) return true;
    const ta = tokens(alias);
    // subset both ways handles "Auth Gateway" vs "IAM Auth Gateway", but require >=2 shared
    // tokens to avoid matching on a single generic word like "gateway".
    const shared = [...ta].filter((t) => tl.has(t)).length;
    if (shared >= 2 && (isSubset(ta, tl) || isSubset(tl, ta))) return true;
  }
  return false;
}

/** Resolve a label to the best matching entity key (exact alias preferred), or null. */
function resolveKey(label: string): string | null {
  let subsetHit: string | null = null;
  for (const [key, e] of Object.entries(data.entities)) {
    const nl = norm(label);
    if (e.aliases.some((a) => norm(a) === nl)) return key; // exact alias wins
    if (subsetHit === null && labelMatchesEntity(label, e)) subsetHit = key;
  }
  return subsetHit;
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%  (${n}/${d})`;
}

async function wipeGraph(): Promise<void> {
  await withSession((s) => s.run(`MATCH (n) DETACH DELETE n`));
}

async function main(): Promise<void> {
  await initSchema();
  if (process.env.LATTICE_EVAL_WIPE === "1") {
    await wipeGraph();
    console.log("[eval] graph wiped for clean measurement");
  } else {
    console.log("[eval] WARNING: not wiping (set LATTICE_EVAL_WIPE=1). Results may be polluted by existing data.");
  }

  // ---- run the real pipeline ----
  const fragments: Record<string, GraphFragment> = {};
  for (const doc of data.documents) {
    const existing = await selectRelevantEntities(doc.text);
    process.stderr.write(`\n[eval] ingesting ${doc.id} (reference list: ${existing.length} entities)\n`);
    const frag = await streamAndExtractGraph(doc.text, existing);
    frag.document_date = doc.date;
    fragments[doc.id] = frag;
    await reconcileAndCommitGraph(frag, provenanceFor("doc", doc.id));
  }
  process.stderr.write("\n[eval] running healers...\n");
  const heal = await runAllHealers();

  // ---- EXTRACTION scoring (from per-doc fragments) ----
  let nExpNodes = 0, nNodeHit = 0, nExtNodes = 0, nNodeMatchedExt = 0, nTypeHit = 0;
  let nExpEdges = 0, nEdgeStrict = 0, nEdgeRelaxed = 0;
  // Graded edge fidelity: a binary pass/fail conflates "didn't understand" with "expressed it
  // differently". We instead classify each expected edge by HOW the model captured the connection and
  // award partial credit — because a backwards arrow or a path through an intermediate still means the
  // model understood the relationship, it just structured it differently than the strict answer key.
  const EDGE_WEIGHT = { exact: 1.0, wrong_type: 0.7, reversed: 0.5, via_middle: 0.5, absent: 0.0 };
  const edgeBuckets = { exact: 0, wrong_type: 0, reversed: 0, via_middle: 0, absent: 0 };
  let edgeFidelity = 0;
  const missesNodes: string[] = [];
  const missesEdges: string[] = [];

  for (const doc of data.documents) {
    const frag = fragments[doc.id];

    // node recall + type accuracy
    for (const key of doc.nodes) {
      nExpNodes++;
      const hit = frag.nodes.find((n) => labelMatchesEntity(n.label, data.entities[key]));
      if (hit) {
        nNodeHit++;
        if (data.entities[key].types.includes(hit.type)) nTypeHit++;
      } else {
        missesNodes.push(`${doc.id}: expected node '${key}' not extracted`);
      }
    }
    // node precision
    for (const n of frag.nodes) {
      nExtNodes++;
      if (doc.nodes.some((key) => labelMatchesEntity(n.label, data.entities[key]))) nNodeMatchedExt++;
    }
    // edge recall (strict = type acceptable; relaxed = right pair+direction, any type) + graded fidelity
    const keyOf = (id: string) => {
      const node = frag.nodes.find((n) => n.id === id);
      return node ? resolveKey(node.label) : null;
    };
    // Extracted edges projected into entity-key space (so direction/path checks are apples-to-apples).
    const keyEdges = frag.edges.map((e) => ({ s: keyOf(e.source), t: keyOf(e.target), type: e.type }));
    const pathLen2 = (a: string, b: string) => {
      const mids = keyEdges.filter((e) => e.s === a).map((e) => e.t);
      return keyEdges.some((e) => e.s !== null && mids.includes(e.s) && e.t === b);
    };
    for (const ee of doc.edges) {
      nExpEdges++;
      const direct = keyEdges.filter((e) => e.s === ee.source && e.t === ee.target);
      let bucket: keyof typeof EDGE_WEIGHT;
      if (direct.length && direct.some((e) => ee.types.includes(e.type))) bucket = "exact";
      else if (direct.length) bucket = "wrong_type";
      else if (keyEdges.some((e) => e.s === ee.target && e.t === ee.source)) bucket = "reversed";
      else if (pathLen2(ee.source, ee.target)) bucket = "via_middle";
      else bucket = "absent";

      edgeBuckets[bucket]++;
      edgeFidelity += EDGE_WEIGHT[bucket];
      if (bucket === "exact" || bucket === "wrong_type") nEdgeRelaxed++;
      if (bucket === "exact") nEdgeStrict++;
      if (bucket !== "exact") {
        const how =
          bucket === "wrong_type" ? `wrong type (${direct.map((c) => c.type).join("/")} vs ${ee.types.join("/")})`
          : bucket === "reversed" ? "REVERSED direction"
          : bucket === "via_middle" ? "captured via an intermediate (path, not direct)"
          : "ABSENT (no connection)";
        missesEdges.push(`${doc.id}: ${ee.source}->${ee.target} = ${how}`);
      }
    }
  }

  // ---- JOIN scoring (from final healed graph) ----
  const finalNodes = await withSession(async (s) => {
    const res = await s.run(`MATCH (n:LatticeNode) WHERE n.status = 'active' RETURN n.id AS id, n.label AS label`);
    return res.records.map((r) => ({ id: r.get("id") as string, label: r.get("label") as string }));
  });

  const joinRows: { key: string; nodeIds: string[] }[] = [];
  for (const key of data.joinCritical) {
    const matched = finalNodes.filter((n) => labelMatchesEntity(n.label, data.entities[key])).map((n) => n.id);
    joinRows.push({ key, nodeIds: matched });
  }
  const present = joinRows.filter((r) => r.nodeIds.length >= 1);
  const pure = present.filter((r) => r.nodeIds.length === 1);
  const split = present.filter((r) => r.nodeIds.length > 1);
  const missing = joinRows.filter((r) => r.nodeIds.length === 0);

  // ---- report ----
  console.log("\n==================== LATTICE EVAL SCORECARD ====================");
  console.log(`Documents: ${data.documents.length}   Heal cycle: ${JSON.stringify(heal)}\n`);

  console.log("FINDING (extraction quality):");
  console.log(`  Node recall:        ${pct(nNodeHit, nExpNodes)}`);
  console.log(`  Node precision:     ${pct(nNodeMatchedExt, nExtNodes)}   (labeled-only; unlabeled real nodes count against this)`);
  console.log(`  Relation-type acc:  ${pct(nTypeHit, nNodeHit)}   (of matched nodes, type within acceptable set)`);
  console.log(`  Edge recall STRICT: ${pct(nEdgeStrict, nExpEdges)}   (right pair, direction, acceptable type)`);
  console.log(`  Edge recall RELAXED:${pct(nEdgeRelaxed, nExpEdges)}   (right pair + direction, any type)`);
  console.log(`  Edge FIDELITY:      ${nExpEdges === 0 ? "n/a" : `${((100 * edgeFidelity) / nExpEdges).toFixed(1)}%`}   (graded: exact 1.0 / wrong-type 0.7 / reversed 0.5 / via-path 0.5 / absent 0)`);
  console.log(`    captured how:     exact=${edgeBuckets.exact} wrongType=${edgeBuckets.wrong_type} reversed=${edgeBuckets.reversed} viaPath=${edgeBuckets.via_middle} absent=${edgeBuckets.absent}  (only 'absent' is a true miss)`);

  console.log("\nCONNECTING (end-to-end join purity in the healed graph):");
  console.log(`  Entities present:   ${pct(present.length, joinRows.length)}`);
  console.log(`  Join purity:        ${pct(pure.length, present.length)}   (present entity resolved to exactly ONE node)`);
  for (const r of joinRows) {
    const status = r.nodeIds.length === 0 ? "MISSING" : r.nodeIds.length === 1 ? "OK (1 node)" : `SPLIT into ${r.nodeIds.length}: [${r.nodeIds.join(", ")}]`;
    console.log(`    - ${r.key.padEnd(28)} ${status}`);
  }

  if (missesNodes.length || missesEdges.length || split.length || missing.length) {
    console.log("\nMISSES (audit):");
    for (const m of missesNodes) console.log(`  - ${m}`);
    for (const m of missesEdges) console.log(`  - ${m}`);
    for (const r of split) console.log(`  - JOIN SPLIT: ${r.key} -> ${r.nodeIds.join(", ")} (dedup should have merged these)`);
    for (const r of missing) console.log(`  - JOIN MISSING: ${r.key} absent from final graph`);
  }
  console.log("================================================================\n");

  await closeDriver();
}

main().catch(async (err) => {
  console.error("EVAL FAILED:", err);
  await closeDriver();
  process.exit(1);
});
