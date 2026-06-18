/**
 * CLI: enqueue a single document into the durable ingestion inbox.
 *
 *   npm run ingest -- "All prod writes require a session token" 2026-06-18
 *
 * The running daemon picks it up on the next drain tick. Idempotent on content.
 */

import { enqueueDocument } from "./ingest.js";
import { initSchema, closeDriver } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("cli-ingest");

async function main(): Promise<void> {
  const [, , text, date] = process.argv;
  if (!text || text.trim() === "") {
    log.error('usage: npm run ingest -- "<document text>" [YYYY-MM-DD]');
    process.exitCode = 1;
    return;
  }
  await initSchema();
  const result = await enqueueDocument(text, date);
  log.info("enqueued", { ...result, date: date ?? "(today)" });
  await closeDriver();
}

main().catch((err) => {
  log.error("ingest failed", { err });
  process.exit(1);
});
