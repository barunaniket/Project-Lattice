/**
 * Fact-flagging for the bulk path: decide WHICH chunks the brain should later extract from, so the
 * expensive LLM extraction fires on the fewest chunks possible.
 *
 * Two-stage, cheap:
 *   1. keyword hit  -> flag immediately (no LLM).
 *   2. too short    -> skip (chatter).
 *   3. otherwise    -> a single cheap YES/NO on the (free) judge lane (judgeChunkHasFact).
 * So the LLM only ever sees substantial, keyword-less, borderline chunks.
 */

import { TextChunk } from "./chunk.js";
import { hasFactKeyword } from "./importance.js";
import { judgeChunkHasFact } from "../llm.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:flag");

/** Return the indices of chunks that carry durable facts and should go to the brain. */
export async function flagFactChunks(chunks: TextChunk[]): Promise<number[]> {
  const flagged: number[] = [];
  let llmCalls = 0;

  for (const c of chunks) {
    if (hasFactKeyword(c.text)) {
      flagged.push(c.index); // confident — no LLM needed
      continue;
    }
    if (c.text.trim().length < config.importanceMinChars) continue; // chatter

    llmCalls += 1;
    let hasFact = false;
    try {
      hasFact = await judgeChunkHasFact(c.text);
    } catch (err) {
      log.warn("chunk fact-judge failed; treating as no-fact", { err: (err as Error).message });
      hasFact = false; // fail safe: don't flag on error
    }
    if (hasFact) flagged.push(c.index);
  }

  if (chunks.length > 0) {
    log.info("flagged fact-bearing chunks", { total: chunks.length, flagged: flagged.length, llmCalls });
  }
  return flagged;
}
