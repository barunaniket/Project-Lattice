import { describe, it, expect, beforeEach } from "vitest";
import { recordLaneTokens, laneCosts, resetLaneTokens } from "../src/llm-telemetry.js";
import { revertRateAlert } from "../src/learning-stats.js";

/**
 * T5 cost tracking + alerting — the pure halves: token/cost math (injected clock) and the
 * revert-rate quality alert. Rates default to 0 in tests (no LATTICE_COST_PER_MTOK_* set), so cost
 * assertions work on token counts and the projection shape rather than dollar values.
 */

beforeEach(() => resetLaneTokens());

describe("lane token/cost accounting", () => {
  it("estimates tokens at ~4 chars/token and accumulates per lane", () => {
    recordLaneTokens("judge", 4000); // ~1000 tokens
    recordLaneTokens("judge", 2); // rounds up, never lost
    recordLaneTokens("extraction", 8000);
    const snap = laneCosts();
    expect(snap.perLane.judge.tokensEst).toBe(1001);
    expect(snap.perLane.extraction.tokensEst).toBe(2000);
    expect(snap.perLane.embedding.tokensEst).toBe(0);
  });

  it("projects $/day linearly from the run so far (with a floor against tiny uptimes)", () => {
    const start = Date.parse("2026-07-04T00:00:00Z");
    const halfDayLater = start + 12 * 60 * 60_000;
    // With all rates 0 the dollar totals are 0 — the projection must still be well-formed.
    recordLaneTokens("extraction", 4_000_000);
    const snap = laneCosts(halfDayLater, start);
    expect(snap.totalUsd).toBe(0);
    expect(snap.projectedUsdPerDay).toBe(0);
    expect(snap.sinceMs).toBe(12 * 60 * 60_000);
    // Seconds-old process: the projection uses the 60s floor instead of exploding.
    const early = laneCosts(start + 1000, start);
    expect(Number.isFinite(early.projectedUsdPerDay)).toBe(true);
  });
});

describe("revert-rate quality alert (pure)", () => {
  it("silent below threshold, with no data, or when disabled", () => {
    expect(revertRateAlert(0.05, 0.04, 0.1)).toBe(null);
    expect(revertRateAlert(null, 0.2, 0.1)).toBe(null);
    expect(revertRateAlert(0.5, 0.4, 0)).toBe(null); // threshold 0 = disabled
  });

  it("warns at/above threshold and escalates to critical when worsening", () => {
    const flat = revertRateAlert(0.12, 0.12, 0.1);
    expect(flat?.severity).toBe("warning");
    expect(flat?.message).toContain("12.0%");

    const worsening = revertRateAlert(0.15, 0.08, 0.1);
    expect(worsening?.severity).toBe("critical");
    expect(worsening?.message).toContain("WORSENING");

    const improving = revertRateAlert(0.12, 0.2, 0.1);
    expect(improving?.severity).toBe("warning"); // still above threshold, but trending down
  });
});
