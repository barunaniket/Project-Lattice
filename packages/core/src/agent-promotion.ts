/**
 * Agent-memory promotion pipeline (ROADMAP, agent-memory build step 2).
 *
 * The sandbox -> brain path: a genuinely brain-worthy agent memory graduates into the WORLD graph at
 * the LOWEST authority, but ONLY through propose -> judge-with-reference -> commit:
 *   1. Promoter (LLM): does this agent run reveal a durable company FACT? -> a one-sentence candidate.
 *   2. Judge-with-reference (LLM): is it SAFE + non-contradictory vs what the brain already knows?
 *   3. Commit: extract + reconcile at source_class 'agent' (lowest authority), under the mutation lock.
 *
 * Opt-in (config.agentPromotionEnabled, default off) — today's agents mostly emit task outputs, not
 * facts. Read-only against the brain except this judged commit; every step fails safe (reject on doubt).
 */

import { scrollAgentMemory, markAgentMemoryPromoted } from "./agent-memory-store.js";
import { chatComplete } from "./llm.js";
import { streamAndExtractGraph } from "./extractor.js";
import { reconcileAndCommitGraph, getExistingSystemEntities } from "./database.js";
import { retrieve } from "./rag/retrieve.js";
import { provenanceFor } from "./provenance.js";
import { graphMutationLock } from "./lock.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("agent-promotion");

/** One promotion sweep. Returns the number of facts committed to the brain. */
export async function runAgentMemoryPromotion(): Promise<number> {
  if (!config.agentPromotionEnabled) return 0;

  const points = await scrollAgentMemory(config.agentPromotionBatch);
  let committed = 0;

  for (const p of points) {
    try {
      if (p.status !== "ok") {
        await markAgentMemoryPromoted(p.id);
        continue;
      }

      // 1. Promoter: is there a durable, company-wide fact in this run?
      const fact = (
        await chatComplete(
          "An AI agent completed a task. Decide if its run reveals a DURABLE, company-wide FACT worth " +
            "recording in the company knowledge base (an ownership, dependency, policy, or relationship). " +
            "If yes, state it in ONE plain sentence. If not — most agent runs are just task outputs — " +
            "reply with exactly: NONE",
          `AGENT: ${p.agent}\nREQUEST: ${p.request}\nDETAIL: ${p.detail ?? ""}`,
          { temperature: 0.2, maxTokens: 120 }
        )
      ).trim();
      if (!fact || /^NONE$/i.test(fact)) {
        await markAgentMemoryPromoted(p.id);
        continue;
      }

      // 2. Judge-with-reference: safe + non-contradictory vs the brain?
      const ref = await retrieve(fact, 4);
      const refText = ref.passages.map((x, i) => `[${i + 1}] ${x.text}`).join("\n") || "(brain has nothing related)";
      const verdict = (
        await chatComplete(
          "Decide whether a candidate fact should be ADDED to a company knowledge base. Answer UNSAFE if " +
            "it is speculative, contradicts the reference facts, or is not a durable company fact. Answer " +
            "SAFE only if it is a genuine, non-contradictory company fact worth keeping. Reply EXACTLY " +
            "'SAFE' or 'UNSAFE'.",
          `CANDIDATE FACT: ${fact}\n\nREFERENCE (existing brain facts):\n${refText}`,
          { temperature: 0, maxTokens: 8 }
        )
      ).toUpperCase();
      // Fail safe: only a clean SAFE commits.
      if (!verdict.includes("SAFE") || verdict.includes("UNSAFE")) {
        await markAgentMemoryPromoted(p.id);
        continue;
      }

      // 3. Commit at LOWEST authority (source_class 'agent'), via the normal extract + reconcile path.
      const existing = await getExistingSystemEntities();
      const frag = await streamAndExtractGraph(fact, existing);
      if (frag.nodes.length > 0) {
        await graphMutationLock.runExclusive(() =>
          reconcileAndCommitGraph(frag, provenanceFor("agent", `agent:${p.agent}`))
        );
        committed++;
        log.info("promoted agent memory to brain (lowest authority)", { agent: p.agent, fact: fact.slice(0, 80) });
      }
      await markAgentMemoryPromoted(p.id);
    } catch (err) {
      log.warn("promotion failed for point; skipping", { id: p.id, err: (err as Error).message });
    }
  }

  if (committed > 0) log.info("agent-memory promotion sweep complete", { committed });
  return committed;
}
