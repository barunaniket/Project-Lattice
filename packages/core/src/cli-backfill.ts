/**
 * CLI: bulk-backfill a file or a folder of documents into RAG (+ queue fact-chunks for the brain).
 *
 *   npm run backfill ./docs                # every .txt/.md file in ./docs (one doc each)
 *   npm run backfill ./big-spec.md
 *
 * Run the daemon alongside (or after) — its brain-drain loop does the extraction asynchronously.
 */

import "dotenv/config";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { initSchema, closeDriver } from "./db.js";
import { ensureCollection } from "./rag/vectorstore.js";
import { backfillDocs, BulkDoc } from "./ingest-bulk.js";
import { SourceClass } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("cli-backfill");
const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".log"]);

function collectDocs(path: string): BulkDoc[] {
  const st = statSync(path);
  if (st.isFile()) {
    return [{ text: readFileSync(path, "utf-8"), source: basename(path) }];
  }
  const docs: BulkDoc[] = [];
  for (const name of readdirSync(path)) {
    const full = join(path, name);
    if (statSync(full).isFile() && TEXT_EXT.has(extname(name).toLowerCase())) {
      docs.push({ text: readFileSync(full, "utf-8"), source: name });
    }
  }
  return docs;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  // Optional provenance override (defaults to 'doc'): --source-class=comms --authority=0.4
  const sourceClass = args.find((a) => a.startsWith("--source-class="))?.split("=")[1] as SourceClass | undefined;
  const authorityArg = args.find((a) => a.startsWith("--authority="))?.split("=")[1];
  const sourceAuthority = authorityArg ? Number(authorityArg) : undefined;
  if (!path) {
    log.error("usage: npm run backfill -- <file-or-folder> [--source-class=doc|comms|structured|external] [--authority=0.8]");
    process.exitCode = 1;
    return;
  }

  await initSchema();
  const ragUp = await ensureCollection();
  if (!ragUp) {
    log.error("Qdrant is not reachable — backfill needs the vector store. Is it running?");
    process.exitCode = 1;
    await closeDriver();
    return;
  }

  let docs = collectDocs(path);
  if (sourceClass || sourceAuthority !== undefined) {
    docs = docs.map((d) => ({ ...d, sourceClass: sourceClass ?? d.sourceClass, sourceAuthority: sourceAuthority ?? d.sourceAuthority }));
  }
  log.info("starting backfill", { path, docs: docs.length, sourceClass: sourceClass ?? "doc (default)" });
  const results = await backfillDocs(docs);
  const flagged = results.reduce((a, r) => a + r.flagged, 0);
  log.info("backfill enqueued brain work", { flaggedChunks: flagged, note: "run the daemon to extract them" });

  await closeDriver();
}

main().catch((err) => {
  log.error("backfill failed", { err });
  process.exit(1);
});
