import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock core's agent-memory store so withMemory's recall/record are observable and never hit Qdrant.
const { recordAgentRun, recallAgentRuns } = vi.hoisted(() => ({
  recordAgentRun: vi.fn(async () => {}),
  recallAgentRuns: vi.fn(async () => [] as unknown[]),
}));
vi.mock("@lattice/core", () => ({ recordAgentRun, recallAgentRuns }));

import { withMemory } from "../src/runtime/agent-memory.js";
import { formatRecall } from "../src/runtime/knowledge.js";
import type { Agent, AgentContext, AgentResult } from "../src/runtime/agent.js";

function fakeAgent(impl: (ctx: AgentContext) => Promise<AgentResult>): Agent {
  return { name: "pdf", description: "test agent", run: impl };
}

describe("withMemory", () => {
  beforeEach(() => {
    recordAgentRun.mockClear();
    recallAgentRuns.mockClear();
    recordAgentRun.mockImplementation(async () => {});
    recallAgentRuns.mockImplementation(async () => []);
    delete process.env.LATTICE_AGENT_MEMORY;
  });

  it("records a successful run with its metadata", async () => {
    const agent = withMemory(
      fakeAgent(async () => ({ ok: true, message: "done", artifactPath: "out.pdf", data: { attempts: 2, usedGraph: true } }))
    );
    const res = await agent.run({ request: "make a report" });
    expect(res.ok).toBe(true);
    expect(recallAgentRuns).toHaveBeenCalledWith("pdf", "make a report");
    expect(recordAgentRun).toHaveBeenCalledTimes(1);
    expect(recordAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "pdf", status: "ok", artifactPath: "out.pdf", attempts: 2, usedGraph: true })
    );
  });

  it("records an agent-specific detail (e.g. the SQL the agent wrote)", async () => {
    const agent = withMemory(
      fakeAgent(async () => ({ ok: true, message: "8 deals", data: { detail: "SELECT count(*) FROM deals" } }))
    );
    await agent.run({ request: "how many deals closed?" });
    expect(recordAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", detail: "SELECT count(*) FROM deals" })
    );
  });

  it("records a failed run (ok:false) with the error message", async () => {
    const agent = withMemory(fakeAgent(async () => ({ ok: false, message: "build failed: boom" })));
    await agent.run({ request: "make a report" });
    expect(recordAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", error: "build failed: boom" })
    );
  });

  it("records a thrown crash as a failure and re-throws", async () => {
    const agent = withMemory(
      fakeAgent(async () => {
        throw new Error("kaboom");
      })
    );
    await expect(agent.run({ request: "x" })).rejects.toThrow("kaboom");
    expect(recordAgentRun).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", error: "kaboom" }));
  });

  it("is fail-open: a memory error never breaks the agent", async () => {
    recallAgentRuns.mockImplementation(async () => {
      throw new Error("qdrant down");
    });
    recordAgentRun.mockImplementation(async () => {
      throw new Error("qdrant down");
    });
    const agent = withMemory(fakeAgent(async () => ({ ok: true, message: "done" })));
    const res = await agent.run({ request: "x" });
    expect(res.ok).toBe(true); // agent still succeeded despite memory failing both ways
  });

  it("injects recalled runs into ctx.recall before the agent runs", async () => {
    const past = [{ agent: "pdf", request: "old report", status: "ok", ts: 1, score: 0.9 }];
    recallAgentRuns.mockImplementation(async () => past as never);
    let seen: AgentContext["recall"];
    const agent = withMemory(
      fakeAgent(async (ctx) => {
        seen = ctx.recall;
        return { ok: true, message: "done" };
      })
    );
    await agent.run({ request: "new report" });
    expect(seen).toEqual(past);
  });

  it("does nothing when LATTICE_AGENT_MEMORY=0", async () => {
    process.env.LATTICE_AGENT_MEMORY = "0";
    const agent = withMemory(fakeAgent(async () => ({ ok: true, message: "done" })));
    await agent.run({ request: "x" });
    expect(recallAgentRuns).not.toHaveBeenCalled();
    expect(recordAgentRun).not.toHaveBeenCalled();
  });
});

describe("formatRecall", () => {
  it("returns empty string for no memory", () => {
    expect(formatRecall(undefined)).toBe("");
    expect(formatRecall([])).toBe("");
  });

  it("renders successes and an AVOID block for failures (error truncated to first line)", () => {
    const out = formatRecall([
      { agent: "pdf", request: "Q2 deck", status: "ok", attempts: 1, ts: 2, score: 0.8 },
      { agent: "pdf", request: "broken thing", status: "failed", error: "TypeError: x is undefined\nstack...", ts: 1, score: 0.7 },
    ]);
    expect(out).toContain("Previously handled successfully");
    expect(out).toContain("Q2 deck");
    expect(out).toContain("AVOID repeating these past failures");
    expect(out).toContain("TypeError: x is undefined");
    expect(out).not.toContain("stack..."); // only the first line of the error
  });

  it("includes the detail (working SQL) on a success line when present", () => {
    const out = formatRecall([
      { agent: "sql", request: "how many deals?", status: "ok", detail: "SELECT count(*) FROM deals", ts: 1, score: 0.9 },
    ]);
    expect(out).toContain("how many deals?");
    expect(out).toContain("SELECT count(*) FROM deals");
  });
});
