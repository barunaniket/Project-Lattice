/**
 * Agent memory — a PURELY SEPARATE vector store for the intelligence layer.
 *
 * This is the agents' own episodic memory ("have I done a task like this, and what went wrong last
 * time?"), kept in its OWN Qdrant collection (config.agentMemoryCollection) — isolated from the world
 * RAG collection (rag/vectorstore.ts) and from the Memgraph brain. The healers and world retrieve()
 * never see it. It is a sandbox: agents read/write it freely, and nothing here reaches the brain except
 * through the (deferred) promoter -> judge-with-reference -> commit pipeline.
 *
 * Mirrors rag/vectorstore.ts: same QdrantClient + the shared embed() helpers (one embedding space),
 * and the same graceful no-op-when-Qdrant-is-down discipline so a memory outage never breaks an agent.
 */

import { randomUUID } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import { embed } from "./llm.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("agent-memory");

const client = new QdrantClient({
  url: config.qdrantUrl,
  apiKey: config.qdrantApiKey || undefined,
});

let ready = false;

/** What an agent records about one run. */
export interface AgentRunInput {
  /** Stable agent id, e.g. "pdf". */
  agent: string;
  /** The natural-language request the agent was given. */
  request: string;
  status: "ok" | "failed";
  /** Kind of artifact produced (e.g. "pdf"), if any. */
  artifactKind?: string;
  /** Path to the produced artifact, if any. */
  artifactPath?: string;
  /** Attempts the agent needed (1 = first try). */
  attempts?: number;
  /** Whether brain knowledge was used. */
  usedGraph?: boolean;
  /** Failure message (when status === "failed"). */
  error?: string;
  /** Optional agent-specific note worth recalling later (e.g. the SQL query the agent wrote). */
  detail?: string;
  /** Action boundary (step 3): a condition under which acting on this memory is safe ("only during business hours"). */
  safeToActWhen?: string;
  /** Action boundary (step 3): ISO date/datetime after which this memory should not be acted on. */
  expiresAt?: string;
  /** Action boundary (step 3): a caution learned from this run ("don't re-send the invoice"). */
  avoid?: string;
}

/** A past run surfaced by recall, with its similarity score to the current request. */
export interface AgentRunMemory {
  agent: string;
  request: string;
  status: "ok" | "failed";
  artifactPath?: string;
  attempts?: number;
  error?: string;
  detail?: string;
  safeToActWhen?: string;
  expiresAt?: string;
  avoid?: string;
  ts: number;
  score: number;
}

/**
 * Has an action-boundary expiry passed? Unparseable dates are treated as EXPIRED (fail-safe: an
 * agent must never act on a memory whose boundary it can't read). No expiry = never expires.
 */
export function memoryExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const t = Date.parse(expiresAt);
  return Number.isNaN(t) || t <= now;
}

/** Create the agent-memory collection if missing. Sets `ready`; safe to call repeatedly. Never throws. */
export async function ensureAgentMemory(): Promise<boolean> {
  try {
    const existing = await client.getCollections();
    if (!existing.collections.some((c) => c.name === config.agentMemoryCollection)) {
      await client.createCollection(config.agentMemoryCollection, {
        vectors: { size: config.embeddingDim, distance: "Cosine" },
      });
      log.info("created agent-memory collection", {
        collection: config.agentMemoryCollection,
        dim: config.embeddingDim,
      });
    }
    ready = true;
    return true;
  } catch (err) {
    ready = false;
    log.warn("qdrant unavailable; agent memory disabled this run", { err: (err as Error).message });
    return false;
  }
}

/** Drop + recreate the agent-memory collection (used by `npm run reset`). */
export async function resetAgentMemory(): Promise<void> {
  try {
    await client.deleteCollection(config.agentMemoryCollection);
    log.info("dropped agent-memory collection", { collection: config.agentMemoryCollection });
  } catch (err) {
    log.warn("drop agent-memory skipped", { err: (err as Error).message });
  }
  ready = false;
  await ensureAgentMemory();
}

/** Lazily ensure the collection exists (agent CLIs are their own processes — no daemon wiring). */
async function ensureReady(): Promise<boolean> {
  if (ready) return true;
  return ensureAgentMemory();
}

/**
 * Record one agent run. Each run is a fresh point (runs ACCUMULATE as an event log). The request is
 * embedded as a "passage" so a future request (embedded as a "query") matches it — same asymmetric
 * convention the world store uses. No-op if Qdrant is unavailable.
 */
export async function recordAgentRun(input: AgentRunInput): Promise<void> {
  if (!(await ensureReady())) return;
  try {
    const vector = await embed(input.request, "passage");
    await client.upsert(config.agentMemoryCollection, {
      wait: true,
      points: [
        {
          id: randomUUID(),
          vector,
          payload: {
            agent: input.agent,
            request: input.request,
            status: input.status,
            artifact_kind: input.artifactKind ?? null,
            artifact_path: input.artifactPath ?? null,
            attempts: input.attempts ?? null,
            used_graph: input.usedGraph ?? null,
            error: input.error ?? null,
            detail: input.detail ?? null,
            safe_to_act_when: input.safeToActWhen ?? null,
            expires_at: input.expiresAt ?? null,
            avoid: input.avoid ?? null,
            ts: Date.now(),
          },
        },
      ],
    });
  } catch (err) {
    log.warn("recordAgentRun failed", { agent: input.agent, err: (err as Error).message });
  }
}

/**
 * Recall the most relevant past runs for THIS agent and a request (semantic similarity). Returns []
 * if Qdrant is unavailable. The caller decides how to surface them (successes to reuse, failures to
 * avoid) in the agent's prompt.
 */
export async function recallAgentRuns(agent: string, request: string, k = 3): Promise<AgentRunMemory[]> {
  if (!(await ensureReady())) return [];
  try {
    const vector = await embed(request, "query");
    const res = await client.search(config.agentMemoryCollection, {
      vector,
      limit: k,
      with_payload: true,
      filter: { must: [{ key: "agent", match: { value: agent } }] },
    });
    return res
      .map((p) => {
        const payload = (p.payload ?? {}) as Record<string, unknown>;
        return {
          agent: (payload.agent as string) ?? agent,
          request: (payload.request as string) ?? "",
          status: ((payload.status as string) === "failed" ? "failed" : "ok") as "ok" | "failed",
          artifactPath: (payload.artifact_path as string) ?? undefined,
          attempts: (payload.attempts as number) ?? undefined,
          error: (payload.error as string) ?? undefined,
          detail: (payload.detail as string) ?? undefined,
          safeToActWhen: (payload.safe_to_act_when as string) ?? undefined,
          expiresAt: (payload.expires_at as string) ?? undefined,
          avoid: (payload.avoid as string) ?? undefined,
          ts: (payload.ts as number) ?? 0,
          score: p.score,
        };
      })
      // Action boundary (step 3): an expired memory is never surfaced — acting on it would be unsafe.
      .filter((m) => !memoryExpired(m.expiresAt));
  } catch (err) {
    log.warn("recallAgentRuns failed", { agent, err: (err as Error).message });
    return [];
  }
}

/** A stored agent run (for the promotion pipeline to scan). */
export interface AgentMemoryPoint {
  id: string;
  agent: string;
  request: string;
  status: "ok" | "failed";
  detail?: string;
}

/** Scroll recent agent-memory points that haven't been considered for promotion yet. */
export async function scrollAgentMemory(limit = 10): Promise<AgentMemoryPoint[]> {
  if (!(await ensureReady())) return [];
  try {
    const res = await client.scroll(config.agentMemoryCollection, {
      limit,
      with_payload: true,
      with_vector: false,
      filter: { must_not: [{ key: "promoted", match: { value: true } }] },
    });
    return (res.points ?? []).map((p) => {
      const pl = (p.payload ?? {}) as Record<string, unknown>;
      return {
        id: String(p.id),
        agent: (pl.agent as string) ?? "",
        request: (pl.request as string) ?? "",
        status: ((pl.status as string) === "failed" ? "failed" : "ok") as "ok" | "failed",
        detail: (pl.detail as string) ?? undefined,
      };
    });
  } catch (err) {
    log.warn("scrollAgentMemory failed", { err: (err as Error).message });
    return [];
  }
}

/**
 * Mark an agent-memory point as already considered for promotion (so it isn't re-processed).
 * When the promoter extracted action boundaries (step 3), they are written onto the point so future
 * recalls of this memory carry them.
 */
export async function markAgentMemoryPromoted(
  id: string,
  boundaries?: { safeToActWhen?: string | null; expiresAt?: string | null; avoid?: string | null }
): Promise<void> {
  if (!(await ensureReady())) return;
  try {
    const payload: Record<string, unknown> = { promoted: true };
    if (boundaries?.safeToActWhen) payload.safe_to_act_when = boundaries.safeToActWhen;
    if (boundaries?.expiresAt) payload.expires_at = boundaries.expiresAt;
    if (boundaries?.avoid) payload.avoid = boundaries.avoid;
    await client.setPayload(config.agentMemoryCollection, { payload, points: [id], wait: true });
  } catch (err) {
    log.warn("markAgentMemoryPromoted failed", { id, err: (err as Error).message });
  }
}
