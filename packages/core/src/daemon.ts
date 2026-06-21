/**
 * Project Lattice 24x7 supervised daemon — the real runtime entry point.
 *
 * Replaces the old one-shot index.ts gauntlet. Starts:
 *   - Loop 1: ingestion drain   (durable :IngestDoc inbox -> extract -> reconcile)
 *   - Loop 2: self-healing      (timeline -> dedup -> integrity, atomic + audited)
 *   - Loop 3: health server      (/health, /metrics)
 *
 * Both mutating loops serialize their writes through the global graph mutation lock, so
 * ingestion and healing never interleave. Loops never die on error (the scheduler catches
 * and counts); the process only exits on a fatal/uncaught condition, where a supervisor
 * (docker `restart: unless-stopped`) brings it back.
 */

import "dotenv/config";
import http from "node:http";
import { initSchema, closeDriver } from "./db.js";
import { Scheduler } from "./scheduler.js";
import { drainOnce, drainBrainBatchOnce, recoverInFlight } from "./ingest.js";
import { brainDrainOnce } from "./brain-drain.js";
import { recoverBrainTasks } from "./rag/brain-queue.js";
import { runAllHealers } from "./healers/index.js";
import { startHealthServer } from "./health.js";
import { ensureCollection } from "./rag/vectorstore.js";
import { runCommunitySummaries, ensureCommunities } from "./sensemaking.js";
import { runInsightsPass } from "./insights/insights.js";
import { refreshPromotedKeywords } from "./rag/learned-keywords.js";
import { runPatternAudit } from "./healers/auditor.js";
import { runAgentMemoryPromotion } from "./agent-promotion.js";
import { runSkillMining } from "./skills/mine.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("daemon");

let shuttingDown = false;

async function main(): Promise<void> {
  log.info("starting Project Lattice daemon", {
    ingestIntervalMs: config.ingestIntervalMs,
    healIntervalMs: config.healIntervalMs,
    healthPort: config.healthPort,
  });

  await initSchema();
  await ensureCollection(); // RAG vector store (no-op/disabled if Qdrant is down)
  await ensureCommunities(); // community-summaries collection for global sensemaking
  await refreshPromotedKeywords(); // warm the self-grown importance-keyword cache
  await recoverInFlight(); // re-queue anything stuck 'processing' from a previous crash
  await recoverBrainTasks(); // re-queue async brain tasks stuck from a previous crash

  const scheduler = new Scheduler();
  const healthServer = startHealthServer(scheduler);

  scheduler.startLoop("ingest", config.ingestIntervalMs, async () => {
    const items = await drainOnce();
    return { items };
  });

  // Daily batch-brain: extracts important messages in same-day batches (one call per batch).
  scheduler.startLoop("ingest-brain", config.dailyBatchIntervalMs, async () => {
    const items = await drainBrainBatchOnce();
    return { items };
  });

  scheduler.startLoop("heal", config.healIntervalMs, async () => {
    const summary = await runAllHealers();
    return { items: summary.total };
  });

  // Async brain pass: extract facts from chunks flagged by the bulk backfill path.
  scheduler.startLoop("brain", config.brainDrainIntervalMs, async () => {
    const items = await brainDrainOnce();
    return { items };
  });

  // Global sensemaking: low-cadence community detection + summaries (judge lane, off the NVIDIA limit).
  scheduler.startLoop("communities", config.communityIntervalMs, async () => {
    const items = await runCommunitySummaries();
    return { items };
  });

  // Insights advisor: low-cadence, read-only — detects decision-worthy situations and proposes actions.
  scheduler.startLoop("insights", config.insightsIntervalMs, async () => {
    const items = await runInsightsPass();
    return { items };
  });

  // Pattern auditor: daily read-only LLM sweep that proposes NEW detector patterns for human review.
  scheduler.startLoop("audit", config.auditIntervalMs, async () => {
    const items = await runPatternAudit();
    return { items };
  });

  // Agent-memory promotion: opt-in sandbox->brain pipeline (no-op unless LATTICE_AGENT_PROMOTION=true).
  scheduler.startLoop("promotion", config.agentPromotionIntervalMs, async () => {
    const items = await runAgentMemoryPromotion();
    return { items };
  });

  // Skills mining: low-cadence read-only sweep that proposes decision-rule procedures for human confirm.
  scheduler.startLoop("skills", config.skillsMiningIntervalMs, async () => {
    const items = await runSkillMining();
    return { items };
  });

  registerShutdown(scheduler, healthServer);
  log.info("daemon running");
}

function registerShutdown(scheduler: Scheduler, healthServer: http.Server): void {
  const shutdown = async (signal: string, code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    scheduler.stop();
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    await closeDriver();
    log.info("shutdown complete");
    process.exit(code);
  };

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));

  // Fatal conditions: log, attempt a clean stop, then exit non-zero so the supervisor restarts.
  process.on("uncaughtException", (err) => {
    log.error("uncaughtException", { err });
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandledRejection", { reason: reason instanceof Error ? reason : String(reason) });
    void shutdown("unhandledRejection", 1);
  });
}

main().catch((err) => {
  log.error("daemon failed to start", { err });
  process.exit(1);
});
