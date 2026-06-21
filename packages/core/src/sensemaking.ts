/**
 * Global sensemaking — the GraphRAG superpower that vanilla RAG can't do.
 *
 * Local retrieval answers "who owns billing?"; this answers "what's the overall state of X?" and
 * "what are the themes?" by:
 *   1. detecting COMMUNITIES (clusters of related entities) via MAGE Louvain (community_detection),
 *   2. SUMMARIZING each community with the LLM (judge lane — off the NVIDIA extraction limit),
 *   3. storing summaries as :Community nodes + embedding them into a separate Qdrant collection,
 *   4. ROUTING a question to local vs global vs relational, and serving global queries from summaries.
 *
 * :Community nodes are their own label — the world healers never touch them, and they never pollute
 * world-fact retrieval. Every step fails safe (one bad community never aborts the sweep).
 */

import { createHash } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import { withSession } from "./db.js";
import { embed, chatComplete } from "./llm.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("sensemaking");

const client = new QdrantClient({ url: config.qdrantUrl, apiKey: config.qdrantApiKey || undefined });
let ready = false;

export type QueryMode = "local" | "global" | "relational";

export interface CommunitySummary {
  communityId: number;
  summary: string;
  size: number;
  score?: number;
}

function pointId(communityId: number): string {
  const h = createHash("sha256").update(`community:${communityId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function ensureCommunities(): Promise<boolean> {
  try {
    const existing = await client.getCollections();
    if (!existing.collections.some((c) => c.name === config.communitiesCollection)) {
      await client.createCollection(config.communitiesCollection, {
        vectors: { size: config.embeddingDim, distance: "Cosine" },
      });
      log.info("created communities collection", { collection: config.communitiesCollection });
    }
    ready = true;
    return true;
  } catch (err) {
    ready = false;
    log.warn("qdrant unavailable; community routing disabled this run", { err: (err as Error).message });
    return false;
  }
}

export async function resetCommunities(): Promise<void> {
  try {
    await client.deleteCollection(config.communitiesCollection);
    log.info("dropped communities collection", { collection: config.communitiesCollection });
  } catch (err) {
    log.warn("drop communities skipped", { err: (err as Error).message });
  }
  ready = false;
  await ensureCommunities();
  // Also clear the :Community nodes from the graph.
  try {
    await withSession((s) => s.run("MATCH (c:Community) DETACH DELETE c"));
  } catch (err) {
    log.warn("clear :Community nodes skipped", { err: (err as Error).message });
  }
  lastCommunitySignature = null; // force a fresh sweep after a reset
}

/** Detect communities over active LatticeNodes (MAGE Louvain). Returns communityId -> member node ids. */
export async function detectCommunities(): Promise<Map<number, string[]>> {
  return withSession(async (session) => {
    const res = await session.run(
      `
      CALL community_detection.get() YIELD node, community_id
      WITH node, community_id
      WHERE 'LatticeNode' IN labels(node) AND node.status = 'active'
      RETURN node.id AS id, community_id AS cid
      `
    );
    const byCommunity = new Map<number, string[]>();
    for (const rec of res.records) {
      const id = rec.get("id");
      const cid = Number(rec.get("cid"));
      if (id == null || Number.isNaN(cid)) continue;
      if (!byCommunity.has(cid)) byCommunity.set(cid, []);
      byCommunity.get(cid)!.push(id);
    }
    return byCommunity;
  });
}

/** Gather a community's member labels + induced relationships as text for the summarizer. */
async function describeCommunity(ids: string[]): Promise<{ entities: string; relationships: string } | null> {
  return withSession(async (session) => {
    const nodesRes = await session.run(
      `MATCH (n:LatticeNode) WHERE n.id IN $ids RETURN n.label AS label, n.type AS type`,
      { ids }
    );
    const entities = nodesRes.records.map((r) => `- ${r.get("label")} (${r.get("type")})`).join("\n");

    const edgesRes = await session.run(
      `
      MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
      WHERE a.id IN $ids AND b.id IN $ids AND r.valid_to = $inf
      RETURN a.label AS src, r.type AS type, b.label AS dst, r.description AS desc
      `,
      { ids, inf: config.validToInfinity }
    );
    const relationships = edgesRes.records
      .map((r) => `- ${r.get("src")} -[${r.get("type")}]-> ${r.get("dst")}${r.get("desc") ? `: ${r.get("desc")}` : ""}`)
      .join("\n");

    if (!entities) return null;
    return { entities, relationships };
  });
}

/**
 * Recompute community summaries: detect → summarize (judge lane) → store as :Community + embed into the
 * communities collection. Returns the number of communities summarized. Fail-safe per community.
 */
// Skip the (expensive, LLM-heavy) sweep when the graph hasn't changed since the last completed run.
let lastCommunitySignature: string | null = null;

/** A cheap fingerprint of graph state (counts + newest timestamps) to detect "nothing changed". */
async function graphSignature(): Promise<string> {
  return withSession(async (s) => {
    const n = await s.run("MATCH (n:LatticeNode) RETURN count(n) AS c, max(n.last_seen) AS m");
    const e = await s.run("MATCH ()-[r:CONNECTION]->() RETURN count(r) AS c, max(r.updated_at) AS m");
    const num = (x: unknown) => Number(x ?? 0);
    return `${num(n.records[0]?.get("c"))}:${num(n.records[0]?.get("m"))}:${num(e.records[0]?.get("c"))}:${num(e.records[0]?.get("m"))}`;
  });
}

export async function runCommunitySummaries(): Promise<number> {
  if (!(await ensureCommunities())) return 0;

  const signature = await graphSignature();
  if (lastCommunitySignature !== null && signature === lastCommunitySignature) {
    log.info("community summaries skipped (no graph change)");
    return 0;
  }

  const communities = await detectCommunities();
  // Largest communities first; only those big enough to be a "theme"; capped per sweep.
  const ranked = [...communities.entries()]
    .filter(([, ids]) => ids.length >= config.communityMinSize)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, config.communityBudgetPerSweep);

  let done = 0;
  for (const [cid, ids] of ranked) {
    try {
      const desc = await describeCommunity(ids);
      if (!desc) continue;

      const summary = await chatComplete(
        "You summarize one cluster of related facts from a company knowledge graph into a crisp THEME. " +
          "Write 2-3 sentences naming the key entities and what connects them (the topic, project, or " +
          "area this cluster is about). No preamble, no bullet points.",
        `ENTITIES:\n${desc.entities}\n\nRELATIONSHIPS:\n${desc.relationships || "(none)"}`,
        { temperature: 0.2, maxTokens: 256 }
      );
      if (!summary) continue; // judge lane down/failed -> skip this one (fail safe)

      // Store as a :Community node (its own label; healers/world-retrieve never touch it).
      await withSession((s) =>
        s.run(
          `
          MERGE (c:Community { community_id: $cid })
          ON CREATE SET c.created_at = timestamp()
          SET c.summary = $summary, c.size = $size, c.members = $members, c.updated_at = timestamp()
          `,
          { cid, summary, size: ids.length, members: ids.slice(0, 50) }
        )
      );

      // Embed the summary for global query routing.
      const vector = await embed(summary, "passage");
      await client.upsert(config.communitiesCollection, {
        wait: true,
        points: [{ id: pointId(cid), vector, payload: { community_id: cid, summary, size: ids.length } }],
      });
      done++;
    } catch (err) {
      log.warn("community summary failed; skipping", { cid, err: (err as Error).message });
    }
  }
  // Memoize the signature only on a completed pass — but NOT when work was due yet nothing got
  // summarized (e.g. the judge lane was down), so a transient failure retries next cycle.
  if (done > 0 || ranked.length === 0) lastCommunitySignature = signature;
  log.info("community summaries refreshed", { detected: communities.size, summarized: done });
  return done;
}

/**
 * Classify a question into a retrieval strategy:
 *   local      — a specific fact about a named entity ("who owns billing?")
 *   relational — connecting facts across entities ("what's affected by X?")
 *   global     — themes / overall state ("what are the main projects?", "summarize support issues")
 * Defaults to 'local' on any ambiguity or judge failure (the safe, cheap path).
 */
export async function routeQuery(question: string): Promise<QueryMode> {
  const out = (
    await chatComplete(
      "Classify a user's question about a company knowledge graph into EXACTLY one word: " +
        "LOCAL (a specific fact about one entity), RELATIONAL (connecting/tracing facts across several " +
        "entities), or GLOBAL (overall themes, summaries, or 'what's the state of…'). Reply with ONLY " +
        "the one word.",
      question,
      { temperature: 0, maxTokens: 8 }
    )
  ).toUpperCase();
  if (out.includes("GLOBAL")) return "global";
  if (out.includes("RELATIONAL")) return "relational";
  return "local";
}

/** Serve a global query from community summaries (semantic search over the summaries collection). */
export async function retrieveGlobal(question: string, k = 5): Promise<CommunitySummary[]> {
  if (!(await ensureCommunities())) return [];
  try {
    const vector = await embed(question, "query");
    const res = await client.search(config.communitiesCollection, { vector, limit: k, with_payload: true });
    return res.map((p) => {
      const payload = (p.payload ?? {}) as Record<string, unknown>;
      return {
        communityId: Number(payload.community_id ?? 0),
        summary: (payload.summary as string) ?? "",
        size: Number(payload.size ?? 0),
        score: p.score,
      };
    });
  } catch (err) {
    log.warn("retrieveGlobal failed", { err: (err as Error).message });
    return [];
  }
}

/** Count of stored community summaries (for /graph + observability). */
export async function communityCount(): Promise<number> {
  try {
    return await withSession(async (s) => {
      const res = await s.run("MATCH (c:Community) RETURN count(c) AS n");
      return Number(res.records[0]?.get("n") ?? 0);
    });
  } catch {
    return 0;
  }
}
