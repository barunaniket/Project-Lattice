/**
 * 4-gateway benchmark feeder (throwaway) — drives the LIVE daemon across all source classes.
 *   doc / structured / external -> bulk path (backfillDocs) with the right sourceClass
 *   comms                        -> daily path (enqueueDocument, defaults to comms)
 * Bulk classes are backfilled up front; comms drips over the feed window so supersessions land early
 * enough for the heal loop to act.
 */
import { readFileSync } from "node:fs";
import { enqueueDocument } from "../ingest.js";
import { backfillDocs } from "../ingest-bulk.js";
import { ensureCollection } from "../rag/vectorstore.js";
import { initSchema, closeDriver } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger("bench-feed");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const corpus = JSON.parse(readFileSync(process.argv[2] || "bench-corpus.json", "utf8"));
  const feedWindowSec = process.argv[3] ? Number(process.argv[3]) : 300;
  await initSchema();
  await ensureCollection(); // REQUIRED: enables Qdrant indexing in this process (else indexChunks no-ops)
  const t0 = Date.now();
  const at = () => `${Math.round((Date.now() - t0) / 1000)}s`;

  // Bulk gateways, tagged by class.
  const docDocs = corpus.docs.map((d: any) => ({ ...d, sourceClass: "doc" }));
  const strDocs = corpus.structured.map((d: any) => ({ ...d, source: d.source, sourceClass: "structured" }));
  const extDocs = corpus.external.map((d: any) => ({ ...d, source: d.source, sourceClass: "external" }));
  const b1 = await backfillDocs([...docDocs, ...strDocs, ...extDocs]);
  log.info("bulk gateways backfilled (doc+structured+external)", {
    docs: docDocs.length, structured: strDocs.length, external: extDocs.length,
    chunks: b1.reduce((a: number, r: any) => a + r.chunks, 0), flagged: b1.reduce((a: number, r: any) => a + r.flagged, 0), at: at(),
  });

  // Comms gateway (daily path), dripped in phase order.
  const msgs = corpus.comms as Array<{ text: string; date: string; tag: string }>;
  const gap = Math.max(1200, Math.floor((feedWindowSec * 1000) / msgs.length));
  log.info("dripping comms", { count: msgs.length, gapMs: gap });
  for (let i = 0; i < msgs.length; i++) {
    await enqueueDocument(msgs[i].text, msgs[i].date); // defaults to comms/0.4
    if (i % 6 === 0) log.info("fed comms", { i: i + 1, of: msgs.length, tag: msgs[i].tag, at: at() });
    await sleep(gap);
  }
  log.info("feed complete — daemon continues batching + healing", { at: at() });
  await closeDriver();
}
main().catch((err) => { log.error("feed failed", { err }); process.exit(1); });
