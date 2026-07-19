import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import {
  runJudgeFailover,
  parseVerdict,
  completionText,
  resolveJudgeProviders,
  judgeDuplicate,
  __setJudgeProvidersForTest,
  type ResolvedJudgeProvider,
} from "../src/llm.js";
import type { JudgeProviderSpec } from "../src/config.js";
import { judgeProviderStats, resetJudgeProviders } from "../src/llm-telemetry.js";

/**
 * Judge-lane reasoning-parse hardening (BRIEF-judge-reasoning-parse: F1 + F2). Pure — fake providers,
 * zero network, zero API cost. Under load `minimax-m3:cloud` returns `message.content: ""` with the real
 * text (verdict JSON included) in `message.reasoning`; F1 recovers a real verdict from there instead of
 * losing it to a fail-safe, caps retries on an empty completion, and counts them. F2 makes a configured
 * provider whose apiKeyEnv is unset fail LOUD at resolution instead of silently shrinking the chain.
 *
 * Fail-safe stays sacred: the fallback may only RECOVER a real verdict, never invent one — garbage in
 * still yields verdict:false / confidence:0 (and the healers gate the memo on confidence>0, so a
 * fail-safe verdict writes no CoexistPair/DistinctPair memo).
 */
const OPTS = { maxRetries: 4, backoffBaseMs: 0, timeoutMs: 1000 };
const msg = (m: Record<string, unknown>) => ({ choices: [{ message: m }] });
const rateLimit = () => Object.assign(new Error("429 rate limited"), { status: 429 });
const validateContent = (r: any) => !!completionText(r);
const provider = (name: string, create: (p: any) => Promise<any>): ResolvedJudgeProvider => ({
  name,
  model: "m",
  minIntervalMs: 0,
  client: { chat: { completions: { create } } } as any,
});

beforeEach(() => {
  __setJudgeProvidersForTest(null); // rebuild from config (default single provider)
  resetJudgeProviders();
});

describe("F1 — completionText reasoning fallback", () => {
  it("prefers content when present (trimmed)", () => {
    expect(completionText(msg({ content: "  MATCH  ", reasoning: "ignored" }))).toBe("MATCH");
  });

  it("falls back to message.reasoning when content is empty (minimax-under-load shape)", () => {
    expect(completionText(msg({ content: "", reasoning: '{"verdict":"MATCH"}' }))).toBe('{"verdict":"MATCH"}');
  });

  it("falls back to message.reasoning_content when that is the populated field", () => {
    expect(completionText(msg({ content: "", reasoning_content: "the answer" }))).toBe("the answer");
  });

  it("returns empty string when nothing usable is present (a genuine empty completion)", () => {
    expect(completionText(msg({ content: "" }))).toBe("");
    expect(completionText(undefined)).toBe("");
  });
});

describe("F1 — parseVerdict recovers a real verdict from reasoning text, never invents one", () => {
  it("parses a verdict from reasoning text that ENDS with the verdict JSON", () => {
    const reasoning = "Both refer to the same billing subsystem.\n" + '{"verdict":"MATCH","confidence":0.9,"reasoning":"same"}';
    const v = parseVerdict(reasoning, "MATCH", "DISTINCT");
    expect(v.verdict).toBe(true);
    expect(v.confidence).toBeCloseTo(0.9);
  });

  it("strips a <think> chain-of-thought block before the trailing verdict JSON", () => {
    const reasoning = "<think>weigh the evidence, they line up</think>\n```json\n{\"verdict\":\"MATCH\",\"confidence\":0.88}\n```";
    const v = parseVerdict(reasoning, "MATCH", "DISTINCT");
    expect(v.verdict).toBe(true);
    expect(v.confidence).toBeCloseTo(0.88);
  });

  it("FAILS SAFE on garbage reasoning — verdict:false, confidence:0 (so no memo is written)", () => {
    const v = parseVerdict("hmm, let me think about lunch, the weather is nice", "MATCH", "DISTINCT");
    expect(v.verdict).toBe(false);
    expect(v.confidence).toBe(0); // confidence 0 ⇒ the dedup/timeline healers write no settled-verdict memo
  });

  it("does not read a NEGATED verdict inside reasoning as a positive match", () => {
    const v = parseVerdict('{"verdict":"NOT A MATCH","confidence":0.8}', "MATCH", "DISTINCT");
    expect(v.verdict).toBe(false);
  });
});

describe("F1 — end-to-end: judgeDuplicate recovers a verdict from a minimax-shaped empty-content response", () => {
  it("returns MATCH recovered from the reasoning field", async () => {
    const create = vi.fn().mockResolvedValue(msg({ content: "", reasoning: '{"verdict":"MATCH","confidence":0.92}' }));
    __setJudgeProvidersForTest([provider("minimax", create)]);
    try {
      const v = await judgeDuplicate("Billing", "Billing Service");
      expect(v.verdict).toBe(true);
      expect(v.confidence).toBeCloseTo(0.92);
    } finally {
      __setJudgeProvidersForTest(null);
    }
  });

  it("still fails safe (DISTINCT, confidence 0) when the reasoning field is garbage", async () => {
    const create = vi.fn().mockResolvedValue(msg({ content: "", reasoning: "no verdict here, just musings" }));
    __setJudgeProvidersForTest([provider("minimax", create)]);
    try {
      const v = await judgeDuplicate("Billing", "Payroll");
      expect(v.verdict).toBe(false);
      expect(v.confidence).toBe(0);
    } finally {
      __setJudgeProvidersForTest(null);
    }
  });
});

describe("F1 — retry economics: an empty completion is capped low, a transport error is not", () => {
  it("caps empty-completion retries at emptyMaxRetries (not maxRetries) before failing over/throwing", async () => {
    const create = vi.fn().mockResolvedValue(msg({ content: "" })); // 200 OK, nothing usable, every time
    await expect(
      runJudgeFailover([provider("minimax", create)], "t", { messages: [] }, { ...OPTS, emptyMaxRetries: 1 }, validateContent)
    ).rejects.toThrow();
    // emptyMaxRetries=1 ⇒ 1 attempt + 1 retry = 2 calls, NOT maxRetries+1 (5) — quota preserved.
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("a transport error still uses the full maxRetries budget (emptyMaxRetries does not apply)", async () => {
    const create = vi.fn().mockRejectedValue(rateLimit());
    await expect(
      runJudgeFailover([provider("minimax", create)], "t", { messages: [] }, { maxRetries: 2, backoffBaseMs: 0, timeoutMs: 1000, emptyMaxRetries: 0 }, validateContent)
    ).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(3); // 1 + maxRetries(2), unaffected by emptyMaxRetries
  });

  it("recovers instead of retrying when the empty content carries reasoning (no wasted attempts)", async () => {
    const create = vi.fn().mockResolvedValue(msg({ content: "", reasoning: '{"verdict":"MATCH"}' }));
    const res = await runJudgeFailover([provider("minimax", create)], "t", { messages: [] }, { ...OPTS, emptyMaxRetries: 1 }, validateContent);
    expect(completionText(res)).toContain("MATCH");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("F1 — telemetry: lanes.judge.providers exposes emptyCompletions", () => {
  it("counts each 200-OK-but-empty completion per provider", async () => {
    const create = vi.fn().mockResolvedValue(msg({ content: "" }));
    await expect(
      runJudgeFailover([provider("minimax", create)], "t", { messages: [] }, { ...OPTS, emptyMaxRetries: 1 }, validateContent)
    ).rejects.toThrow();
    const stats = judgeProviderStats();
    expect(stats.minimax.emptyCompletions).toBe(2); // one per attempt (2 attempts total)
    expect(stats.minimax.calls).toBe(2);
  });

  it("does not count a real transport error as an empty completion", async () => {
    const create = vi.fn().mockRejectedValue(rateLimit());
    await expect(
      runJudgeFailover([provider("minimax", create)], "t", { messages: [] }, { maxRetries: 1, backoffBaseMs: 0, timeoutMs: 1000, emptyMaxRetries: 0 }, validateContent)
    ).rejects.toThrow();
    const stats = judgeProviderStats();
    expect(stats.minimax.emptyCompletions).toBe(0);
    expect(stats.minimax.rateLimited).toBe(2);
  });
});

describe("F2 — a configured provider whose apiKeyEnv is unset fails LOUD at resolution", () => {
  const UNSET = "LATTICE_TEST_UNSET_JUDGE_KEY_9Z";
  const spec = (name: string, apiKeyEnv: string, extra: Partial<JudgeProviderSpec> = {}): JudgeProviderSpec => ({
    name,
    model: "m",
    baseUrl: "http://localhost:1/v1",
    apiKeyEnv,
    ...extra,
  });

  beforeEach(() => {
    delete process.env[UNSET];
  });

  it("throws naming BOTH the provider and the env var when the key env is unset", () => {
    expect(() => resolveJudgeProviders([spec("gemini", UNSET)])).toThrow(/gemini/);
    expect(() => resolveJudgeProviders([spec("gemini", UNSET)])).toThrow(new RegExp(UNSET));
  });

  it("treats an empty/whitespace key value the same as unset", () => {
    process.env[UNSET] = "   ";
    try {
      expect(() => resolveJudgeProviders([spec("gemini", UNSET)])).toThrow(/unset\/empty/);
    } finally {
      delete process.env[UNSET];
    }
  });

  it("names the offending provider even when earlier providers in the chain are valid", () => {
    process.env[UNSET + "_OK"] = "dummy";
    try {
      const specs = [spec("nvidia-llama", UNSET + "_OK"), spec("gemini", UNSET)];
      expect(() => resolveJudgeProviders(specs)).toThrow(/gemini/);
    } finally {
      delete process.env[UNSET + "_OK"];
    }
  });

  it("resolves cleanly (and carries maxTokens through) when every key is present — a dummy value suffices for local Ollama", () => {
    process.env[UNSET + "_OK"] = "ollama"; // a dummy value is all a local Ollama endpoint needs
    try {
      const resolved = resolveJudgeProviders([spec("minimax", UNSET + "_OK", { maxTokens: 2048 })]);
      expect(resolved).toHaveLength(1);
      expect(resolved[0].name).toBe("minimax");
      expect(resolved[0].maxTokens).toBe(2048);
      expect(resolved[0].client).toBeDefined();
    } finally {
      delete process.env[UNSET + "_OK"];
    }
  });
});
