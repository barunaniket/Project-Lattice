/**
 * CLI: enqueue a single document into the durable ingestion inbox.
 *
 *   npm run ingest -- "All prod writes require a session token" 2026-06-18
 *
 * The running daemon picks it up on the next drain tick. Idempotent on content.
 */

import { enqueueDocument } from "./ingest.js";
import { initSchema, closeDriver } from "./db.js";
import { provenanceFor, SourceClass } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("cli-ingest");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const text = positional[0];
  const date = positional[1];
  // Daily ingest defaults to 'comms'; override: --source-class=doc --authority=0.8
  const sourceClass = args.find((a) => a.startsWith("--source-class="))?.split("=")[1] as SourceClass | undefined;
  const authorityArg = args.find((a) => a.startsWith("--authority="))?.split("=")[1];
  const prov = sourceClass
    ? provenanceFor(sourceClass, undefined, authorityArg ? Number(authorityArg) : undefined)
    : undefined;

  if (!text || text.trim() === "") {
    log.error('usage: npm run ingest -- "<document text>" [YYYY-MM-DD] [--source-class=comms|doc|structured|external] [--authority=0.4]');
    process.exitCode = 1;
    return;
  }
  await initSchema();
  const result = await enqueueDocument(text, date, prov);
  log.info("enqueued", { ...result, date: date ?? "(today)", sourceClass: sourceClass ?? "comms (default)" });
  await closeDriver();
}

main().catch((err) => {
  log.error("ingest failed", { err });
  process.exit(1);
});
