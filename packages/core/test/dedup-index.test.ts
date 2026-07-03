import { describe, it, expect, beforeEach } from "vitest";
import { buildCandidates, type NodeRow } from "../src/healers/dedup.js";
import { prep } from "../src/healers/dedup-prep.js";
import { upsertIndex, clearIndex, reconcileIndex, indexSize, probeIncrementalCandidates } from "../src/healers/dedup-index.js";

// Recall guardrail for the OPT-IN incremental blocking index (Fix 1b). The index must propose the SAME
// high-cosine + structural pairs the exact/full path does, but by PROBING a changed node's buckets
// instead of scanning all n. Deterministic (seeded RNG + shared hyperplanes), so not flaky.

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

function buildIndex(nodes: NodeRow[]): void {
  clearIndex();
  for (const n of nodes) if (n.embedding) upsertIndex(prep(n));
}

describe("dedup incremental blocking index (Fix 1b, opt-in)", () => {
  beforeEach(() => clearIndex());

  it("probing all dirty nodes recovers high-cosine pairs at ≥90% recall (matches the full ANN pass)", () => {
    const dim = 64;
    const r = rng(0xa11);
    const nodes: NodeRow[] = [];
    for (let i = 0; i < 300; i++) nodes.push({ id: `nz_${i}`, type: "System", label: `nz${alpha(i)}`, embedding: unit(r, dim), createdAt: i });
    const PAIRS = 30;
    const planted: Array<[string, string]> = [];
    for (let k = 0; k < PAIRS; k++) {
      const base = unit(r, dim);
      nodes.push({ id: `pa_${k}`, type: "System", label: `lq${alpha(k)}`, embedding: base, createdAt: 1000 + k });
      nodes.push({ id: `pb_${k}`, type: "System", label: `rz${alpha(k)}`, embedding: perturb(r, base, 0.03), createdAt: 2000 + k });
      planted.push([`pa_${k}`, `pb_${k}`]);
    }

    const exact = buildCandidates(nodes, null, { ann: false });
    const exactSet = new Set(exact.map((c) => pkey(c.a.id, c.b.id)));
    expect(planted.every(([a, b]) => exactSet.has(pkey(a, b)))).toBe(true); // sanity: genuinely high-cosine

    // Build the index and probe with EVERY node dirty — the incremental analogue of the full pass.
    buildIndex(nodes);
    const probed = probeIncrementalCandidates(new Set(nodes.map((n) => n.id)));
    const probedSet = new Set(probed.map((c) => pkey(c.a.id, c.b.id)));

    const found = planted.filter(([a, b]) => probedSet.has(pkey(a, b))).length;
    expect(found / PAIRS).toBeGreaterThanOrEqual(0.9);
    const recall = exact.length ? exact.filter((c) => probedSet.has(pkey(c.a.id, c.b.id))).length / exact.length : 1;
    expect(recall).toBeGreaterThanOrEqual(0.9);
  });

  it("probing a SINGLE dirty node finds its mate (the incremental, sub-linear path)", () => {
    const dim = 64;
    const r = rng(0xbeef);
    const nodes: NodeRow[] = [];
    for (let i = 0; i < 200; i++) nodes.push({ id: `n_${i}`, type: "System", label: `n${alpha(i)}`, embedding: unit(r, dim), createdAt: i });
    const base = unit(r, dim);
    nodes.push({ id: "dirty", type: "System", label: "alphaone", embedding: base, createdAt: 9001 });
    nodes.push({ id: "mate", type: "System", label: "betatwo", embedding: perturb(r, base, 0.02), createdAt: 9002 });
    buildIndex(nodes);

    // Only "dirty" changed this cycle → only it is probed, yet its near-twin is recovered.
    const probed = probeIncrementalCandidates(new Set(["dirty"]));
    expect(probed.some((c) => pkey(c.a.id, c.b.id) === pkey("dirty", "mate"))).toBe(true);
  });

  it("probe recovers an ACRONYM pair via the lexical buckets (not just LSH)", () => {
    const dim = 32;
    const r = rng(0xcafe);
    // Low-cosine but structurally matched: "CIS" ↔ "Customer Identity Service".
    const nodes: NodeRow[] = [
      { id: "acr", type: "System", label: "CIS", embedding: unit(r, dim), createdAt: 1 },
      { id: "full", type: "System", label: "Customer Identity Service", embedding: unit(r, dim), createdAt: 2 },
    ];
    for (let i = 0; i < 50; i++) nodes.push({ id: `x_${i}`, type: "System", label: `x${alpha(i)}`, embedding: unit(r, dim), createdAt: 10 + i });
    buildIndex(nodes);

    const probed = probeIncrementalCandidates(new Set(["acr"]));
    expect(probed.some((c) => pkey(c.a.id, c.b.id) === pkey("acr", "full"))).toBe(true);
  });

  it("reconcileIndex (re-warm) adds new nodes and drops vanished ones — no full rebuild", () => {
    const dim = 32;
    const r = rng(0xd1ff);
    const base = unit(r, dim);
    const a: NodeRow = { id: "a", type: "System", label: "aaa", embedding: base, createdAt: 1 };
    const b: NodeRow = { id: "b", type: "System", label: "bbb", embedding: perturb(r, base, 0.02), createdAt: 2 };
    const gone: NodeRow = { id: "gone", type: "System", label: "ggg", embedding: unit(r, dim), createdAt: 3 };
    clearIndex();
    for (const n of [a, b, gone]) upsertIndex(prep(n));
    expect(indexSize()).toBe(3);

    // Re-warm sees: a/b unchanged, `gone` removed, a new near-twin pair c/ctwin added.
    const cbase = unit(r, dim);
    const c: NodeRow = { id: "c", type: "System", label: "ccc", embedding: cbase, createdAt: 4 };
    const ctwin: NodeRow = { id: "ctwin", type: "System", label: "ddd", embedding: perturb(r, cbase, 0.02), createdAt: 5 };
    reconcileIndex([a, b, c, ctwin]);

    expect(indexSize()).toBe(4); // gone dropped, c + ctwin added
    expect(probeIncrementalCandidates(new Set(["a"])).some((x) => pkey(x.a.id, x.b.id) === pkey("a", "b"))).toBe(true);
    expect(probeIncrementalCandidates(new Set(["c"])).some((x) => pkey(x.a.id, x.b.id) === pkey("c", "ctwin"))).toBe(true);
    expect(probeIncrementalCandidates(new Set(["gone"]))).toHaveLength(0); // dropped from the index
  });

  it("reconcileIndex re-signs a node whose label changed (lexical buckets update)", () => {
    const dim = 16;
    const r = rng(0xab1e);
    // Distinct embeddings (won't link by cosine). z is a multi-word name.
    const a: NodeRow = { id: "a", type: "System", label: "Plain Name", embedding: unit(r, dim), createdAt: 1 };
    const z: NodeRow = { id: "z", type: "System", label: "Customer Identity Service", embedding: unit(r, dim), createdAt: 2 };
    clearIndex();
    upsertIndex(prep(a));
    upsertIndex(prep(z));
    expect(probeIncrementalCandidates(new Set(["a"])).some((x) => pkey(x.a.id, x.b.id) === pkey("a", "z"))).toBe(false);

    // a's label changes to "CIS" — the acronym of z. The re-warm reconcile must re-sign a so the
    // acronym lexical bucket now links them.
    reconcileIndex([{ ...a, label: "CIS" }, z]);
    expect(probeIncrementalCandidates(new Set(["a"])).some((x) => pkey(x.a.id, x.b.id) === pkey("a", "z"))).toBe(true);
  });
});
