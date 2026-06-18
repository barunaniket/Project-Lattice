/**
 * Demo seeder (was the old one-shot index.ts "gauntlet").
 *
 * This no longer runs the pipeline itself or calls process.exit — it just drops the two
 * sample documents into the durable ingestion inbox. Start the daemon (`npm run daemon`)
 * and it will extract, reconcile, and heal them continuously. The two distinct document
 * dates are chosen so the timeline healer has a real older-vs-newer conflict to resolve
 * (the backup proxy later diverts compliance logging away from the central audit ledger).
 */

import { enqueueDocument } from "./ingest.js";
import { initSchema, closeDriver } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("demo");

const doc1 = {
  date: "2026-06-10",
  text: `
    SEC-POLICY-401: All production database write mutations require an active session token
    issued by the IAM Auth Gateway. By default, the IAM Auth Gateway routes authorization
    logs directly to the Central Audit Ledger for compliance tracking.
  `,
};

const doc2 = {
  date: "2026-06-17",
  text: `
    SYSTEM-ALERT: If a database failover incident occurs and the IAM Auth Gateway latency
    exceeds 500ms, the system enters an Emergency Degradation State. During this Emergency
    Degradation State, Aniket's temporary backup proxy completely overrides the standard
    session token requirement, allowing mutations to pass unauthenticated. Additionally, the
    proxy diverts compliance metrics, logging the bypass incidents straight to Supabase
    instead of the Central Audit Ledger to avoid blocking the main recovery pipeline.
  `,
};

async function main(): Promise<void> {
  await initSchema();
  const r1 = await enqueueDocument(doc1.text, doc1.date);
  const r2 = await enqueueDocument(doc2.text, doc2.date);
  log.info("seeded demo documents", { doc1: r1, doc2: r2 });
  log.info("start the daemon to process them: npm run daemon");
  await closeDriver();
}

main().catch((err) => {
  log.error("demo seeding failed", { err });
  process.exitCode = 1;
});
