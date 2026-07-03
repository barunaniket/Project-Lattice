/**
 * Persistent, incrementally-maintained blocking index for the dedup healer's STEADY-STATE path —
 * OPT-IN (config.dedupAnnEnabled, same flag/discipline as the full-pass ANN).
 *
 * The problem (2026-06-29 dim=1024 soak): with the I/O cache in place, the dominant steady-state cost
 * is dedup's candidate generation — `O(|scope|·n)` cosines (every dirty node vs EVERY node) plus a
 * `prep()` over ALL n nodes each cycle. Both scale with graph size, not churn.
 *
 * The fix: keep a blocking index in memory, fed by the dedup cache (which already refreshes by scope),
 * so each node is `prep()`-ed and LSH-signed ONCE when it enters/changes — not every cycle. The index
 * is the SAME blocking the opt-in full pass uses (`dedup-ann.ts`): EXACT lexical buckets (acronym↔
 * initials, numeronym↔full-word, normalized-form equality, shared non-generic tokens) ∪ APPROXIMATE
 * random-hyperplane LSH over embeddings, signed via the shared `lshKeys()` so recall matches the full
 * pass. To find candidates for a changed node we PROBE its buckets (sub-linear) instead of scanning all
 * n. Each probed pair is still confirmed by the exact cosine + structural check, and the LLM judge still
 * decides every merge — so this only changes which pairs are *proposed*, never which are merged.
 *
 * Recall tradeoff: identical to the full-pass ANN — a high-cosine pair with no lexical overlap that LSH
 * misses (≈1–2% on the marginal band). That is why it is opt-in, never the silent default.
 *
 * Pure (no DB): the dedup cache drives upsert/remove/clear; this module just holds maps + probes them,
 * so the recall behaviour is unit-testable without a database.
 */

import { cosineSimilarity } from "../llm.js";
import { config } from "../config.js";
import { lshKeys } from "./dedup-ann.js";
import { prep, nearDupTokens, numeronymMatch, type Prepped } from "./dedup-prep.js";
import type { Candidate, NodeRow } from "./dedup.js";

interface Entry {
  p: Prepped;
  lsh: string[]; // the node's L LSH bucket keys (empty if it has no embedding)
}

// id -> entry. Inverted maps: bucket key -> set of ids that fall in it.
let byId = new Map<string, Entry>();
let acrMap = new Map<string, Set<string>>(); // acrKey  -> ids (acronym side)
let initMap = new Map<string, Set<string>>(); // initKey -> ids (full-name side)
let normMap = new Map<string, Set<string>>(); // normalized form -> ids
let tokenMap = new Map<string, Set<string>>(); // non-generic token -> ids
let numTokenMap = new Map<string, Set<string>>(); // numeronym sig -> ids
let fullWordMap = new Map<string, Set<string>>(); // full-word sig -> ids
let lshMap = new Map<string, Set<string>>(); // `${table}#${bits}` -> ids

function addTo(map: Map<string, Set<string>>, key: string | null, id: string): void {
  if (!key) return;
  let s = map.get(key);
  if (!s) map.set(key, (s = new Set<string>()));
  s.add(id);
}
function delFrom(map: Map<string, Set<string>>, key: string | null, id: string): void {
  if (!key) return;
  const s = map.get(key);
  if (!s) return;
  s.delete(id);
  if (s.size === 0) map.delete(key);
}

/** Insert/replace a node's blocking entry. No-op for a node with no embedding (can't be LSH-signed). */
export function upsertIndex(p: Prepped): void {
  const id = p.node.id;
  if (byId.has(id)) removeIndex(id);
  if (!p.node.embedding) return;
  const lsh = lshKeys(p.node.embedding);
  byId.set(id, { p, lsh });
  addTo(acrMap, p.acrKey, id);
  addTo(initMap, p.initKey, id);
  addTo(normMap, p.norm.length > 0 ? p.norm : null, id);
  for (const t of p.tokens) addTo(tokenMap, t, id);
  for (const s of p.numTokenSigs) addTo(numTokenMap, s, id);
  for (const s of p.fullWordSigs) addTo(fullWordMap, s, id);
  for (const k of lsh) addTo(lshMap, k, id);
}

/** Remove a node from every bucket it was in. */
export function removeIndex(id: string): void {
  const e = byId.get(id);
  if (!e) return;
  const { p, lsh } = e;
  delFrom(acrMap, p.acrKey, id);
  delFrom(initMap, p.initKey, id);
  delFrom(normMap, p.norm.length > 0 ? p.norm : null, id);
  for (const t of p.tokens) delFrom(tokenMap, t, id);
  for (const s of p.numTokenSigs) delFrom(numTokenMap, s, id);
  for (const s of p.fullWordSigs) delFrom(fullWordMap, s, id);
  for (const k of lsh) delFrom(lshMap, k, id);
  byId.delete(id);
}

/** Reset the whole index (used on a hard cache reset, e.g. graph wipe). */
export function clearIndex(): void {
  byId = new Map();
  acrMap = new Map();
  initMap = new Map();
  normMap = new Map();
  tokenMap = new Map();
  numTokenMap = new Map();
  fullWordMap = new Map();
  lshMap = new Map();
}

/** Config-gated re-index of a single node (used after a lazy embedding backfill). */
export function reindexNode(p: Prepped): void {
  if (!config.dedupAnnEnabled) return;
  upsertIndex(p);
}

/**
 * Diff-based reconcile against the full active set — called on the cache's periodic re-warm. Only
 * (re)signs nodes that are NEW or whose label changed, and drops nodes no longer present. This replaces
 * a clear + re-sign-ALL, which at 100k is a ~50s / +2.5GB spike on EVERY re-warm (measured). For a
 * settled graph this is nearly free, so the recurring re-warm stops scaling with N — only the one-time
 * cold bootstrap (empty index) pays the full sign. Labels match ⇒ deterministic forms + LSH signature
 * match ⇒ safe to skip (embeddings are derived from labels, so an unchanged label means an unchanged
 * vector). The index stays a self-correcting mirror of the active set without the rebuild cost.
 */
export function reconcileIndex(rows: NodeRow[]): void {
  const fresh = new Set<string>();
  for (const n of rows) {
    fresh.add(n.id);
    if (!n.embedding) {
      removeIndex(n.id); // active but unembeddable — can't be a cosine candidate
      continue;
    }
    const e = byId.get(n.id);
    if (!e || e.p.node.label !== n.label) upsertIndex(prep(n)); // new or label-changed → (re)sign
  }
  for (const id of [...byId.keys()]) if (!fresh.has(id)) removeIndex(id); // vanished → drop
}

export function indexSize(): number {
  return byId.size;
}

/** The exact confirm — mirrors `evaluate()` in dedup.ts. A probed pair is judged identically. */
function evaluatePair(a: Prepped, b: Prepped): Candidate | null {
  const sim = cosineSimilarity(a.node.embedding as number[], b.node.embedding as number[]);
  const threshold = a.node.type === b.node.type ? config.simThreshold : config.crossTypeSimThreshold;
  const acronym = (a.acrKey !== null && a.acrKey === b.initKey) || (b.acrKey !== null && b.acrKey === a.initKey);
  const near = nearDupTokens(a.tokens, b.tokens);
  const numeronym = numeronymMatch(a, b);
  const normEqual = a.norm.length > 0 && a.norm === b.norm;
  const flagged = acronym || near || numeronym || normEqual;
  if (sim >= threshold || flagged) return { a: a.node, b: b.node, sim: flagged ? Math.max(sim, 0.98) : sim };
  return null;
}

/** Gather the candidate mate ids for one indexed node from every bucket it falls into. */
function probe(e: Entry, out: Set<string>): void {
  const { p, lsh } = e;
  const cap = config.dedupAnnMaxBucket;
  const gather = (s: Set<string> | undefined) => {
    if (!s) return;
    if (s.size > cap) return; // non-selective bucket (stopword-like) — skip whole, as the full pass does
    for (const id of s) out.add(id);
  };
  // acronym ↔ initials (asymmetric): a's acronym matches full-names' initials, and vice-versa.
  if (p.acrKey) gather(initMap.get(p.acrKey));
  if (p.initKey) gather(acrMap.get(p.initKey));
  // numeronym ↔ full word (asymmetric).
  for (const s of p.numTokenSigs) gather(fullWordMap.get(s));
  for (const s of p.fullWordSigs) gather(numTokenMap.get(s));
  // normalized-form equality + shared non-generic tokens (near-dup) + LSH cosine buckets.
  if (p.norm.length > 0) gather(normMap.get(p.norm));
  for (const t of p.tokens) gather(tokenMap.get(t));
  for (const k of lsh) gather(lshMap.get(k));
}

/**
 * Incremental candidate generation: for each dirty node, probe its buckets and confirm each proposed
 * pair with the exact check. Returns the same shape as `buildCandidates`, highest similarity first.
 * Sub-linear per dirty node — no O(|scope|·n) scan and no per-cycle re-`prep()` of the whole graph.
 */
export function probeIncrementalCandidates(scope: Set<string>): Candidate[] {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const dirtyId of scope) {
    const e = byId.get(dirtyId);
    if (!e || !e.p.node.embedding) continue;
    const mates = new Set<string>();
    probe(e, mates);
    for (const mateId of mates) {
      if (mateId === dirtyId) continue;
      const key = dirtyId < mateId ? `${dirtyId}|${mateId}` : `${mateId}|${dirtyId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const m = byId.get(mateId);
      if (!m || !m.p.node.embedding) continue;
      const c = evaluatePair(e.p, m.p);
      if (c) candidates.push(c);
    }
  }
  candidates.sort((x, y) => y.sim - x.sim);
  return candidates;
}
