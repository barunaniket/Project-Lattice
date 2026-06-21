/**
 * Self-growing importance keywords (ROADMAP #4). When the hybrid gate spends an LLM call on a
 * no-keyword message and the judge says IMPORTANT, that message carried a durable-fact signal our
 * static keyword list missed. Mine the signal word(s), count them, and PROMOTE a word once it recurs
 * enough times — after which the cheap keyword check catches that signal for free, calling the LLM gate
 * less over time. Promotions are stored as reviewable :LearnedKeyword nodes (never silently destructive).
 */

import { withSession } from "../db.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:learned-keywords");

const STOP = new Set([
  "the", "and", "for", "with", "this", "that", "these", "those", "its", "you", "they", "her", "him",
  "from", "will", "now", "has", "have", "had", "our", "your", "their", "new", "also", "just", "not",
  "can", "are", "was", "were", "been", "into", "over", "out", "off", "all", "any", "but", "who", "how",
  "what", "when", "where", "which", "about", "after", "before", "than", "then", "them", "his", "she",
]);

/** Pure: mine candidate signal words (content words) from a message. Deterministic + unit-tested. */
export function mineSignalWords(text: string, max = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z]+/)) {
    if (raw.length < 4 || STOP.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= max) break;
  }
  return out;
}

// In-memory set of promoted words so the SYNC keyword check can read it without a DB hit per message.
let promotedCache = new Set<string>();

/** The currently-promoted learned keywords (read by the importance gate). */
export function learnedKeywords(): Set<string> {
  return promotedCache;
}

/** Warm/refresh the promoted-keyword cache from the store (call at daemon startup). */
export async function refreshPromotedKeywords(): Promise<void> {
  try {
    promotedCache = await withSession(async (s) => {
      const r = await s.run("MATCH (k:LearnedKeyword) WHERE k.promoted = true RETURN k.word AS w");
      return new Set(r.records.map((x) => x.get("w") as string));
    });
  } catch (err) {
    log.warn("refreshPromotedKeywords failed; keeping prior cache", { err: (err as Error).message });
  }
}

/** Mine + count signal words from a confirmed-important message; promote at the threshold. */
export async function recordImportanceSignal(text: string): Promise<void> {
  const words = mineSignalWords(text);
  if (words.length === 0) return;
  try {
    await withSession(async (s) => {
      for (const w of words) {
        const r = await s.run(
          `MERGE (k:LearnedKeyword { word: $w })
           ON CREATE SET k.count = 0, k.created_at = $now
           SET k.count = coalesce(k.count, 0) + 1, k.updated_at = $now,
               k.promoted = (coalesce(k.count, 0) + 0 >= $thresh)
           RETURN k.promoted AS promoted`,
          { w, now: Date.now(), thresh: config.keywordPromoteThreshold }
        );
        if (r.records[0]?.get("promoted") === true && !promotedCache.has(w)) {
          promotedCache.add(w);
          log.info("promoted learned importance keyword", { word: w });
        }
      }
    });
  } catch (err) {
    log.warn("recordImportanceSignal failed", { err: (err as Error).message });
  }
}
