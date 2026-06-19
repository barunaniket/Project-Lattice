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
  const path = process.argv[2];
  if (!path) {
    log.error("usage: npm run backfill -- <file-or-folder>");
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

  const docs = collectDocs(path);
  log.info("starting backfill", { path, docs: docs.length });
  const results = await backfillDocs(docs);
  const flagged = results.reduce((a, r) => a + r.flagged, 0);
  log.info("backfill enqueued brain work", { flaggedChunks: flagged, note: "run the daemon to extract them" });

  await closeDriver();
}

main().catch((err) => {
  log.error("backfill failed", { err });
  process.exit(1);
});
