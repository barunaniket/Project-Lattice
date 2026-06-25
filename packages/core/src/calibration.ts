/**
 * Calibrated uncertainty — turning a heuristic confidence score into one that MEANS something.
 *
 * The raw confidence model (confidence.ts) is a reasonable heuristic, but a "0.8" doesn't by itself mean
 * "right 80% of the time". This module closes that gap with an empirical CALIBRATION CURVE: we record
 * ground-truth outcomes (a reverted heal = the prediction was WRONG; a heal that survives a settling
 * window, and eval matches = RIGHT), bucket them by predicted confidence, and learn the observed
 * correctness rate per bucket. `calibratedConfidence(raw)` then maps a raw score onto that observed rate.
 *
 * CLOSED LOOP — with guard rails (the project's "propose → human approves" rule means auto-adjustment
 * must never silently corrupt graph FACTS):
 *   - calibration adjusts only DERIVED/DISPLAYED confidence and the skill act-vs-defer gate — never a
 *     graph mutation (those stay judge-gated);
 *   - a bucket only adjusts once it has >= calibrationMinBinSamples observations;
 *   - the adjustment is bounded to +/- calibrationMaxShift;
 *   - it falls back to IDENTITY when the curve is sparse/absent (so unit tests + cold starts are
 *     unaffected, and a thin curve can't distort everything).
 * The whole curve is surfaced at /calibration for inspection/override.
 */

import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("calibration");

export interface CalibrationBin {
  bucket: number; // 0..(buckets-1)
  predictedMid: number; // bucket midpoint, e.g. 0.05, 0.15, …
  observedRate: number; // nCorrect / nTotal
  nTotal: number;
  nCorrect: number;
}

function bucketOf(p: number): number {
  const n = config.calibrationBucketCount;
  const b = Math.floor(clamp01(p) * n);
  return b >= n ? n - 1 : b; // p===1 lands in the last bucket
}

function midOf(bucket: number): number {
  const n = config.calibrationBucketCount;
  return (bucket + 0.5) / n;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Record one ground-truth outcome: a fact/heal that was predicted at `predicted` confidence was right/wrong. */
export async function recordOutcome(predicted: number, correct: boolean): Promise<void> {
  const bucket = bucketOf(predicted);
  await withSession((s) =>
    s.run(
      `MERGE (b:CalibrationBin { bucket: $bucket })
       ON CREATE SET b.n_total = 0, b.n_correct = 0
       SET b.n_total = coalesce(b.n_total, 0) + 1,
           b.n_correct = coalesce(b.n_correct, 0) + $inc,
           b.updated_at = $now`,
      { bucket, inc: correct ? 1 : 0, now: Date.now() }
    )
  );
}

/** Load the reliability curve: one entry per non-empty bucket, ordered by predicted confidence. */
export async function loadCalibrationCurve(): Promise<CalibrationBin[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (b:CalibrationBin) RETURN b.bucket AS bucket, coalesce(b.n_total,0) AS nTotal, coalesce(b.n_correct,0) AS nCorrect ORDER BY b.bucket`
    );
    return res.records
      .map((r) => {
        const bucket = Number(r.get("bucket"));
        const nTotal = Number(r.get("nTotal") ?? 0);
        const nCorrect = Number(r.get("nCorrect") ?? 0);
        return { bucket, predictedMid: midOf(bucket), observedRate: nTotal > 0 ? nCorrect / nTotal : midOf(bucket), nTotal, nCorrect };
      })
      .filter((b) => b.nTotal > 0);
  });
}

// In-memory curve cache (bucket -> bin). Empty/null => identity mapping, so cold starts and pure unit
// tests are unaffected. Refreshed by runCalibrationUpdate / ensureCalibrationCache.
let curveCache: Map<number, CalibrationBin> | null = null;

export async function refreshCalibrationCache(): Promise<void> {
  try {
    const curve = await loadCalibrationCurve();
    const m = new Map<number, CalibrationBin>();
    for (const b of curve) m.set(b.bucket, b);
    curveCache = m;
  } catch {
    curveCache = curveCache ?? new Map();
  }
}

/** Prime the cache at startup (no-op safe if the DB is empty). */
export async function ensureCalibrationCache(): Promise<void> {
  if (curveCache === null) await refreshCalibrationCache();
}

/**
 * PURE: map a raw confidence onto its empirically-observed correctness rate, given a curve. Guarded —
 * only adjusts when the relevant bucket has >= minBinSamples, and never by more than maxShift; otherwise
 * returns raw unchanged. Extracted (no module state) so it's directly unit-testable.
 */
export function applyCurve(raw: number, bins: Map<number, CalibrationBin>, minBinSamples: number, maxShift: number): number {
  if (bins.size === 0) return clamp01(raw);
  const bin = bins.get(bucketOf(raw));
  if (!bin || bin.nTotal < minBinSamples) return clamp01(raw);
  const shift = Math.max(-maxShift, Math.min(maxShift, bin.observedRate - raw));
  return clamp01(raw + shift);
}

/**
 * PURE: the smallest predicted-confidence midpoint whose observed correctness >= 1 − target (i.e. error
 * <= target), among sufficiently-sampled buckets; `fallback` when none qualifies. Extracted for testing.
 */
export function conformalThreshold(bins: Map<number, CalibrationBin>, target: number, minBinSamples: number, fallback: number): number {
  if (bins.size === 0) return fallback;
  const sorted = [...bins.values()].filter((b) => b.nTotal >= minBinSamples).sort((a, b) => a.predictedMid - b.predictedMid);
  for (const b of sorted) {
    if (b.observedRate >= 1 - target) return b.predictedMid;
  }
  return fallback;
}

/**
 * Map a raw confidence onto its empirically-observed correctness rate — the heart of the closed loop.
 * Synchronous + cached (a hot path); identity when calibration is off or the curve is sparse/absent.
 */
export function calibratedConfidence(raw: number): number {
  if (!config.calibrationEnabled || !curveCache) return clamp01(raw);
  return applyCurve(raw, curveCache, config.calibrationMinBinSamples, config.calibrationMaxShift);
}

/**
 * The conformal act-vs-defer cutoff: the smallest calibrated-confidence value whose empirical error rate
 * is at or below `targetErrorRate`. Used by the skills layer to decide whether to ACT or DEFER. Falls
 * back to the configured default when the curve can't support a guarantee (too sparse).
 */
export function conformalThresholdFor(targetErrorRate = config.conformalTargetErrorRate): number {
  if (!curveCache) return config.skillConformalThreshold;
  return conformalThreshold(curveCache, targetErrorRate, config.calibrationMinBinSamples, config.skillConformalThreshold);
}

/**
 * Ingest new ground-truth signals into the curve, then refresh the cache. Two signals, both derived
 * from the explainability trace stored on :HealEvent (Phase 1):
 *   - a REVERTED heal => its judge confidence was a wrong prediction (correct=false);
 *   - a heal that has SURVIVED `calibrationSettleDays` without revert => correct=true.
 * Each event is counted once (marked `calibration_recorded`). Returns the number of outcomes recorded.
 */
export async function runCalibrationUpdate(): Promise<number> {
  if (!config.calibrationEnabled) return 0;
  const settleCutoff = Date.now() - config.calibrationSettleDays * 24 * 60 * 60_000;

  const pending = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (e:HealEvent)
       WHERE e.reasoning_json IS NOT NULL AND coalesce(e.calibration_recorded, false) = false
         AND (e.reverted = true OR coalesce(e.ts, 0) < $settleCutoff)
       RETURN e.id AS id, e.reasoning_json AS reasoning, e.reverted AS reverted
       LIMIT 500`,
      { settleCutoff }
    );
    return res.records.map((r) => ({
      id: r.get("id") as string,
      reasoning: r.get("reasoning") as string | null,
      reverted: r.get("reverted") === true,
    }));
  });

  let recorded = 0;
  for (const p of pending) {
    let predicted = 0.7;
    try {
      const parsed = p.reasoning ? (JSON.parse(p.reasoning) as { confidence?: number }) : null;
      if (parsed && typeof parsed.confidence === "number") predicted = clamp01(parsed.confidence);
    } catch {
      /* fall back to the moderate default */
    }
    await recordOutcome(predicted, !p.reverted); // reverted => wrong; settled-unreverted => right
    await withSession((s) => s.run(`MATCH (e:HealEvent { id: $id }) SET e.calibration_recorded = true`, { id: p.id }));
    recorded += 1;
  }

  await refreshCalibrationCache();
  if (recorded > 0) log.info("calibration outcomes recorded", { recorded });
  return recorded;
}
