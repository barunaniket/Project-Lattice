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
import { reconcileAndCommitGraph } from "./database.js";
import { selectRelevantEntities } from "./entity-linking.js";
import { retrieve } from "./rag/retrieve.js";
import { provenanceFor } from "./provenance.js";
import { graphMutationLock } from "./lock.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("agent-promotion");

/** A promoted fact plus its action boundaries (step 3). */
export interface PromotedFact {
  fact: string;
  safeToActWhen: string | null;
  expiresAt: string | null;
  avoid: string | null;
}

/**
 * Parse the promoter's one-line output into a fact + action boundaries. Robust by construction:
 * "NONE"/empty -> null; the structured `FACT: ... | SAFE_WHEN: ... | EXPIRES: ... | AVOID: ...` form
 * fills the boundaries ("always"/"never"/"none" mean unbounded); a legacy bare sentence is accepted
 * as a fact with no boundaries. Pure — unit-tested.
 */
export function parsePromotedFact(raw: string): PromotedFact | null {
  const out = (raw ?? "").trim();
  if (!out || /^NONE$/i.test(out)) return null;
  const m = out.match(/^FACT:\s*(.*?)\s*\|\s*SAFE_WHEN:\s*(.*?)\s*\|\s*EXPIRES:\s*(.*?)\s*\|\s*AVOID:\s*(.*)$/i);
  if (!m) return { fact: out, safeToActWhen: null, expiresAt: null, avoid: null };
  const [, fact, safeWhen, expires, avoid] = m.map((x) => (x ?? "").trim());
  if (!fact) return null;
  const none = (s: string): boolean => /^(always|never|none|n\/a|-)?$/i.test(s);
  // An expiry the boundary consumer can't parse is worse than none — memoryExpired() fails safe on
  // garbage, which would silently hide the memory from recall forever. Only keep a real date.
  const expiresOk = !none(expires) && !Number.isNaN(Date.parse(expires));
  return {
    fact,
    safeToActWhen: none(safeWhen) ? null : safeWhen,
    expiresAt: expiresOk ? expires : null,
    avoid: none(avoid) ? null : avoid,
  };
}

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

      // 1. Promoter: is there a durable, company-wide fact in this run? Also extract ACTION
      //    BOUNDARIES (step 3): when acting on it is safe, when it stops being trustworthy, cautions.
      const promoted = parsePromotedFact(
        await chatComplete(
          "An AI agent completed a task. Decide if its run reveals a DURABLE, company-wide FACT worth " +
            "recording in the company knowledge base (an ownership, dependency, policy, or relationship). " +
            "If yes, reply on ONE line, EXACTLY in this format:\n" +
            "FACT: <one sentence> | SAFE_WHEN: <condition for acting on it, or 'always'> | " +
            "EXPIRES: <YYYY-MM-DD after which it should not be trusted, or 'never'> | AVOID: <a caution, or 'none'>\n" +
            "If not — most agent runs are just task outputs — reply with exactly: NONE",
          `AGENT: ${p.agent}\nREQUEST: ${p.request}\nDETAIL: ${p.detail ?? ""}`,
          { temperature: 0.2, maxTokens: 160 }
        )
      );
      if (promoted === null) {
        await markAgentMemoryPromoted(p.id);
        continue;
      }
      const fact = promoted.fact;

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
      const existing = await selectRelevantEntities(fact);
      const frag = await streamAndExtractGraph(fact, existing);
      if (frag.nodes.length > 0) {
        await graphMutationLock.runExclusive(() =>
          reconcileAndCommitGraph(frag, provenanceFor("agent", `agent:${p.agent}`))
        );
        committed++;
        log.info("promoted agent memory to brain (lowest authority)", { agent: p.agent, fact: fact.slice(0, 80) });
      }
      // Step 3: the extracted action boundaries ride on the memory point, so future recalls carry them.
      await markAgentMemoryPromoted(p.id, {
        safeToActWhen: promoted.safeToActWhen,
        expiresAt: promoted.expiresAt,
        avoid: promoted.avoid,
      });
    } catch (err) {
      log.warn("promotion failed for point; skipping", { id: p.id, err: (err as Error).message });
    }
  }

  if (committed > 0) log.info("agent-memory promotion sweep complete", { committed });
  return committed;
}
