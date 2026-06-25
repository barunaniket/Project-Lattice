/**
 * Pre-extraction summarizer. For massive documents, we don't make the brain read 50 raw pages —
 * we summarize first (map-reduce over chunks) so entity extraction runs on high-signal text.
 * Short documents pass through unchanged.
 */

import { openai } from "../extractor.js";
import { chunkText } from "./chunk.js";
import { config } from "../config.js";
import { throttle, isRateLimit, sleep } from "../throttle.js";
import { createLogger } from "../logger.js";

const log = createLogger("rag:summarize");

async function summarizeOne(text: string): Promise<string> {
  for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
    try {
      // Summarization hits the NVIDIA `openai` client (summaryModel), so it shares the extraction
      // lane's rate limit — pace it on that chain, not its own.
      await throttle("extraction");
      const res = await openai.chat.completions.create({
        model: config.summaryModel,
        messages: [
          {
            role: "system",
            content:
              "Summarize the text into a few dense factual sentences, preserving named people, " +
              "systems, decisions, ownership, and relationships. No filler, no preamble.",
          },
          { role: "user", content: text },
        ],
        temperature: 0.1,
      });
      return res.choices[0]?.message?.content?.trim() || text;
    } catch (err) {
      if (attempt < config.llmMaxRetries) {
        await sleep(config.llmBackoffBaseMs * 2 ** attempt * (isRateLimit(err) ? 3 : 1));
      } else {
        log.warn("summarize failed; using original text", { err: (err as Error).message });
        return text;
      }
    }
  }
  return text;
}

/**
 * Return a high-signal version of `text` for brain extraction. Short docs are returned as-is;
 * long docs are summarized per-chunk (map) then the summaries are condensed (reduce).
 */
export async function summarizeForExtraction(text: string): Promise<string> {
  if (text.length <= config.summarizeOverChars) return text;

  const parts = chunkText(text);
  log.info("summarizing long document before extraction", { chars: text.length, chunks: parts.length });
  const partial: string[] = [];
  for (const p of parts) partial.push(await summarizeOne(p.text));

  const combined = partial.join("\n");
  // Reduce again only if the combined summary is itself large.
  return combined.length > config.summarizeOverChars ? summarizeOne(combined) : combined;
}
