import { describe, it, expect } from "vitest";
import {
  buildCandidates,
  isAcronymPair,
  isNearDuplicate,
  type NodeRow,
} from "../src/healers/dedup.js";
import { normalizeLabel, isNumeronymPair } from "../src/healers/normalize.js";
import { cosineSimilarity } from "../src/llm.js";
import { config } from "../src/config.js";

// The scale fix precomputes each node's normalized + structural forms ONCE instead of re-deriving them
// inside the O(n²) pair loop. It must produce the EXACT same candidate set (no recall change). This test
// reconstructs the OLD per-pair logic from the (still-exported) matchers and asserts the new output is a
// superset of (in fact equal to) it, on the curated heal-quality recall cases + random fillers. Free: no
// DB, no LLM. (It also guards against a future blocking change silently dropping pure-cosine pairs — if
// blocking is added behind an ANN/LSH index, this superset assertion is the recall tripwire.)

function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r = rng(42);
function vec(dim = 128): number[] {
  const v = Array.from({ length: dim }, () => r() - 0.5);
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

const pk = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** The pre-fix behaviour: compare EVERY pair, flag on cosine OR any structural matcher. */
function oldAllPairs(nodes: NodeRow[]): Set<string> {
  const emb = nodes.filter((n) => n.embedding !== null);
  const out = new Set<string>();
  for (let i = 0; i < emb.length; i++) {
    for (let j = i + 1; j < emb.length; j++) {
      const a = emb[i], b = emb[j];
      const sim = cosineSimilarity(a.embedding as number[], b.embedding as number[]);
      const thr = a.type === b.type ? config.simThreshold : config.crossTypeSimThreshold;
      const na = normalizeLabel(a.label), nb = normalizeLabel(b.label);
      const flagged = isAcronymPair(a.label, b.label) || isNearDuplicate(na, nb) || isNumeronymPair(a.label, b.label) || (na.length > 0 && na === nb);
      if (sim >= thr || flagged) out.add(pk(a.id, b.id));
    }
  }
  return out;
}

function newSet(nodes: NodeRow[]): Set<string> {
  return new Set(buildCandidates(nodes, null).map((c) => pk(c.a.id, c.b.id)));
}

// Curated recall cases lifted from the heal-quality eval (acronym, numeronym, camel/snake, plural,
// dictionary) + precision pairs that must stay distinct (still legal candidates — the judge decides).
const CURATED: Array<[string, string]> = [
  ["cis1", "Customer Identity Service"], ["cis2", "CIS"], ["cis3", "Customer Identity Svc"],
  ["k8s1", "Kubernetes Cluster"], ["k8s2", "K8s"], ["k8s3", "k8s cluster"],
  ["cdn1", "Content Delivery Network"], ["cdn2", "CDN"], ["cdn3", "CDN edge"],
  ["l10n1", "Localization"], ["l10n2", "l10n"], ["l10n3", "l10n service"],
  ["mq1", "MessageQueue"], ["mq2", "Message Queue"], ["mq3", "message_queue"],
  ["mongo1", "MongoDB"], ["mongo2", "Mongo"], ["mongo3", "Mongo cluster"],
  ["bill1", "Billing System"], ["bill2", "Billing Database"],
  ["pay1", "Payment Service"], ["pay2", "Payment Gateway"],
];

function buildNodes(): NodeRow[] {
  const nodes: NodeRow[] = CURATED.map(([id, label]) => ({ id, type: "System", label, embedding: vec(), createdAt: 0 }));
  // random fillers so blocking is exercised at a realistic spread
  for (let i = 0; i < 80; i++) nodes.push({ id: `f${i}`, type: "System", label: `Filler Service ${i}`, embedding: vec(), createdAt: i });
  return nodes;
}

describe("dedup precompute preserves the exact candidate set (new ⊇ old)", () => {
  it("the precomputed candidate set is a superset of the all-pairs set", () => {
    const nodes = buildNodes();
    const oldS = oldAllPairs(nodes);
    const newS = newSet(nodes);
    const missing = [...oldS].filter((p) => !newS.has(p));
    expect(missing).toEqual([]); // zero recall loss
    expect(oldS.size).toBeGreaterThan(0); // sanity: the fixtures actually produce candidates
  });

  it("each curated cross-form recall case is still surfaced as a candidate", () => {
    const nodes = buildNodes();
    const cands = newSet(nodes);
    expect(cands.has(pk("cis1", "cis2"))).toBe(true); // acronym: CIS ~ Customer Identity Service
    expect(cands.has(pk("k8s1", "k8s2"))).toBe(true); // numeronym: K8s ~ Kubernetes
    expect(cands.has(pk("cdn1", "cdn2"))).toBe(true); // acronym: CDN
    expect(cands.has(pk("l10n1", "l10n2"))).toBe(true); // numeronym: l10n ~ Localization
    expect(cands.has(pk("mq1", "mq2"))).toBe(true); // camel ~ spaced: MessageQueue ~ Message Queue
    expect(cands.has(pk("mongo1", "mongo2"))).toBe(true); // dictionary: MongoDB ~ Mongo
  });
});
