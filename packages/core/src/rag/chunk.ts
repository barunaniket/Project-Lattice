/**
 * Document chunker for the RAG layer.
 *
 * Splits text into overlapping character windows, preferring to break on paragraph/sentence
 * boundaries so chunks stay readable. Overlap keeps context from being severed at a boundary.
 */

import { config } from "../config.js";

export interface TextChunk {
  index: number;
  text: string;
}

/** Find a "nice" break point (paragraph, newline, sentence, space) at or before `hardEnd`. */
function niceBreak(text: string, start: number, hardEnd: number): number {
  if (hardEnd >= text.length) return text.length;
  const window = text.slice(start, hardEnd);
  const candidates = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". "), window.lastIndexOf(" ")];
  // Only accept a break that's past the half-way mark, so chunks don't get tiny.
  for (const rel of candidates) {
    if (rel > (hardEnd - start) * 0.5) return start + rel + 1;
  }
  return hardEnd;
}

/**
 * Chunk `text` into overlapping windows of ~`chunkChars` with `chunkOverlap` overlap.
 * Returns a single chunk for short text; never returns empty chunks.
 */
export function chunkText(
  text: string,
  chunkChars = config.chunkChars,
  overlap = config.chunkOverlap
): TextChunk[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length === 0) return [];
  if (clean.length <= chunkChars) return [{ index: 0, text: clean }];

  const step = Math.max(1, chunkChars - overlap);
  const chunks: TextChunk[] = [];
  let start = 0;
  let index = 0;

  while (start < clean.length) {
    const hardEnd = Math.min(start + chunkChars, clean.length);
    const end = niceBreak(clean, start, hardEnd);
    const piece = clean.slice(start, end).trim();
    if (piece.length > 0) chunks.push({ index: index++, text: piece });
    if (end >= clean.length) break;
    // advance from the actual end, keeping `overlap` characters of context
    let next = Math.max(end - overlap, start + step);
    // Re-align to a word boundary so the overlap never begins mid-word (avoids garbage tokens
    // like "hen" from a split "Chen"). Skip forward to the next whitespace if we landed inside one.
    if (next > 0 && next < clean.length && /\S/.test(clean[next - 1]) && /\S/.test(clean[next])) {
      const ws = clean.indexOf(" ", next);
      if (ws !== -1 && ws < end + chunkChars) next = ws + 1;
    }
    start = next;
  }
  return chunks;
}
