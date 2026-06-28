import { describe, it, expect } from "vitest";
import { buildCandidates, type NodeRow } from "../src/healers/dedup.js";

// Deterministic recall guardrail for the OPT-IN ANN dedup blocking. The hard case the approximate path
// must not regress is the pure-cosine pair: two nodes with near-identical embeddings but LEXICALLY
// DISTINCT single-word labels (no shared token / acronym / numeronym / norm) — exactly the synonym case
// that a naive structural-bucket attempt dropped. Such pairs can ONLY be recovered by the LSH side, so
// this is a pure test of LSH recall. Everything is seeded (RNG + hyperplanes), so the result is exact,
// not flaky.

function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function unit(r: () => number, dim: number): number[] {
  const v = new Array<number>(dim);
  let nrm = 0;
  for (let i = 0; i < dim; i++) { const x = r() - 0.5; v[i] = x; nrm += x * x; }
  nrm = Math.sqrt(nrm) || 1;
  return v.map((x) => x / nrm);
}
function perturb(r: () => number, base: number[], noise: number): number[] {
  let nrm = 0;
  const v = base.map((x) => { const y = x + (r() - 0.5) * noise; nrm += y * y; return y; });
  nrm = Math.sqrt(nrm) || 1;
  return v.map((x) => x / nrm);
}
function alpha(k: number): string {
  let s = "";
  do { s = String.fromCharCode(97 + (k % 26)) + s; k = Math.floor(k / 26) - 1; } while (k >= 0);
  return s;
}
const pkey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

describe("ANN dedup blocking (opt-in) — LSH recall on pure-cosine pairs", () => {
  it("recovers high-cosine, lexically-distinct pairs that no lexical bucket could catch", () => {
    const dim = 64;
    const r = rng(0xa11);
    const nodes: NodeRow[] = [];
    // Noise: distinct single-word labels (no shared tokens) + orthogonal-ish embeddings.
    for (let i = 0; i < 300; i++) nodes.push({ id: `nz_${i}`, type: "System", label: `nz${alpha(i)}`, embedding: unit(r, dim), createdAt: i });
    // Planted pure-cosine pairs: lexically distinct, near-identical embeddings (cosine ≈ 0.999).
    const PAIRS = 30;
    const planted: Array<[string, string]> = [];
    for (let k = 0; k < PAIRS; k++) {
      const base = unit(r, dim);
      nodes.push({ id: `pa_${k}`, type: "System", label: `lq${alpha(k)}`, embedding: base, createdAt: 1000 + k });
      nodes.push({ id: `pb_${k}`, type: "System", label: `rz${alpha(k)}`, embedding: perturb(r, base, 0.03), createdAt: 2000 + k });
      planted.push([`pa_${k}`, `pb_${k}`]);
    }

    const exact = buildCandidates(nodes, null, { ann: false });
    const ann = buildCandidates(nodes, null, { ann: true });
    const exactSet = new Set(exact.map((c) => pkey(c.a.id, c.b.id)));
    const annSet = new Set(ann.map((c) => pkey(c.a.id, c.b.id)));

    // Sanity: the exact path catches every planted pair (they are genuinely high-cosine).
    expect(planted.every(([a, b]) => exactSet.has(pkey(a, b)))).toBe(true);

    // The ANN path must recover (almost) all of them via LSH alone.
    const annFound = planted.filter(([a, b]) => annSet.has(pkey(a, b))).length;
    expect(annFound / PAIRS).toBeGreaterThanOrEqual(0.9);

    // And overall recall vs the exact candidate set stays high.
    const recall = exact.length ? exact.filter((c) => annSet.has(pkey(c.a.id, c.b.id))).length / exact.length : 1;
    expect(recall).toBeGreaterThanOrEqual(0.9);
  });
});
