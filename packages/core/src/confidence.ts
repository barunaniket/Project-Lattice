/**
 * Confidence scoring — how much to trust a single fact (node or edge).
 *
 * A fact's trust is NOT just its source's authority; it's also how many INDEPENDENT sources corroborate
 * it, and (optionally) how stale it is. This turns the graph from "facts" into "facts with a degree of
 * belief" so retrieval can rank by trust and answers can say "high confidence (3 sources)" vs "single
 * unverified mention". Pure + deterministic so it's unit-testable and computed at read time (no stored
 * value to go stale).
 */

/** Each extra independent source beyond the first adds this much, … */
const CORROBORATION_STEP = 0.1;
/** … up to this cap (so a flood of low-quality mentions can't fake certainty). */
const CORROBORATION_CAP = 0.3;
/** Authority assumed when a fact has no recorded source authority. */
const DEFAULT_AUTHORITY = 0.5;
/** Recency half-life: a fact loses ~half its recency bonus every this-many days (when ageDays given). */
const RECENCY_HALFLIFE_DAYS = 180;
/** Max downward pull from staleness (a very old fact is still worth something). */
const RECENCY_MAX_PENALTY = 0.2;

export interface ConfidenceInput {
  /** Peak source authority that asserted this fact (0..1). */
  sourceAuthority?: number | null;
  /** Number of distinct independent sources that asserted it (>=1). */
  corroboration?: number | null;
  /** Optional age of the fact in days (for recency decay). Omit to ignore recency. */
  ageDays?: number | null;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * Combine authority, corroboration, and (optional) recency into a 0..1 confidence.
 *   confidence = authority + corroborationBoost − recencyPenalty
 * Corroboration boost has diminishing returns and a hard cap; recency penalty only applies when an age
 * is supplied. Everything is clamped to [0,1].
 */
export function computeConfidence(input: ConfidenceInput): number {
  const authority = input.sourceAuthority ?? DEFAULT_AUTHORITY;
  const corroboration = Math.max(1, input.corroboration ?? 1);

  const corroborationBoost = Math.min(CORROBORATION_CAP, CORROBORATION_STEP * (corroboration - 1));

  let recencyPenalty = 0;
  if (input.ageDays != null && input.ageDays > 0) {
    // Exponential decay toward RECENCY_MAX_PENALTY as the fact ages.
    const decayed = 1 - Math.pow(0.5, input.ageDays / RECENCY_HALFLIFE_DAYS);
    recencyPenalty = RECENCY_MAX_PENALTY * decayed;
  }

  return clamp01(authority + corroborationBoost - recencyPenalty);
}

/** Coarse label for display ("high" / "medium" / "low"). */
export function confidenceLabel(score: number): "high" | "medium" | "low" {
  if (score >= 0.75) return "high";
  if (score >= 0.45) return "medium";
  return "low";
}
