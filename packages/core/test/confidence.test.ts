import { describe, it, expect } from "vitest";
import { computeConfidence, computeConfidenceBreakdown, confidenceLabel } from "../src/confidence.js";

describe("computeConfidence", () => {
  it("returns the source authority when there's a single source", () => {
    expect(computeConfidence({ sourceAuthority: 0.8, corroboration: 1 })).toBeCloseTo(0.8, 5);
  });

  it("boosts by 0.1 per extra independent source, with diminishing cap of +0.3", () => {
    expect(computeConfidence({ sourceAuthority: 0.5, corroboration: 2 })).toBeCloseTo(0.6, 5);
    expect(computeConfidence({ sourceAuthority: 0.5, corroboration: 3 })).toBeCloseTo(0.7, 5);
    expect(computeConfidence({ sourceAuthority: 0.5, corroboration: 4 })).toBeCloseTo(0.8, 5);
    // capped at +0.3 no matter how many sources
    expect(computeConfidence({ sourceAuthority: 0.5, corroboration: 50 })).toBeCloseTo(0.8, 5);
  });

  it("defaults authority to 0.5 when missing", () => {
    expect(computeConfidence({ corroboration: 1 })).toBeCloseTo(0.5, 5);
    expect(computeConfidence({ sourceAuthority: null, corroboration: 2 })).toBeCloseTo(0.6, 5);
  });

  it("treats corroboration < 1 as 1 (no negative boost)", () => {
    expect(computeConfidence({ sourceAuthority: 0.4, corroboration: 0 })).toBeCloseTo(0.4, 5);
  });

  it("clamps to [0,1]", () => {
    expect(computeConfidence({ sourceAuthority: 0.9, corroboration: 10 })).toBe(1); // 0.9 + 0.3 -> clamp
    expect(computeConfidence({ sourceAuthority: 0 })).toBe(0);
  });

  it("applies recency decay only when ageDays is given", () => {
    const fresh = computeConfidence({ sourceAuthority: 0.8, corroboration: 1 });
    const old = computeConfidence({ sourceAuthority: 0.8, corroboration: 1, ageDays: 365 });
    expect(old).toBeLessThan(fresh);
    expect(computeConfidence({ sourceAuthority: 0.8, ageDays: 0 })).toBeCloseTo(0.8, 5);
  });
});

describe("computeConfidenceBreakdown", () => {
  it("decomposes into source / agreement / recency components", () => {
    const bd = computeConfidenceBreakdown({ sourceAuthority: 0.6, corroboration: 3 });
    expect(bd.source).toBeCloseTo(0.6, 5);
    expect(bd.agreement).toBeCloseTo(0.2, 5); // 0.1 * (3-1)
    expect(bd.recency).toBe(0); // no ageDays
    expect(bd.raw).toBeCloseTo(0.8, 5);
  });

  it("raw == calibrated when no calibration curve is loaded (cold cache => identity)", () => {
    const bd = computeConfidenceBreakdown({ sourceAuthority: 0.7, corroboration: 1 });
    expect(bd.calibrated).toBeCloseTo(bd.raw, 5);
    expect(bd.calibrated).toBeCloseTo(0.7, 5);
  });

  it("recency pulls raw down for an aged fact (global half-life fallback)", () => {
    const bd = computeConfidenceBreakdown({ sourceAuthority: 0.8, corroboration: 1, ageDays: 180 });
    expect(bd.recency).toBeGreaterThan(0);
    expect(bd.raw).toBeLessThan(0.8);
  });
});

describe("confidenceLabel", () => {
  it("buckets into high/medium/low", () => {
    expect(confidenceLabel(0.9)).toBe("high");
    expect(confidenceLabel(0.6)).toBe("medium");
    expect(confidenceLabel(0.3)).toBe("low");
  });
});
