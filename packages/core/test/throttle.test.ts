import { describe, it, expect, afterEach } from "vitest";
import { throttle, laneIntervals } from "../src/throttle.js";
import { applyRuntimeOverrides, clearRuntimeOverride } from "../src/config.js";

// The per-lane throttle is the fix for cross-lane head-of-line blocking: each model lane gets its own
// promise chain, so a free judge/embedding call no longer queues behind the rate-limited extraction
// lane. These tests pin per-lane spacing via runtime overrides (read live by the throttle) and assert
// both within-lane pacing and across-lane independence.

afterEach(() => {
  clearRuntimeOverride("extractionMinIntervalMs");
  clearRuntimeOverride("judgeMinIntervalMs");
  clearRuntimeOverride("embeddingMinIntervalMs");
});

describe("per-lane throttle", () => {
  it("laneIntervals reflects the configured per-lane spacing", () => {
    applyRuntimeOverrides({ extractionMinIntervalMs: 800, judgeMinIntervalMs: 123, embeddingMinIntervalMs: 456 });
    expect(laneIntervals()).toEqual({ extraction: 800, judge: 123, embedding: 456 });
  });

  it("spaces consecutive calls WITHIN a lane by that lane's interval", async () => {
    applyRuntimeOverrides({ judgeMinIntervalMs: 60 });
    await throttle("judge"); // prime: sets lastCallAt to now
    const t0 = Date.now();
    await throttle("judge");
    await throttle("judge");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110); // ~2 × 60ms back-to-back
  });

  it("does NOT serialize across lanes — a free judge call never waits behind a slow extraction lane", async () => {
    applyRuntimeOverrides({ extractionMinIntervalMs: 300, judgeMinIntervalMs: 0 });
    await throttle("extraction"); // prime both lanes so each has a recent lastCallAt
    await throttle("judge");
    const t0 = Date.now();
    const extMs = throttle("extraction").then(() => Date.now() - t0); // must wait ~300ms
    const judgeMs = throttle("judge").then(() => Date.now() - t0); // should return promptly
    const [ext, judge] = await Promise.all([extMs, judgeMs]);
    expect(judge).toBeLessThan(100); // judge unblocked...
    expect(ext).toBeGreaterThanOrEqual(250); // ...while extraction stays paced on its own chain
  });
});
