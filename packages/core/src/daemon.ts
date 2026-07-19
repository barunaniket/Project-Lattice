/**
 * The Lattice daemon — the 24×7 background-loop engine, as a library function.
 *
 * Initializes the stores, recovers crash state, and starts every non-overlapping self-rescheduling
 * loop, returning the scheduler. The HTTP API and process lifecycle (entry point + signal handling)
 * live in `@lattice/api` (`main.ts`, which calls `startDaemon()`) — keeping core a pure library with
 * no server concern.
 */

import { initSchema } from "./db.js";
import { Scheduler } from "./scheduler.js";
import { drainOnce, drainBrainBatchOnce, recoverInFlight } from "./ingest.js";
import { brainDrainOnce } from "./brain-drain.js";
import { recoverBrainTasks } from "./rag/brain-queue.js";
import { runAllHealers } from "./healers/index.js";
import { ensureCollection } from "./rag/vectorstore.js";
import { runCommunitySummaries, ensureCommunities } from "./sensemaking.js";
import { runInsightsPass } from "./insights/insights.js";
import { refreshPromotedKeywords } from "./rag/learned-keywords.js";
import { runPatternAudit } from "./healers/auditor.js";
import { runAgentMemoryPromotion } from "./agent-promotion.js";
import { runSkillMining } from "./skills/mine.js";
import { recoverProcedureRuns } from "./skills/execution-store.js";
import { runDecayStats, ensureDecayCache } from "./temporal.js";
import { runKnowledgeReport } from "./insights/report.js";
import { runCalibrationUpdate, ensureCalibrationCache } from "./calibration.js";
import { ensureCardinalityCache } from "./cardinality.js";
import { ensureConstraintSeeds, runConstraintSweep } from "./healers/constraints.js";
import { ensureOntologyCache } from "./ontology.js";
import { ensureTraitCache } from "./traits.js";
import { runCommitmentSweep } from "./commitments.js";
import { resumeDueRuns } from "./skills/executor.js";
import { onGraphMutation } from "./events.js";
import { runCausalAnalysis } from "./healers/causal.js";
import { runResolvePass } from "./resolve-worker.js";
import { recoverMentions } from "./mentions.js";
import { assertJudgeChainValid } from "./llm.js";
import { config } from "./config.js";
import { loadRuntimeConfig } from "./runtime-config.js";
import { createLogger } from "./logger.js";

const log = createLogger("daemon");

/** Initialize stores + recovery, then start all background loops. Returns the running scheduler. */
export async function startDaemon(): Promise<Scheduler> {
  // Apply persisted runtime overrides FIRST so "restart"-tier knobs (model ids, Qdrant URL) are in
  // place before any store/loop captures them. Only needs the Bolt connection (an envOnly value).
  await loadRuntimeConfig();
  log.info("starting daemon", { ingestIntervalMs: config.ingestIntervalMs, healIntervalMs: config.healIntervalMs });

  // F2: validate the judge failover chain up front — a configured provider whose apiKeyEnv is unset must
  // fail the boot LOUD (with the provider + var named), not silently shrink the chain and surface only as
  // a runtime "serving from fallback" degraded alert. No-op when LATTICE_JUDGE_PROVIDERS is unset.
  assertJudgeChainValid();

  await initSchema();
  await ensureCollection(); // RAG vector store (no-op/disabled if Qdrant is down)
  await ensureCommunities(); // community-summaries collection for global sensemaking
  await refreshPromotedKeywords(); // warm the self-grown importance-keyword cache
  await ensureDecayCache(); // warm the knowledge-decay half-life cache (per-type recency)
  await ensureCalibrationCache(); // warm the empirical confidence-calibration curve
  await ensureCardinalityCache(); // warm + seed the single-holder cardinality constraints
  await ensureConstraintSeeds(); // seed example §2.5 business-rule constraints (disabled templates)
  await ensureOntologyCache(); // warm the approved periphery ontology (extraction hot path reads it)
  await ensureTraitCache(); // warm the behavioral trait registry (healers read it; v0 = hardcoded core map)
  await recoverInFlight(); // re-queue anything stuck 'processing' from a previous crash
  await recoverBrainTasks(); // re-queue async brain tasks stuck from a previous crash
  await recoverMentions(); // re-queue Tier-2 mentions stuck 'processing' from a previous crash
  await recoverProcedureRuns(); // resume procedure runs left mid-tick by a previous crash

  const scheduler = new Scheduler();

  // Intervals are passed as thunks (`() => config.x`) so a live config change from the console takes
  // effect on the loop's next reschedule — no daemon restart needed.
  scheduler.startLoop("ingest", () => config.ingestIntervalMs, async () => ({ items: await drainOnce() }));
  // Daily batch-brain: extracts important messages in same-day batches (one call per batch).
  scheduler.startLoop("ingest-brain", () => config.dailyBatchIntervalMs, async () => ({ items: await drainBrainBatchOnce() }));
  scheduler.startLoop("heal", () => config.healIntervalMs, async () => ({ items: (await runAllHealers()).total }));
  // Async brain pass: extract facts from chunks flagged by the bulk backfill path.
  scheduler.startLoop("brain", () => config.brainDrainIntervalMs, async () => ({ items: await brainDrainOnce() }));
  // Global sensemaking: low-cadence community detection + summaries (judge lane).
  scheduler.startLoop("communities", () => config.communityIntervalMs, async () => ({ items: await runCommunitySummaries() }));
  // Insights advisor: low-cadence, read-only — proposes decisions.
  scheduler.startLoop("insights", () => config.insightsIntervalMs, async () => ({ items: await runInsightsPass() }));
  // Pattern auditor: daily read-only sweep proposing new detector patterns for review.
  scheduler.startLoop("audit", () => config.auditIntervalMs, async () => ({ items: await runPatternAudit() }));
  // Agent-memory promotion: opt-in sandbox->brain pipeline (no-op unless enabled).
  scheduler.startLoop("promotion", () => config.agentPromotionIntervalMs, async () => ({ items: await runAgentMemoryPromotion() }));
  // Skills mining: low-cadence read-only sweep proposing decision-rule procedures for confirm.
  scheduler.startLoop("skills", () => config.skillsMiningIntervalMs, async () => ({ items: await runSkillMining() }));
  // Knowledge-decay stats: low-cadence pass measuring per-type fact lifespans (feeds confidence recency).
  scheduler.startLoop("decay", () => config.decayStatIntervalMs, async () => ({ items: await runDecayStats() }));
  // Calibration: ingest ground-truth outcomes (reverts/settled heals) and refresh the confidence curve.
  scheduler.startLoop("calibration", () => config.calibrationIntervalMs, async () => ({ items: await runCalibrationUpdate() }));
  // Causal analysis: derive a causal subgraph (intervention -> downstream change), judge-gated, lowest authority.
  scheduler.startLoop("causal", () => config.causalIntervalMs, async () => ({ items: await runCausalAnalysis() }));
  // Tier-2 resolution (Rudolfo §3.4): async, off-lock judge-gated SAME_AS over the pending :Mention queue.
  scheduler.startLoop("resolve", () => config.resolveWorkerIntervalMs, async () => ({ items: await runResolvePass() }));
  // Knowledge-gap digest (D6): daily tick, generates a deterministic weekly report (no LLM).
  scheduler.startLoop("report", () => config.reportIntervalMs, async () => ({ items: await runKnowledgeReport() }));
  // Formal integrity constraints (§2.5): declarative business rules, report-only (no LLM, no mutation).
  scheduler.startLoop("constraints", () => config.constraintIntervalMs, async () => ({ items: await runConstraintSweep() }));
  // Commitments (agent-memory step 4): flip overdue follow-ups to 'due' so a human sees them.
  // The same minutely tick also resumes procedure runs parked on a WAIT step (D3 v3 timed waits).
  scheduler.startLoop(
    "commitments",
    () => config.commitmentIntervalMs,
    async () => ({ items: (await runCommitmentSweep()) + (await resumeDueRuns()) })
  );

  // §2.4 event-driven lite: every graph commit (reconcileAndCommitGraph) wakes the heal loop —
  // debounced + coalescing, non-overlap preserved — so healing reacts in ~1-2s instead of waiting
  // out healIntervalMs. The 60s timer above remains the catch-up sweep for anything the event missed.
  if (config.healWakeEnabled) {
    onGraphMutation(() => void scheduler.wake("heal", config.healWakeDebounceMs));
  }

  log.info("daemon loops running");
  return scheduler;
}
