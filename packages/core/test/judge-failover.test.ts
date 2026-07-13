import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  runJudgeFailover,
  judgeProviderNames,
  judgeChainStatus,
  judgeDuplicate,
  __setJudgeProvidersForTest,
  type ResolvedJudgeProvider,
} from "../src/llm.js";
import { judgeProviderStats, resetJudgeProviders } from "../src/llm-telemetry.js";

/**
 * Judge-lane multi-provider failover (Track 1). Pure — fake providers, zero network, zero API cost.
 * Tight opts (no backoff sleeps) so the tests run instantly.
 */
const OPTS = { maxRetries: 0, backoffBaseMs: 0, timeoutMs: 1000 };
const completion = (content: string) => ({ choices: [{ message: { content } }] });
const rateLimit = () => Object.assign(new Error("429 rate limited"), { status: 429 });
const provider = (name: string, create: (p: any) => Promise<any>): ResolvedJudgeProvider => ({
  name,
  model: "m",
  minIntervalMs: 0,
  client: { chat: { completions: { create } } },
});

beforeEach(() => {
  __setJudgeProvidersForTest(null); // rebuild from config (default single provider)
  resetJudgeProviders();
});

describe("judge-lane failover — order, retries, fail-safe", () => {
  it("returns the primary's result when it succeeds (no failover)", async () => {
    const a = vi.fn().mockResolvedValue(completion("A"));
    const res = await runJudgeFailover([provider("A", a)], "t", { messages: [] }, OPTS);
    expect(res.choices[0].message.content).toBe("A");
    expect(a).toHaveBeenCalledTimes(1);
  });

  it("fails over to the next provider on error, honoring chain order", async () => {
    const a = vi.fn().mockRejectedValue(rateLimit());
    const b = vi.fn().mockResolvedValue(completion("B"));
    const res = await runJudgeFailover([provider("A", a), provider("B", b)], "t", { messages: [] }, OPTS);
    expect(res.choices[0].message.content).toBe("B");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    // A was tried strictly before B.
    expect(a.mock.invocationCallOrder[0]).toBeLessThan(b.mock.invocationCallOrder[0]);
  });

  it("bounds per-provider retries to maxRetries+1 before failing over", async () => {
    const a = vi.fn().mockRejectedValue(rateLimit());
    const b = vi.fn().mockResolvedValue(completion("B"));
    await runJudgeFailover([provider("A", a), provider("B", b)], "t", { messages: [] }, { ...OPTS, maxRetries: 2 });
    expect(a).toHaveBeenCalledTimes(3); // 1 attempt + 2 retries, THEN fail over — bounded
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("throws when ALL providers are exhausted (the fail-safe path — no mutation, no memo)", async () => {
    const a = vi.fn().mockRejectedValue(rateLimit());
    const b = vi.fn().mockRejectedValue(Object.assign(new Error("500"), { status: 500 }));
    await expect(runJudgeFailover([provider("A", a), provider("B", b)], "t", { messages: [] }, OPTS)).rejects.toThrow();
  });

  it("treats an empty completion (200 OK, no content) as retryable and fails over", async () => {
    const a = vi.fn().mockResolvedValue(completion("")); // 200 but useless
    const b = vi.fn().mockResolvedValue(completion("B"));
    const res = await runJudgeFailover(
      [provider("A", a), provider("B", b)],
      "t",
      { messages: [] },
      OPTS,
      (r) => !!r.choices[0]?.message?.content?.trim()
    );
    expect(res.choices[0].message.content).toBe("B");
    expect(a).toHaveBeenCalledTimes(1);
  });
});

describe("judge-lane failover — telemetry + degraded-chain signal", () => {
  it("records per-provider counters (calls / errors / rate-limits) for /metrics", async () => {
    const a = vi.fn().mockRejectedValue(rateLimit());
    const b = vi.fn().mockResolvedValue(completion("B"));
    await runJudgeFailover([provider("A", a), provider("B", b)], "t", { messages: [] }, OPTS);
    const stats = judgeProviderStats();
    expect(stats.A).toMatchObject({ calls: 1, errors: 1, rateLimited: 1 });
    expect(stats.B).toMatchObject({ calls: 1, errors: 0, rateLimited: 0 });
  });

  it("flags the chain degraded when the primary keeps failing and a fallback serves", async () => {
    const providers = [
      provider("prim", vi.fn().mockRejectedValue(rateLimit())),
      provider("fb", vi.fn().mockResolvedValue(completion("ok"))),
    ];
    __setJudgeProvidersForTest(providers);
    try {
      for (let i = 0; i < 3; i++) await runJudgeFailover(providers, "t", { messages: [] }, OPTS);
      const status = judgeChainStatus();
      expect(status.providers).toEqual(["prim", "fb"]);
      expect(status.degraded).toBe(true);
      expect(status.servingFrom).toBe("fb");
    } finally {
      __setJudgeProvidersForTest(null);
    }
  });
});

describe("judge-lane failover — behavior-preserving default", () => {
  it("with LATTICE_JUDGE_PROVIDERS unset, resolves to a single 'default' provider, not degraded", () => {
    expect(judgeProviderNames()).toEqual(["default"]);
    expect(judgeChainStatus().degraded).toBe(false);
  });

  it("a total judge outage makes judgeDuplicate THROW — the trigger the healers catch to fail safe", async () => {
    __setJudgeProvidersForTest([provider("dead", vi.fn().mockRejectedValue(rateLimit()))]);
    try {
      // judgeDuplicate does NOT swallow the error; it propagates so the dedup healer's try/catch can
      // fail safe (no merge, no memo). Asserting the throw here proves that contract end-to-end.
      await expect(judgeDuplicate("Billing", "Billing Service")).rejects.toThrow();
    } finally {
      __setJudgeProvidersForTest(null);
    }
  });
});
