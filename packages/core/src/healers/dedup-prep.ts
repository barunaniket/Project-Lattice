/**
 * Precomputed per-node forms for dedup candidate generation, extracted so both the candidate loop
 * (`dedup.ts`) and the persistent blocking index (`dedup-index.ts`, used by the cache) compute them the
 * SAME way and only ONCE per node. The original code re-derived these inside the O(n²) pair loop, so a
 * single label was normalized thousands of times (the scale-harness finding).
 *
 * Pure (label → forms); no DB, no state. `NodeRow` is imported type-only, so there is no runtime cycle
 * with `dedup.ts`.
 */

import { normalizeLabel } from "./normalize.js";
import type { NodeRow } from "./dedup.js";

export interface Prepped {
  node: NodeRow;
  norm: string; // normalizeLabel(label) — for normEqual + near-dup tokens
  tokens: string[]; // non-generic tokens of `norm` — for near-dup containment + token blocking
  acrKey: string | null; // single-word letters (2–6) — the acronym side of an acronym match
  initKey: string | null; // multi-word initials — the full-name side
  numTokenSigs: string[]; // signatures of numeronym-shaped tokens (k8s -> "k:8:s")
  fullWordSigs: string[]; // signatures a numeronym could match (kubernetes -> "k:8:s")
}

// Generic words stripped before the containment check so "Billing System" ~ "Acme Billing System".
export const GENERIC_LABEL_WORDS = new Set([
  "the", "a", "an", "of", "and", "service", "services", "system", "systems", "platform",
  "module", "tool", "engine", "app", "application", "api", "pipeline", "team", "stack",
]);

export const acrInitials = (s: string) => s.trim().split(/\s+/).filter(Boolean).map((w) => w[0]).join("").toUpperCase();
export const acrLetters = (s: string) => s.replace(/[^a-z0-9]/gi, "").toUpperCase();

export function prep(node: NodeRow): Prepped {
  const norm = normalizeLabel(node.label);
  const tokens = norm.split(/\s+/).filter((t) => t && !GENERIC_LABEL_WORDS.has(t));
  const words = node.label.trim().split(/\s+/).filter(Boolean);
  let acrKey: string | null = null;
  let initKey: string | null = null;
  if (words.length === 1) {
    const a = acrLetters(node.label);
    if (a.length >= 2 && a.length <= 6) acrKey = a;
  } else if (words.length >= 2) {
    initKey = acrInitials(node.label);
  }
  const numTokenSigs: string[] = [];
  const fullWordSigs: string[] = [];
  for (const t of node.label.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (t.length >= 2) fullWordSigs.push(`${t[0]}:${t.length - 2}:${t[t.length - 1]}`);
    const m = t.match(/^([a-z])(\d+)([a-z])$/i);
    if (m) numTokenSigs.push(`${m[1].toLowerCase()}:${Number(m[2])}:${m[3].toLowerCase()}`);
  }
  return { node, norm, tokens, acrKey, initKey, numTokenSigs, fullWordSigs };
}

/** Near-dup containment on precomputed tokens (mirrors isNearDuplicate on the normalized forms). */
export function nearDupTokens(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const A = new Set(a);
  const B = new Set(b);
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  for (const t of small) if (!big.has(t)) return false;
  return true;
}

/** Numeronym match on precomputed sigs (mirrors isNumeronymPair: a numeronym token vs a full word). */
export function numeronymMatch(a: Prepped, b: Prepped): boolean {
  const hit = (xs: string[], ys: string[]) => {
    const s = new Set(ys);
    return xs.some((x) => s.has(x));
  };
  return hit(a.numTokenSigs, b.fullWordSigs) || hit(b.numTokenSigs, a.fullWordSigs);
}
