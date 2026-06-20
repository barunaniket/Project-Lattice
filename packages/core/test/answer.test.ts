import { describe, it, expect } from "vitest";
import { aggregateConfidence } from "../src/answer.js";

describe("aggregateConfidence", () => {
  it("returns 0 when there's no evidence with confidence", () => {
    expect(aggregateConfidence([])).toBe(0);
    expect(aggregateConfidence([{ score: 0.9 }, { score: 0.5 }])).toBe(0);
  });

  it("averages confidence when scores are equal/absent", () => {
    expect(aggregateConfidence([{ confidence: 0.8 }, { confidence: 0.4 }])).toBeCloseTo(0.6, 5);
  });

  it("weights by relevance score (more-relevant evidence counts more)", () => {
    // score 3 @0.9 and score 1 @0.1 -> (3*0.9 + 1*0.1)/4 = 0.7
    expect(aggregateConfidence([{ score: 3, confidence: 0.9 }, { score: 1, confidence: 0.1 }])).toBeCloseTo(0.7, 5);
  });

  it("ignores items missing confidence but keeps the rest", () => {
    expect(aggregateConfidence([{ score: 1, confidence: 0.8 }, { score: 1 }])).toBeCloseTo(0.8, 5);
  });

  it("clamps to 1", () => {
    expect(aggregateConfidence([{ confidence: 1 }, { confidence: 1 }])).toBe(1);
  });
});
