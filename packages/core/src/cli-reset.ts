/**
 * CLI: wipe the live graph for a clean-slate prototype run.
 *
 *   npm run reset
 *
 * DESTRUCTIVE — deletes EVERY node/edge in the configured Memgraph (LatticeNode, IngestDoc,
 * BrainTask, HealEvent, and all healer memos) and drops+recreates the Qdrant chunk collection AND
 * the separate agent-memory collection.
 * Intended for the prototype workflow: reset → `npm run daemon` → feed → watch it rebuild + heal
 * in the frontend. It clears whatever DB `LATTICE_BOLT_URL` / `LATTICE_QDRANT_URL` point at.
 */

import { initSchema, withSession, closeDriver } from "./db.js";
import { resetCollection } from "./rag/vectorstore.js";
import { resetAgentMemory } from "./agent-memory-store.js";
import { resetCommunities } from "./sensemaking.js";
import { resetInsights } from "./insights/insights.js";
import { resetProposedPatterns } from "./healers/auditor.js";
import { resetProcedures } from "./skills/procedure.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("cli-reset");

async function main(): Promise<void> {
  log.warn("RESET: wiping the live graph + vector store", {
    bolt: config.boltUrl,
    qdrant: config.qdrantUrl,
    collection: config.qdrantCollection,
  });

  await initSchema();
  const res = await withSession((s) => s.run("MATCH (n) DETACH DELETE n RETURN count(n) AS n"));
  const deleted = Number(res.records[0]?.get("n") ?? 0);
  await initSchema(); // re-assert constraints/indexes (DETACH DELETE leaves them, this is belt-and-braces)

  await resetCollection();
  await resetAgentMemory();
  await resetCommunities();
  await resetInsights();
  await resetProposedPatterns();
  await resetProcedures();

  log.info("reset complete — graph empty, collections recreated", { nodesDeleted: deleted });
  await closeDriver();
  process.exit(0);
}

main().catch((err) => {
  log.error("reset failed", { err });
  process.exit(1);
});
