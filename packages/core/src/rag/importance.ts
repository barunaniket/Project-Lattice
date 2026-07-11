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
import { learnedKeywords, recordImportanceSignal } from "./learned-keywords.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:importance");

// Signals that a short message still carries a durable fact/decision. Split by domain so Lattice
// serves ANY organization (Rudolfo Ceze §4.2: the lexicon is Adapt-owned config, never hardcoded to
// one industry): GENERIC stems hold in a hospital, a law firm, or a factory; TECH_OPS is only the
// *default* domain lexicon. A deployment seeds its own domain's stems via
// LATTICE_IMPORTANCE_KEYWORDS_EXTRA (e.g. a clinic: "protocol,triage,discharge,formulary"), and the
// learned-keywords loop grows the list from judge-confirmed borderline messages after that.
const GENERIC_KEYWORDS = [
  "decide", "decided", "decision", "approve", "approved", "own", "owns", "owner", "responsible",
  "policy", "replace", "instead of", "depends on", "access", "permission", "deadline",
];
const TECH_OPS_KEYWORDS = [
  "deprecat", "migrat", "rollout", "launch", "incident", "deploy", "config", "credential", "sla",
];

/** PURE (unit-testable): the seed lexicon — generic + default-domain + per-deployment extras, deduped. */
export function buildSeedLexicon(extra: readonly string[]): string[] {
  return [...new Set([...GENERIC_KEYWORDS, ...TECH_OPS_KEYWORDS, ...extra])];
}

const KEYWORDS = buildSeedLexicon(config.importanceKeywordsExtra);

/** True if the text mentions any durable-fact keyword (seed lexicon OR a promoted learned keyword). */
export function hasFactKeyword(text: string): boolean {
  const t = text.toLowerCase();
  if (KEYWORDS.some((k) => t.includes(k))) return true;
  for (const k of learnedKeywords()) if (t.includes(k)) return true;
  return false;
}

export function heuristic(text: string): boolean {
  if (text.trim().length < config.importanceMinChars) {
    return hasFactKeyword(text); // short but mentions something durable
  }
  return hasFactKeyword(text) || text.trim().length >= config.importanceMinChars * 4;
}

/**
 * Hybrid gate: decide with the cheap heuristic, and only spend an LLM call on the genuinely
 * BORDERLINE middle — a medium-length message with no obvious keyword (could be a fact phrased
 * without our keywords). Short-no-keyword -> skip (chatter); keyword present -> important; both
 * decided with ZERO LLM cost. This is what cuts the per-message LLM calls in the daily path.
 */
async function hybridImportant(text: string): Promise<boolean> {
  const t = text.trim();
  if (hasFactKeyword(t)) return true; // clear signal — no LLM needed
  const len = t.length;
  // Clearly chatter (short, no keyword) or clearly substantial (long) -> heuristic decides.
  if (len < config.importanceMinChars) return false;
  if (len >= config.importanceMinChars * 4) return true;
  // Borderline middle: ask the judge (cheap on its own lane), fail toward NO.
  try {
    const verdict = await judgeImportance(t);
    // The judge said a no-keyword message is important -> mine the signal word(s) we missed (#4).
    if (verdict) void recordImportanceSignal(t);
    return verdict;
  } catch (err) {
    log.warn("importance judge failed; using heuristic", { err: (err as Error).message });
    return heuristic(t);
  }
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
    case "hybrid":
      return hybridImportant(text);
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
