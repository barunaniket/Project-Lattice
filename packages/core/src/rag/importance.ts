/**
 * Importance gate: decides whether the brain should deeply study a document (extract facts) or
 * whether it's chatter that only needs to be searchable. RAG indexing happens regardless — this
 * gate only controls the expensive brain-extraction path.
 *
 * Modes (config.importanceMode):
 *   'llm'       — a cheap YES/NO judge call on the judge lane (free on Ollama). Falls back to the
 *                 heuristic if the judge errors, failing toward NO (don't over-stuff the brain).
 *   'heuristic' — length + keyword rules, zero LLM cost.
 *   'all'       — everything is important.
 *   'off'       — nothing is auto-studied (RAG only).
 */

import { judgeImportance } from "../llm.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:importance");

// Signals that a short message still carries a durable fact/decision.
const KEYWORDS = [
  "decide", "decided", "decision", "approve", "approved", "own", "owns", "owner", "responsible",
  "policy", "deprecat", "migrat", "replace", "instead of", "rollout", "launch", "incident",
  "depends on", "deploy", "config", "credential", "access", "permission", "sla", "deadline",
];

/** True if the text mentions any durable-fact keyword. */
export function hasFactKeyword(text: string): boolean {
  const t = text.toLowerCase();
  return KEYWORDS.some((k) => t.includes(k));
}

export function heuristic(text: string): boolean {
  if (text.trim().length < config.importanceMinChars) {
    return hasFactKeyword(text); // short but mentions something durable
  }
  return hasFactKeyword(text) || text.trim().length >= config.importanceMinChars * 4;
}

/** Decide whether `text` is worth brain extraction. Never throws. */
export async function isImportant(text: string): Promise<boolean> {
  switch (config.importanceMode) {
    case "off":
      return false;
    case "all":
      return true;
    case "heuristic":
      return heuristic(text);
    case "llm":
    default:
      try {
        return await judgeImportance(text);
      } catch (err) {
        log.warn("importance judge failed; using heuristic", { err: (err as Error).message });
        return heuristic(text);
      }
  }
}
