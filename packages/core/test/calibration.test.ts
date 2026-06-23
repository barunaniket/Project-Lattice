import { describe, it, expect } from "vitest";
import { applyCurve, conformalThreshold, calibratedConfidence, conformalThresholdFor, type CalibrationBin } from "../src/calibration.js";

/** Build a curve map from {bucket, mid, observedRate, nTotal} tuples. */
function curve(rows: Array<{ b: number; mid: number; rate: number; n: number }>): Map<number, CalibrationBin> {
  const m = new Map<number, CalibrationBin>();
  for (const r of rows) m.set(r.b, { bucket: r.b, predictedMid: r.mid, observedRate: r.rate, nTotal: r.n, nCorrect: Math.round(r.rate * r.n) });
  return m;
}

describe("applyCurve (closed-loop mapping, guarded)", () => {
  it("is identity when the curve is empty", () => {
    expect(applyCurve(0.8, new Map(), 20, 0.25)).toBeCloseTo(0.8, 5);
  });

  it("pulls a raw score toward the observed rate when the bucket is well-sampled", () => {
    // bucket 8 (0.8..0.9): observed only 0.6 correct over 100 samples -> 0.8 should drop toward 0.6.
    const c = curve([{ b: 8, mid: 0.85, rate: 0.6, n: 100 }]);
    expect(applyCurve(0.8, c, 20, 0.25)).toBeCloseTo(0.6, 5);
  });

  it("bounds the adjustment to +/- maxShift", () => {
    const c = curve([{ b: 8, mid: 0.85, rate: 0.1, n: 100 }]); // wants to drop 0.8 -> 0.1 (Δ0.7)
    expect(applyCurve(0.8, c, 20, 0.25)).toBeCloseTo(0.55, 5); // capped at -0.25
  });

  it("does NOT adjust an under-sampled bucket (guard)", () => {
    const c = curve([{ b: 8, mid: 0.85, rate: 0.1, n: 5 }]); // only 5 samples < min 20
    expect(applyCurve(0.8, c, 20, 0.25)).toBeCloseTo(0.8, 5);
  });
});

describe("conformalThreshold (act-vs-defer cutoff)", () => {
  it("returns the lowest sufficiently-accurate bucket midpoint", () => {
    const c = curve([
      { b: 5, mid: 0.55, rate: 0.5, n: 50 },
      { b: 7, mid: 0.75, rate: 0.92, n: 50 }, // >= 0.9 -> qualifies
      { b: 9, mid: 0.95, rate: 0.99, n: 50 },
    ]);
    // target error 0.1 => need observedRate >= 0.9; lowest qualifying mid is 0.75.
    expect(conformalThreshold(c, 0.1, 20, 0.7)).toBeCloseTo(0.75, 5);
  });

  it("falls back when no bucket meets the error target", () => {
    const c = curve([{ b: 5, mid: 0.55, rate: 0.5, n: 50 }]);
    expect(conformalThreshold(c, 0.1, 20, 0.7)).toBeCloseTo(0.7, 5);
  });

  it("ignores under-sampled buckets", () => {
    const c = curve([{ b: 7, mid: 0.75, rate: 0.99, n: 3 }]);
    expect(conformalThreshold(c, 0.1, 20, 0.7)).toBeCloseTo(0.7, 5);
  });
});

describe("cached accessors are identity/fallback on a cold cache", () => {
  it("calibratedConfidence is identity before any curve is loaded", () => {
    expect(calibratedConfidence(0.42)).toBeCloseTo(0.42, 5);
  });
  it("conformalThresholdFor returns the configured fallback on a cold cache", () => {
    // default LATTICE_SKILL_CONFORMAL_THRESHOLD = 0.7
    expect(conformalThresholdFor()).toBeCloseTo(0.7, 5);
  });
});
