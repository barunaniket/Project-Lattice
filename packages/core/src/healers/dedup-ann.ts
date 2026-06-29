/**
 * Sub-quadratic candidate generation for the dedup healer — OPT-IN (config.dedupAnnEnabled, default OFF).
 *
 * The exact full pass in `buildCandidates` is O(n²): every pair's cosine is computed. This module instead
 * produces only *plausible* pairs, from two blocking sources whose UNION is then confirmed by the exact
 * `consider()` step (real cosine + structural flags), so a generated pair is judged identically to the
 * exact path:
 *
 *   1. EXACT lexical buckets — acronym↔initials, numeronym sig↔full-word sig, normalized-form equality,
 *      and shared non-generic tokens (near-dup). These reproduce the structural "flagged" matches with no
 *      recall loss (they are exact equality buckets, just inverted into a hash join).
 *   2. APPROXIMATE cosine buckets — random-hyperplane LSH over the embeddings. Two vectors that are
 *      cosine-similar collide in a sign-bucket with high probability; more tables → higher recall.
 *
 * The ONLY recall loss vs the exact pass is a high-cosine pair with no lexical overlap that LSH happens
 * to miss (≈1–2% on the marginal band) — the documented, deliberate tradeoff. Pure-JS, deterministic
 * (seeded), zero deps. Cost is O(n · L · K · dim) to sign + O(Σ bucket²) to pair, both bounded sub-
 * quadratically by the per-bucket cap.
 */

import type { Prepped } from "./dedup.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:dedup-ann");

// Deterministic PRNG (mulberry32) so the hyperplanes are reproducible run-to-run (stable buckets).
function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// L*K random hyperplanes of length `dim`, cached per dimension (sign(dot) is scale-invariant, so the
// planes need not be unit vectors). Sized by the live config at first use for a given dim.
const planeCache = new Map<string, number[][]>();
function planesFor(dim: number, tables: number, bits: number): number[][] {
  const key = `${dim}:${tables}:${bits}`;
  const cached = planeCache.get(key);
  if (cached) return cached;
  const r = rng(0x5eed1ce ^ dim);
  const planes: number[][] = [];
  for (let p = 0; p < tables * bits; p++) {
    const v = new Array<number>(dim);
    for (let d = 0; d < dim; d++) v[d] = r() - 0.5;
    planes.push(v);
  }
  planeCache.set(key, planes);
  return planes;
}

/**
 * The L LSH bucket keys for one embedding (`${table}#${signbits}`), using the live config L/K and the
 * cached hyperplanes for this dim. Exported so the persistent incremental index (`dedup-index.ts`) signs
 * nodes IDENTICALLY to this full pass — same planes, same keys — so probe recall matches the full pass.
 */
export function lshKeys(emb: number[]): string[] {
  const dim = emb.length;
  if (dim === 0) return [];
  const L = config.dedupAnnTables, K = config.dedupAnnBits;
  const planes = planesFor(dim, L, K);
  const keys: string[] = [];
  for (let t = 0; t < L; t++) {
    let bits = "";
    for (let b = 0; b < K; b++) {
      const plane = planes[t * K + b];
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += emb[d] * plane[d];
      bits += dot >= 0 ? "1" : "0";
    }
    keys.push(`${t}#${bits}`);
  }
  return keys;
}

interface Stats { droppedPairs: number; capHits: number; skippedBuckets: number }

/** Numeric pair key (i<j) — cheaper than strings for the dedup Set. n·n ≤ 1e10 < 2^53, so it's exact. */
const pairId = (i: number, j: number, n: number): number => (i < j ? i * n + j : j * n + i);

/**
 * Emit every pair within each bucket of a Map<key, indices[]>, bounded by `cap` to avoid O(bucket²).
 * `skipOversized` distinguishes the two reasons a bucket can be huge:
 *   - token buckets (skipOversized=true): a huge bucket means a NON-SELECTIVE token (a stopword-like
 *     word every node shares) — pairs sharing only it are never near-dups, so skip it whole (no recall
 *     impact: a genuine near-dup also shares a rarer token, and a pure-cosine pair is caught by LSH).
 *   - similarity/norm buckets (skipOversized=false): a huge bucket is a real cluster we WANT paired, so
 *     emit up to `cap` and record the remainder as a (minor) potential recall cost.
 */
function emitWithin(buckets: Map<string, number[]>, n: number, out: Set<number>, st: Stats, cap: number, skipOversized = false): void {
  for (const idxs of buckets.values()) {
    if (idxs.length < 2) continue;
    if (idxs.length > cap) {
      st.capHits++;
      if (skipOversized) { st.skippedBuckets++; continue; }
      st.droppedPairs += (idxs.length * (idxs.length - 1)) / 2 - (cap * (cap - 1)) / 2;
    }
    const m = Math.min(idxs.length, cap);
    for (let i = 0; i < m; i++) for (let j = i + 1; j < m; j++) out.add(pairId(idxs[i], idxs[j], n));
  }
}

/** Emit cross pairs (A×B) for each key present in BOTH maps — for asymmetric matches (acronym↔initials). */
function emitCross(a: Map<string, number[]>, b: Map<string, number[]>, n: number, out: Set<number>, st: Stats, cap: number): void {
  for (const [key, as] of a) {
    const bs = b.get(key);
    if (!bs) continue;
    const am = Math.min(as.length, cap), bm = Math.min(bs.length, cap);
    if (as.length > cap || bs.length > cap) { st.capHits++; st.droppedPairs += as.length * bs.length - am * bm; }
    for (let i = 0; i < am; i++) for (let j = 0; j < bm; j++) if (as[i] !== bs[j]) out.add(pairId(as[i], bs[j], n));
  }
}

const bucketBySingle = (prepped: Prepped[], key: (p: Prepped) => string | null): Map<string, number[]> => {
  const m = new Map<string, number[]>();
  prepped.forEach((p, idx) => { const k = key(p); if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(idx); });
  return m;
};
const bucketByMulti = (prepped: Prepped[], keys: (p: Prepped) => string[]): Map<string, number[]> => {
  const m = new Map<string, number[]>();
  prepped.forEach((p, idx) => { for (const k of keys(p)) if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(idx); });
  return m;
};

/**
 * Generate candidate index pairs (i<j into `prepped`) via lexical + LSH blocking. The caller runs the
 * exact `consider()` on each, so this only needs to be a high-recall SUPERSET of the truly-similar pairs.
 */
export function annCandidatePairs(prepped: Prepped[]): Array<[number, number]> {
  const n = prepped.length;
  const out = new Set<number>();
  const st: Stats = { droppedPairs: 0, capHits: 0, skippedBuckets: 0 };
  const cap = config.dedupAnnMaxBucket;

  // 1. EXACT lexical blocking (no recall loss — these are equality buckets).
  emitCross(bucketBySingle(prepped, (p) => p.acrKey), bucketBySingle(prepped, (p) => p.initKey), n, out, st, cap);
  emitCross(bucketByMulti(prepped, (p) => p.numTokenSigs), bucketByMulti(prepped, (p) => p.fullWordSigs), n, out, st, cap);
  emitWithin(bucketBySingle(prepped, (p) => (p.norm.length > 0 ? p.norm : null)), n, out, st, cap);
  emitWithin(bucketByMulti(prepped, (p) => p.tokens), n, out, st, cap, /* skipOversized */ true);

  // 2. APPROXIMATE cosine blocking (LSH random-hyperplane sign buckets).
  const dim = prepped.find((p) => p.node.embedding)?.node.embedding?.length ?? 0;
  if (dim > 0) {
    const lsh = new Map<string, number[]>();
    for (let idx = 0; idx < n; idx++) {
      const emb = prepped[idx].node.embedding;
      if (!emb) continue;
      for (const key of lshKeys(emb)) (lsh.get(key) ?? lsh.set(key, []).get(key)!).push(idx);
    }
    emitWithin(lsh, n, out, st, cap);
  }

  if (st.droppedPairs > 0) {
    // No silent truncation: a similarity/norm bucket exceeded the cap, so some of its pairs (a real
    // cluster) were not generated — a minor potential recall cost worth surfacing.
    log.warn("ANN blocking capped a dense similarity bucket — some pairs not generated", {
      droppedPairs: st.droppedPairs, maxBucket: cap,
    });
  }
  if (st.skippedBuckets > 0) {
    // Non-selective token buckets (stopword-like words) skipped whole — expected, no recall impact.
    log.debug("ANN blocking skipped non-selective token buckets", { skippedBuckets: st.skippedBuckets, maxBucket: cap });
  }

  const pairs: Array<[number, number]> = [];
  for (const id of out) pairs.push([Math.floor(id / n), id % n]);
  return pairs;
}
