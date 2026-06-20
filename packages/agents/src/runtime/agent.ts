/**
 * The Agent contract. Every Lattice agent is a small, single-purpose unit that implements this.
 * Keep agents stateless where possible — the brain is the state.
 */

import type { AgentRunMemory } from "@lattice/core";

export interface AgentContext {
  /** What the agent should produce, in natural language. */
  request: string;
  /** Topic/keywords to pull relevant knowledge from the brain. Defaults to `request`. */
  knowledgeQuery?: string;
  /** Where to write a produced artifact (if the agent makes one). Agent picks a default otherwise. */
  outPath?: string;
  /** Recipients (used by outbound agents like email). */
  to?: string[];
  /** Attachment file paths (used by outbound agents like email). */
  attachments?: string[];
  /** Relevant past runs of this agent, injected by the withMemory() wrapper (do not set by hand). */
  recall?: AgentRunMemory[];
}

export interface AgentResult {
  ok: boolean;
  /** Human-readable summary of what happened. */
  message: string;
  /** Path to the produced artifact, if any. */
  artifactPath?: string;
  /** Anything else the agent wants to hand back (structured). */
  data?: unknown;
}

export interface Agent {
  /** Stable short id, e.g. "pdf". */
  name: string;
  /** One line describing the agent's single job. */
  description: string;
  run(ctx: AgentContext): Promise<AgentResult>;
}
