/**
 * withMemory — wraps any Agent so it gains its own episodic memory, uniformly.
 *
 *   BEFORE run: recall similar past runs into ctx.recall (the agent's prompt can lean on them).
 *   AFTER  run: record this run (success or failure) into the agent vector store.
 *
 * The memory lives in core's SEPARATE agent vector store (recall/record from @lattice/core) — never the
 * brain. This is FAIL-OPEN: any memory error is swallowed so it can never break the agent's real job.
 * Disable with LATTICE_AGENT_MEMORY=0.
 */

import { recallAgentRuns, recordAgentRun, type AgentRunInput } from "@lattice/core";
import { Agent, AgentContext, AgentResult } from "./agent.js";

function memoryEnabled(): boolean {
  const v = process.env.LATTICE_AGENT_MEMORY;
  return v !== "0" && v?.toLowerCase() !== "false";
}

async function safeRecord(input: AgentRunInput): Promise<void> {
  try {
    await recordAgentRun(input);
  } catch {
    /* fail-open: memory must never break the agent */
  }
}

function num(data: unknown, key: string): number | undefined {
  const v = (data as Record<string, unknown> | undefined)?.[key];
  return typeof v === "number" ? v : undefined;
}
function bool(data: unknown, key: string): boolean | undefined {
  const v = (data as Record<string, unknown> | undefined)?.[key];
  return typeof v === "boolean" ? v : undefined;
}
function str(data: unknown, key: string): string | undefined {
  const v = (data as Record<string, unknown> | undefined)?.[key];
  return typeof v === "string" ? v : undefined;
}

export function withMemory(agent: Agent): Agent {
  return {
    name: agent.name,
    description: agent.description,

    async run(ctx: AgentContext): Promise<AgentResult> {
      const enabled = memoryEnabled();
      if (enabled) {
        try {
          ctx.recall = await recallAgentRuns(agent.name, ctx.request);
        } catch {
          /* fail-open */
        }
      }

      let result: AgentResult;
      try {
        result = await agent.run(ctx);
      } catch (err) {
        // Record a crash as a failed run, then let it propagate.
        if (enabled) {
          await safeRecord({
            agent: agent.name,
            request: ctx.request,
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }

      if (enabled) {
        await safeRecord({
          agent: agent.name,
          request: ctx.request,
          status: result.ok ? "ok" : "failed",
          artifactKind: agent.name,
          artifactPath: result.artifactPath,
          attempts: num(result.data, "attempts"),
          usedGraph: bool(result.data, "usedGraph"),
          detail: str(result.data, "detail"),
          error: result.ok ? undefined : result.message,
        });
      }

      return result;
    },
  };
}
