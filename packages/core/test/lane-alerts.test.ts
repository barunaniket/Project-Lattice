import { describe, it, expect } from "vitest";
import { recordLaneCall, laneAlerts, laneStats } from "../src/llm-telemetry.js";

// The silent-freeze antidote: when the judge lane keeps failing, healers fail safe (no mutation) and the
// brain quietly stops self-healing. laneAlerts() must surface that so it's visible at /health + /metrics.
describe("lane alerts (silent-freeze visibility)", () => {
  it("raises a critical judge alert after consecutive failures and clears on the next success", () => {
    expect(laneAlerts()).toHaveLength(0);

    recordLaneCall("judge", 10, 0, false, false);
    recordLaneCall("judge", 10, 0, false, false);
    expect(laneAlerts()).toHaveLength(0); // still under the default threshold (3)

    recordLaneCall("judge", 10, 0, false, false);
    const alerts = laneAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lane).toBe("judge");
    expect(alerts[0].severity).toBe("critical");
    expect(alerts[0].consecutiveFailures).toBeGreaterThanOrEqual(3);
    expect(alerts[0].message).toMatch(/stopped self-healing/i);

    // One success resets the streak — the alert disappears and lastOkAt is recorded.
    recordLaneCall("judge", 10, 0, false, true);
    expect(laneAlerts()).toHaveLength(0);
    expect(laneStats().judge.consecutiveFailures).toBe(0);
    expect(laneStats().judge.lastOkAt).not.toBeNull();
  });
});
