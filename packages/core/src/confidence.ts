/**
 * Confidence scoring — how much to trust a single fact (node or edge).
 *
 * A fact's trust decomposes into independent components, surfaced separately so an answer can say WHY
 * it's (un)sure rather than just emitting one opaque number:
 *   - SOURCE confidence — how trustworthy is the asserting source class (an SOP vs a chat guess)?
 *   - AGREEMENT confidence — how many INDEPENDENT sources corroborate it?
 *   - RECENCY — how stale is it, decayed at a per-(type,source-class) half-life learned from how long
 *     that kind of fact actually lives here (temporal.ts decay stats), not one global guess.
 * The combined `raw` score is then mapped through the empirical CALIBRATION curve (calibration.ts) so
 * "0.8" actually means "right ~80% of the time". Pure + deterministic (cold caches => identity), so it's
 * unit-testable and computed at read time (no stored value to go stale).
 */

import { decayHalflifeFor } from "./temporal.js";
import { calibratedConfidence } from "./calibration.js";

/** Each extra independent source beyond the first adds this much, … */
const CORROBORATION_STEP = 0.1;
/** … up to this cap (so a flood of low-quality mentions can't fake certainty). */
const CORROBORATION_CAP = 0.3;
/** Authority assumed when a fact has no recorded source authority. */
const DEFAULT_AUTHORITY = 0.5;
/** Max downward pull from staleness (a very old fact is still worth something). */
const RECENCY_MAX_PENALTY = 0.2;

export interface ConfidenceInput {
  /** Peak source authority that asserted this fact (0..1). */
  sourceAuthority?: number | null;
  /** Number of distinct independent sources that asserted it (>=1). */
  corroboration?: number | null;
  /** Optional age of the fact in days (for recency decay). Omit to ignore recency. */
  ageDays?: number | null;
  /** Edge/node type — selects the learned recency half-life (with sourceClass). */
  type?: string | null;
  /** Source class — selects the learned recency half-life (with type). */
  sourceClass?: string | null;
}

/** The decomposed score: the three components, the combined raw value, and the calibrated value. */
export interface ConfidenceBreakdown {
  /** Source-class trust component (0..1). */
  source: number;
  /** Corroboration/agreement boost (0..CAP). */
  agreement: number;
  /** Recency penalty subtracted (>= 0). */
  recency: number;
  /** raw = clamp(source + agreement − recency). */
  raw: number;
  /** raw mapped through the empirical calibration curve (identity when the curve is sparse). */
  calibrated: number;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * Decompose a fact's trust into source / agreement / recency, the combined raw score, and the calibrated
 * score. Corroboration boost has diminishing returns and a hard cap; recency only applies when an age is
 * supplied, using a per-(type,source-class) half-life. Everything is clamped to [0,1].
 */
export function computeConfidenceBreakdown(input: ConfidenceInput): ConfidenceBreakdown {
  const source = clamp01(input.sourceAuthority ?? DEFAULT_AUTHORITY);
  const corroboration = Math.max(1, input.corroboration ?? 1);
  const agreement = Math.min(CORROBORATION_CAP, CORROBORATION_STEP * (corroboration - 1));

  let recency = 0;
  if (input.ageDays != null && input.ageDays > 0) {
    const halflife = decayHalflifeFor(input.type, input.sourceClass);
    const decayed = 1 - Math.pow(0.5, input.ageDays / halflife);
    recency = RECENCY_MAX_PENALTY * decayed;
  }

  const raw = clamp01(source + agreement - recency);
  return { source, agreement, recency, raw, calibrated: clamp01(calibratedConfidence(raw)) };
}

/**
 * Combine authority, corroboration, and (optional) recency into a single 0..1 confidence — the
 * calibrated value. Back-compatible with every existing call site; use computeConfidenceBreakdown when
 * you need the component breakdown (e.g. the /ask explain trace or the frontend).
 */
export function computeConfidence(input: ConfidenceInput): number {
  return computeConfidenceBreakdown(input).calibrated;
}

/** Coarse label for display ("high" / "medium" / "low"). */
export function confidenceLabel(score: number): "high" | "medium" | "low" {
  if (score >= 0.75) return "high";
  if (score >= 0.45) return "medium";
  return "low";
}
