/**
 * @lattice/core public API barrel.
 *
 * The 24x7 daemon loop-engine is `daemon.ts` (`startDaemon()`); the process entry point that hosts
 * it behind the HTTP API is `@lattice/api` (`main.ts`, run via `npm run daemon`). This file just
 * re-exports the library surface for programmatic use and tests.
 */

export { config } from "./config.js";
export {
  loadRuntimeConfig,
  getConfigState,
  updateConfig,
  resetConfig,
  TUNABLES,
} from "./runtime-config.js";
export type { ConfigState, ConfigTier, ConfigType, Knob, UpdateResult } from "./runtime-config.js";
export { createLogger, log } from "./logger.js";
export { getDriver, newSession, withSession, initSchema, closeDriver } from "./db.js";
export { Mutex, graphMutationLock } from "./lock.js";
export { throttle, laneIntervals, isRateLimit } from "./throttle.js";
export { Scheduler } from "./scheduler.js";
export type { Heartbeat } from "./scheduler.js";
export { onGraphMutation, emitGraphMutation, resetGraphMutationListeners } from "./events.js";
export type { GraphMutationListener } from "./events.js";
export {
  recordMentions,
  recordQueryHits,
  topSalient,
  salienceOf,
  salienceSpikes,
  resetSalience,
} from "./salience.js";
export type { SalienceView } from "./salience.js";
export { startDaemon } from "./daemon.js";
export { provenanceFor, bestProvenance } from "./provenance.js";
export type { Provenance, SourceClass } from "./provenance.js";

export {
  embed,
  embedBatch,
  cosineSimilarity,
  judgeDuplicate,
  judgeInference,
  judgeContradiction,
  chatComplete,
  withRetry,
  judgeProviderNames,
  judgeChainStatus,
} from "./llm.js";
export type { InferenceContext, ContradictionContext, JudgeVerdict } from "./llm.js";
export {
  laneStats,
  laneAlerts,
  laneCosts,
  recordLaneTokens,
  resetLaneTokens,
  judgeProviderStats,
  resetJudgeProviders,
} from "./llm-telemetry.js";
export type { LaneStat, LaneAlert, Lane, LaneCost, CostSnapshot, JudgeProviderStat } from "./llm-telemetry.js";

export {
  reconcileAndCommitGraph,
  precomputeFragmentEmbeddings,
  getExistingSystemEntities,
  generateNodeMarkdownSummary,
  docTimestamp,
  edgeKey,
} from "./database.js";

export { commitSenderAnchors, senderLabel } from "./ingest-anchors.js";
export type { SenderAnchor } from "./ingest-anchors.js";

export {
  selectRelevantEntities,
  normalizeForLink,
  entityLinkingStats,
  resetEntityDirectory,
} from "./entity-linking.js";
export type { EntityRef } from "./entity-linking.js";

export {
  resolutionStats,
  getRecentResolveEvents,
  trimResolveEvents,
} from "./resolve-audit.js";

export {
  mentionQueueCounts,
  listMentions,
  getMention,
  recoverMentions,
} from "./mentions.js";
export type { QueuedMention, MentionRecord } from "./mentions.js";
export { runResolvePass, actOnDeferredMention } from "./resolve-worker.js";
export type { ResolveActResult } from "./resolve-worker.js";

export {
  enqueueDocument,
  drainOnce,
  recoverInFlight,
} from "./ingest.js";

export { resolveDocumentDateSync, resolveDocumentDateLlm } from "./date-resolver.js";
export { chunkText } from "./rag/chunk.js";
export { ensureCollection, indexChunks, search, setChunkEntities, tagChunkEntities, getChunk, getNeighbors, isReady } from "./rag/vectorstore.js";
export { isImportant, heuristic, hasFactKeyword } from "./rag/importance.js";
export { summarizeForExtraction } from "./rag/summarize.js";
export { retrieve } from "./rag/retrieve.js";
export type { RetrievalResult } from "./rag/retrieve.js";
export { getGraphView } from "./graph-view.js";
export type { GraphView, GraphViewNode, GraphViewEdge, GraphViewCausalEdge, GraphViewHeal } from "./graph-view.js";
export { computeConfidence, computeConfidenceBreakdown, confidenceLabel } from "./confidence.js";
export type { ConfidenceInput, ConfidenceBreakdown } from "./confidence.js";
export {
  recordOutcome,
  loadCalibrationCurve,
  calibratedConfidence,
  conformalThresholdFor,
  runCalibrationUpdate,
  refreshCalibrationCache,
  ensureCalibrationCache,
} from "./calibration.js";
export type { CalibrationBin } from "./calibration.js";
export {
  reconstructTimeline,
  runDecayStats,
  loadDecayStats,
  decayHalflifeFor,
  ensureDecayCache,
} from "./temporal.js";
export type { TimelineEvent, EntityTimeline, DecayStat } from "./temporal.js";
export {
  detectCommunities,
  runCommunitySummaries,
  routeQuery,
  retrieveGlobal,
  ensureCommunities,
  resetCommunities,
  communityCount,
} from "./sensemaking.js";
export type { QueryMode, CommunitySummary } from "./sensemaking.js";
export { answerQuestion, aggregateConfidence } from "./answer.js";
export type { Answer, Citation, ExplainTrace, ExplainFact } from "./answer.js";
export {
  runInsightsPass,
  listInsights,
  setInsightStatus,
  insightCount,
  resetInsights,
} from "./insights/insights.js";
export type { Insight, InsightStatus } from "./insights/insights.js";
export {
  detectSituations,
  detectStaleFacts,
  detectChangeVelocity,
  detectKnowledgeSilos,
  detectInfoFlowLag,
} from "./insights/detectors.js";
export type { Situation, SituationKind } from "./insights/detectors.js";
export { findExperts } from "./insights/expertise.js";
export type { ExpertiseEntry, ExpertiseView } from "./insights/expertise.js";
export {
  roleRank,
  parseTokenEntries,
  authConfigured,
  resolvePrincipal,
  ensureVisibilityCache,
  minRoleForClass,
  canSeeClass,
  canSeeInferred,
  maxConfiguredRole,
  setVisibilityRule,
  deleteVisibilityRule,
  listVisibilityRules,
  recordQueryAudit,
  listQueryAudit,
  resetAccess,
  __setVisibilityRulesForTest,
  __setTokensForTest,
} from "./access.js";
export type { Role, Principal, VisibilityRule, QueryAuditRecord } from "./access.js";
export { recordSourceRun, listSourceHealth, resetSourceHealth } from "./source-health.js";
export type { SourceRunInput, SourceHealthRecord } from "./source-health.js";
export { backupGraph, backupToFile, restoreGraph, restoreFromFile } from "./backup.js";
export type { GraphBackup } from "./backup.js";
export { packEmbedding, unpackEmbedding } from "./embedding-codec.js";
export { learningStats, revertTrend, revertRateAlert } from "./learning-stats.js";
export type { LearningStats, RevertTrend, QualityAlert } from "./learning-stats.js";
export {
  renderKnowledgeReport,
  situationBuckets,
  generateKnowledgeReport,
  latestKnowledgeReport,
  listKnowledgeReports,
  runKnowledgeReport,
} from "./insights/report.js";
export type { KnowledgeReport, KnowledgeReportCounts, ReportInputs } from "./insights/report.js";
export {
  ensureAgentMemory,
  resetAgentMemory,
  recordAgentRun,
  recallAgentRuns,
  memoryExpired,
} from "./agent-memory-store.js";
export type { AgentRunInput, AgentRunMemory } from "./agent-memory-store.js";
export { runAgentMemoryPromotion, parsePromotedFact } from "./agent-promotion.js";
export type { PromotedFact } from "./agent-promotion.js";
export {
  parseDueAt,
  createCommitment,
  runCommitmentSweep,
  resolveCommitment,
  listCommitments,
  resetCommitments,
} from "./commitments.js";
export type { Commitment, CommitmentStatus } from "./commitments.js";
export {
  proposeProcedure,
  listProcedures,
  setProcedureStatus,
  procedureCount,
  resetProcedures,
} from "./skills/procedure.js";
export type { Procedure, ProcedureStatus } from "./skills/procedure.js";
export { runSkillMining } from "./skills/mine.js";
export { answerHowTo } from "./skills/howto.js";
export type { HowToResult } from "./skills/howto.js";
export { getProcedure } from "./skills/procedure.js";
export {
  setProcedureSteps,
  loadSteps,
  resolveSpec,
  resolveStep,
  evalCondition,
  renderText,
  STEP_MODES,
} from "./skills/steps.js";
export type { StepMode, ResolveSpec, EdgeResolve, PropertyResolve, Condition, ActionSpec, StructuredStep, Binding } from "./skills/steps.js";
export {
  registerOutboundConnector,
  getOutboundConnector,
  outboundConnectorIds,
  dispatchAction,
  resetSentActions,
} from "./skills/outbound.js";
export type { OutboundConnector, OutboundAction, SendResult } from "./skills/outbound.js";
export {
  startRun,
  advanceRun,
  abortRun,
  getRunView,
  resumeDueRuns,
  ExecutorError,
} from "./skills/executor.js";
export type { RunView, ExecutorErrorCode } from "./skills/executor.js";
export {
  createRun,
  saveRun,
  getRun,
  listRuns,
  recoverProcedureRuns,
  procedureRunCounts,
  resetProcedureRuns,
} from "./skills/execution-store.js";
export type { RunRecord, RunStatus, RunHistoryEntry, StagedAction } from "./skills/execution-store.js";
export { flagFactChunks } from "./rag/flag.js";
export { backfillDoc, backfillDocs } from "./ingest-bulk.js";
export type { BulkDoc, BulkResult } from "./ingest-bulk.js";
export {
  startBootstrap,
  getBootstrap,
  cancelBootstrap,
  listBootstraps,
  dryRunBootstrap,
  bootstrapBusy,
} from "./bootstrap.js";
export type { BootstrapOptions, BootstrapProgress, BootstrapStatus, DryRunEstimate } from "./bootstrap.js";
export { brainDrainOnce } from "./brain-drain.js";
export {
  enqueueBrainTask,
  claimNextBrainTask,
  markBrainTaskDone,
  recoverBrainTasks,
  brainQueueCounts,
} from "./rag/brain-queue.js";

export { recordHeal, revertHeal, getHealEvent, getHealsForEdge, loadRevertedRefs } from "./heal-audit.js";
export type { HealEventRecord, HealKind } from "./heal-audit.js";
export {
  runPatternAudit,
  listProposedPatterns,
  setProposedPatternStatus,
  proposedPatternCount,
  resetProposedPatterns,
} from "./healers/auditor.js";
export type { ProposedPattern, ProposedPatternStatus } from "./healers/auditor.js";
export { recordAlias, loadAliases, formatAliasHint } from "./alias.js";
export { mineSignalWords, recordImportanceSignal, refreshPromotedKeywords } from "./rag/learned-keywords.js";
export { runTimelineHealer } from "./healers/timeline.js";
export { runDedupHealer } from "./healers/dedup.js";
export { dedupCacheStats, resetDedupCache } from "./healers/dedup-cache.js";
export { runRedundancyHealer } from "./healers/redundancy.js";
export { runIntegrityHealer } from "./healers/integrity.js";
export { runContradictionHealer } from "./healers/contradiction.js";
export {
  contradictionAction,
  contradictionPairKey,
  linkContradiction,
  sweepStatedContradictions,
  autoResolveSettled,
  resolveContradiction,
  listContradictions,
  openContradictionCount,
  loadOpenContradictionKeys,
  resetContradictions,
} from "./contradictions.js";
export type {
  ContradictionRecord,
  ContradictionArgument,
  ContradictionStatus,
  ContradictionKind,
  ContradictionResolution,
  LinkContradictionInput,
} from "./contradictions.js";
export { runReasonerHealer, reviseBeliefs } from "./healers/reasoner.js";
export {
  parseConstraintRule,
  violationKey,
  listConstraints,
  createConstraint,
  setConstraintEnabled,
  deleteConstraint,
  runConstraintSweep,
  listViolations,
  openViolationCount,
  ensureConstraintSeeds,
  resetConstraints,
} from "./healers/constraints.js";
export type {
  ConstraintRule,
  ConstraintSeverity,
  IntegrityConstraint,
  ConstraintViolation,
  ViolationStatus,
  CreateConstraintInput,
} from "./healers/constraints.js";
export { ensureCardinalityCache } from "./cardinality.js";
export type { CardinalityConstraint } from "./cardinality.js";
export { runCausalAnalysis } from "./healers/causal.js";
export {
  edgeTypesWithTrait,
  edgeTypeHasTrait,
  edgeSpecificity,
  ensureTraitCache,
  refreshTraitCache,
  __setTraitsForTest,
} from "./traits.js";
export type { EdgeTrait } from "./traits.js";
export {
  computeImpact,
  predictImpact,
  whatIf,
} from "./impact.js";
export type { ImpactReport, ImpactDependent, ImpactOwner, ImpactProcedure, ImpactPrediction, CausalPrecedent, WhatIfReport } from "./impact.js";
export { runAllHealers, healTimings } from "./healers/index.js";
export type { HealSummary } from "./healers/index.js";
export { listFrozenRefs, unfreezeRef } from "./healers/heal-damper.js";
export { listHealProposals, resolveHealProposal, openProposalCount } from "./healers/review-queue.js";
export type { HealProposal, HealProposalStatus } from "./healers/review-queue.js";
export { healStats } from "./healers/heal-stats.js";
export type { HealStats } from "./healers/heal-stats.js";

export {
  streamAndExtractGraph,
  sanitizeFragment,
  GraphFragmentSchema,
  NodeSchema,
  EdgeSchema,
  ALLOWED_NODE_TYPES,
  ALLOWED_EDGE_TYPES,
  openai,
} from "./extractor.js";
export type { GraphFragment } from "./extractor.js";
export {
  CORE_NODE_TYPES,
  CORE_EDGE_TYPES,
  normalizeTypeName,
  knownNodeType,
  knownEdgeType,
  peripheryTypes,
  ensureOntologyCache,
  refreshOntologyCache,
  recordOntologyMentions,
  proposeOntologyType,
  reviewOntologyType,
  listOntology,
  resetOntology,
} from "./ontology.js";
export type {
  OntologyKind,
  OntologyTypeStatus,
  OntologyTypeRecord,
  OntologyMention,
  OntologyView,
} from "./ontology.js";
