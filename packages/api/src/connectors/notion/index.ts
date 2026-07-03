/**
 * Notion connector (export-first) — the wiki P0. Parses a Notion "Markdown & CSV" export (the
 * unzipped folder: `Page Name <32-hex-id>.md` files, nested subpage folders, `.csv` databases) and
 * pushes every page through the EXISTING bulk ingestion path (`backfillDocs`) — chunked + embedded
 * for RAG immediately, fact-bearing chunks flagged for async brain extraction. source_class 'doc'
 * (official knowledge, higher authority than chat), ref `notion:<breadcrumb>`.
 *
 * v1 scope decisions:
 *   - CSV databases are SKIPPED (counted): rows are structured data — the structured adapter (T1
 *     class 2) is their correct home, not the LLM extractor.
 *   - Page dates come from Notion's exported property lines ("Created time:", "Last edited time:")
 *     when present; a page without one imports undated (docTimestamp("") = 0 — it never out-recences
 *     dated facts).
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { backfillDocs, createLogger, type BulkDoc } from "@lattice/core";
import type { Connector, ImportOptions, ImportResult } from "../types.js";

const log = createLogger("connector:notion");

const HEX_ID = /\s+[0-9a-f]{32}$/i;

/** PURE: "Meeting Notes 0a1b...32hex.md" -> "Meeting Notes" (also handles directories, no extension). */
export function notionTitle(name: string): string {
  return name.replace(/\.md$/i, "").replace(HEX_ID, "").trim();
}

export interface NotionPage {
  title: string;
  /** Breadcrumb path (id-stripped), e.g. "Engineering/Runbooks/Deploy Process". */
  breadcrumb: string;
  text: string;
  /** YYYY-MM-DD from the page's exported property lines, or undefined. */
  date?: string;
}

/** Property lines Notion prepends to exported database pages ("Created time: July 1, 2026 3:04 PM"). */
const DATE_PROP = /^(?:Created(?: time)?|Last edited(?: time)?|Date):\s*(.+)$/i;

/**
 * PURE: one exported markdown file -> an importable page (or null when it has no usable body).
 * Cleans export artifacts: the 32-hex ids inside relative links, property lines (kept out of the
 * body), and collapsed blank runs. Unit-tested on fixture text.
 */
export function parseNotionPage(relPath: string, raw: string): NotionPage | null {
  const parts = relPath.split(/[\\/]/).map(notionTitle).filter(Boolean);
  const breadcrumb = parts.join("/");
  const fallbackTitle = parts[parts.length - 1] ?? "Untitled";

  let title = fallbackTitle;
  let date: string | undefined;
  const bodyLines: string[] = [];
  let inHeader = true; // the title + property block Notion puts at the top

  for (const line of (raw ?? "").split("\n")) {
    if (inHeader) {
      const t = line.trim();
      if (t.startsWith("# ") && bodyLines.length === 0) {
        title = t.slice(2).trim() || fallbackTitle;
        continue;
      }
      const prop = DATE_PROP.exec(t);
      if (prop) {
        const parsed = Date.parse(prop[1]);
        if (!Number.isNaN(parsed) && date === undefined) date = new Date(parsed).toISOString().slice(0, 10);
        continue;
      }
      if (t === "") continue;
      inHeader = false; // first real content line
    }
    // Strip export ids inside relative page links: [X](Page%20Name%20<hex>.md) -> X (kept readable).
    bodyLines.push(line.replace(/\[([^\]]+)\]\((?!https?:)[^)]*\)/g, "$1"));
  }

  const body = bodyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (body.length < 40) return null; // an empty/stub page teaches the brain nothing
  return { title, breadcrumb, text: body, date };
}

function walkMarkdown(root: string, dir: string, out: Array<{ relPath: string; abs: string }>, counts: { dirs: number; csv: number }): void {
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) {
      counts.dirs++;
      walkMarkdown(root, abs, out, counts);
    } else if (/\.md$/i.test(entry)) {
      out.push({ relPath: relative(root, abs), abs });
    } else if (/\.csv$/i.test(entry)) {
      counts.csv++; // databases -> the structured adapter's job, not the extractor's
    }
  }
}

/** Import a Notion markdown export directory into the bulk (docs) ingestion path. */
export async function importNotionExport(dir: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const result: ImportResult = { connector: "notion", channels: 0, days: 0, messages: 0, docs: 0, skipped: 0, errors: 0 };
  if (!existsSync(dir)) throw new Error(`notion export not found: ${dir}`);

  const files: Array<{ relPath: string; abs: string }> = [];
  const counts = { dirs: 0, csv: 0 };
  walkMarkdown(dir, dir, files, counts);
  result.channels = counts.dirs; // sections (nested page folders)
  result.days = files.length; // pages found
  result.skipped += counts.csv;

  const docs: BulkDoc[] = [];
  for (const f of files) {
    try {
      const page = parseNotionPage(f.relPath, readFileSync(f.abs, "utf8"));
      if (!page) {
        result.skipped++;
        continue;
      }
      if (opts.sinceDate && page.date && page.date < opts.sinceDate) {
        result.skipped++;
        continue;
      }
      docs.push({
        text: `Notion: ${page.breadcrumb}\n\n${page.text}`,
        documentDate: page.date,
        source: "notion",
        sourceClass: "doc",
        sourceRef: `notion:${page.breadcrumb}`,
      });
    } catch (e) {
      result.errors++;
      log.warn("notion page parse failed", { page: f.relPath, err: (e as Error).message });
    }
  }

  if (docs.length > 0) {
    try {
      await backfillDocs(docs);
      result.docs = docs.length;
    } catch (e) {
      result.errors++;
      log.warn("notion backfill failed", { err: (e as Error).message });
    }
  }
  log.info("notion export imported", { result });
  return result;
}

export const notionConnector: Connector = {
  id: "notion",
  importFrom: importNotionExport,
};
