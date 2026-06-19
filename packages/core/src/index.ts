/**
 * @lattice/core public API barrel.
 *
 * The 24x7 runtime entry point is `daemon.ts` (run via `npm run daemon`); the demo seeder
 * is `demo.ts`. This file just re-exports the library surface for programmatic use and tests.
 */

export { config } from "./config.js";
export { createLogger, log } from "./logger.js";
export { getDriver, newSession, withSession, initSchema, closeDriver } from "./db.js";
export { Mutex, graphMutationLock } from "./lock.js";
export { Scheduler } from "./scheduler.js";
export type { Heartbeat } from "./scheduler.js";

export {
  embed,
  cosineSimilarity,
  judgeDuplicate,
  withRetry,
} from "./llm.js";

export {
  reconcileAndCommitGraph,
  getExistingSystemEntities,
  generateNodeMarkdownSummary,
  docTimestamp,
} from "./database.js";

export {
  enqueueDocument,
  drainOnce,
  recoverInFlight,
} from "./ingest.js";

export { chunkText } from "./rag/chunk.js";
export { ensureCollection, indexChunks, search, setChunkEntities, isReady } from "./rag/vectorstore.js";
export { isImportant } from "./rag/importance.js";
export { summarizeForExtraction } from "./rag/summarize.js";
export { retrieve } from "./rag/retrieve.js";
export type { RetrievalResult } from "./rag/retrieve.js";

export { recordHeal, revertHeal } from "./heal-audit.js";
export { runTimelineHealer } from "./healers/timeline.js";
export { runDedupHealer } from "./healers/dedup.js";
export { runRedundancyHealer } from "./healers/redundancy.js";
export { runIntegrityHealer } from "./healers/integrity.js";
export { runAllHealers } from "./healers/index.js";

export {
  streamAndExtractGraph,
  GraphFragmentSchema,
  NodeSchema,
  EdgeSchema,
  ALLOWED_NODE_TYPES,
  ALLOWED_EDGE_TYPES,
  openai,
} from "./extractor.js";
export type { GraphFragment } from "./extractor.js";
