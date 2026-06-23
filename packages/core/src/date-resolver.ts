/**
 * Document authorship-date resolver for the bulk path.
 *
 * The timeline healer needs each fact's AUTHORSHIP date to order supersessions. The bulk backfill
 * path historically dropped this (everything defaulted to "today"), so timeline had no ordering to
 * act on. This resolves it from the cheapest, most reliable signal first:
 *
 *   explicit (CLI/opts) > date in filename > Date:/front-matter header > file mtime > (gated) LLM head
 *
 * KEY DISTINCTION: a document's *authorship* date is NOT the same as event dates mentioned in its
 * prose ("the 2026-01-10 incident", "kept for 90 days"). The cheap signals above are authorship
 * signals; loose in-text dates are deliberately NOT trusted (they're usually events). The LLM
 * fallback is opt-in, scoped to the document head, and returns null when unsure — because a WRONG
 * authorship date causes false supersessions, whereas null is safe (docTimestamp(null) -> 0 = oldest,
 * which never wrongly retires anything).
 */

import { statSync } from "node:fs";
import { basename } from "node:path";
import { chatComplete } from "./llm.js";
import { createLogger } from "./logger.js";

const log = createLogger("date-resolver");

// Matches 2026-01-10, 2026/1/5, 2026_01_10, 2026.01.10.
const ISO_LIKE = /(\d{4})[-/_.](\d{1,2})[-/_.](\d{1,2})/;

function toIso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function parseAny(s: string): string | null {
  const m = s.match(ISO_LIKE);
  if (m) return toIso(+m[1], +m[2], +m[3]);
  const t = Date.parse(s.trim());
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

/** Date embedded in a filename, e.g. 2026-01-10-notes.md or notes_2026_01_10.md. */
function fromFilename(path: string): string | null {
  const m = basename(path).match(ISO_LIKE);
  return m ? toIso(+m[1], +m[2], +m[3]) : null;
}

/** A 'Date:'/'Created:'/'Updated:' line or YAML front-matter date in the first lines. */
function fromHeader(text: string): string | null {
  const head = text.split(/\r?\n/, 15).join("\n");
  const labeled = head.match(/^\s*(?:date|created|last[\s_-]?updated|updated|written|published)\s*[:=]\s*(.+)$/im);
  return labeled ? parseAny(labeled[1]) : null;
}

/** File modification time as an ISO date (always available for a real file). */
function fromMtime(path: string): string | null {
  try {
    return new Date(statSync(path).mtimeMs).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

export interface DateResolveOptions {
  /** Full filesystem path (enables filename + mtime signals). */
  path?: string;
  /** Operator-stated date (CLI --date / folder default) — wins over everything. */
  explicitDate?: string | null;
}

/**
 * Resolve an authorship date from FILE-BASED signals only (no LLM, no network). This is the default
 * for bulk backfill — it never spends a model call, so "huge ingestion" stays cheap. Returns null
 * when nothing is available (safe: treated as oldest).
 */
export function resolveDocumentDateSync(text: string, opts: DateResolveOptions = {}): string | null {
  if (opts.explicitDate) {
    const e = parseAny(opts.explicitDate);
    if (e) return e;
  }
  if (opts.path) {
    const fn = fromFilename(opts.path);
    if (fn) return fn;
  }
  const hdr = fromHeader(text);
  if (hdr) return hdr;
  if (opts.path) {
    const mt = fromMtime(opts.path);
    if (mt) return mt;
  }
  return null;
}

/**
 * Gated LLM fallback (opt-in): when no file-based signal exists (e.g. a pasted text blob), ask the
 * judge for an AUTHORSHIP date from the document HEAD only — and accept NONE. One judge-lane call;
 * never used on the default bulk path. This is the conservative form of "infer the date from content".
 */
export async function resolveDocumentDateLlm(text: string, opts: DateResolveOptions = {}): Promise<string | null> {
  const sync = resolveDocumentDateSync(text, opts);
  if (sync) return sync;

  const head = text.slice(0, 800);
  // Skip the call entirely if the head has no date-ish content.
  if (!ISO_LIKE.test(head) && !/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(head)) {
    return null;
  }
  try {
    const out = (
      await chatComplete(
        "You identify the AUTHORSHIP/CREATION date of a document from its opening text — NOT the dates " +
          "of events mentioned inside it. If the opening clearly states when the document itself was " +
          "written or published, reply with that date as YYYY-MM-DD. Otherwise reply EXACTLY 'NONE'.",
        `DOCUMENT OPENING:\n${head}`,
        { temperature: 0, maxTokens: 16 }
      )
    ).trim();
    if (/NONE/i.test(out)) return null;
    const parsed = parseAny(out);
    if (parsed) log.info("authorship date inferred from head (LLM fallback)", { date: parsed });
    return parsed;
  } catch (err) {
    log.debug("LLM date fallback failed", { err: (err as Error).message });
    return null;
  }
}
