/**
 * Centralized configuration for Project Lattice.
 *
 * Every tunable that used to be hardcoded across database.ts / queue.ts / weaver.ts
 * (bolt URL, model ids, intervals, the 'central_audit_ledger' literal) lives here so
 * the 24x7 daemon can be configured from the environment without code edits.
 */

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envStr(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? fallback : raw;
}

export const config = {
  // --- Database (Memgraph over the Bolt protocol) ---
  boltUrl: envStr("LATTICE_BOLT_URL", "bolt://localhost:7687"),
  boltUser: envStr("LATTICE_BOLT_USER", ""),
  boltPassword: envStr("LATTICE_BOLT_PASSWORD", ""),

  // --- LLM / embeddings (NVIDIA integrate endpoint, reusing NVIDIA_API_KEY) ---
  nvidiaBaseUrl: envStr("LATTICE_NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"),
  extractionModel: envStr("LATTICE_EXTRACTION_MODEL", "openai/gpt-oss-120b"),
  // Self-consistency: number of independent extraction samples per document. Nodes/edges are
  // kept by majority vote across samples, which drops one-off hallucinations and cuts run-to-run
  // variance. 1 = single streaming call (fast); 3 = robust (3x cost).
  extractionSamples: envInt("LATTICE_EXTRACTION_SAMPLES", 3),
  judgeModel: envStr("LATTICE_JUDGE_MODEL", "deepseek-ai/deepseek-v4-pro"),
  // The judge (dedup/supersession/redundancy) lane can point at a separate, cheaper endpoint —
  // e.g. local Ollama (http://localhost:11434/v1) — to keep these high-volume calls off the
  // rate-limited extraction provider. Defaults to NVIDIA so behavior is unchanged unless set.
  judgeBaseUrl: envStr("LATTICE_JUDGE_BASE_URL", "https://integrate.api.nvidia.com/v1"),
  judgeApiKey: envStr("LATTICE_JUDGE_API_KEY", ""),
  summaryModel: envStr("LATTICE_SUMMARY_MODEL", "meta/llama-3.1-8b-instruct"),
  // Embedding provider lane (separate from extraction). 'nvidia' is asymmetric (query/passage
  // input_type); 'mistral'/'ollama' are symmetric. base URL / model / key default per provider
  // (see EMBED_PRESETS in llm.ts) when these are left blank — so `LATTICE_EMBEDDING_PROVIDER=mistral`
  // alone is enough (key picked up from MISTRAL_API_KEY).
  embeddingProvider: envStr("LATTICE_EMBEDDING_PROVIDER", "nvidia"),
  embeddingModel: envStr("LATTICE_EMBEDDING_MODEL", ""),
  embeddingBaseUrl: envStr("LATTICE_EMBEDDING_BASE_URL", ""),
  embeddingApiKey: envStr("LATTICE_EMBEDDING_API_KEY", ""),
  embeddingBatchSize: envInt("LATTICE_EMBEDDING_BATCH_SIZE", 64),

  // --- LLM resilience ---
  llmMaxRetries: envInt("LATTICE_LLM_MAX_RETRIES", 4),
  llmTimeoutMs: envInt("LATTICE_LLM_TIMEOUT_MS", 60_000),
  llmBackoffBaseMs: envInt("LATTICE_LLM_BACKOFF_BASE_MS", 1_000),
  // Global minimum spacing between ANY two LLM/embedding requests. Serializes calls to respect
  // provider rate limits (NVIDIA free tier 429s easily under bursty heal/extraction load).
  llmMinIntervalMs: envInt("LATTICE_LLM_MIN_INTERVAL_MS", 350),

  // --- Loop cadences (ms) ---
  ingestIntervalMs: envInt("LATTICE_INGEST_INTERVAL_MS", 5_000),
  healIntervalMs: envInt("LATTICE_HEAL_INTERVAL_MS", 60_000),
  heartbeatStaleMs: envInt("LATTICE_HEARTBEAT_STALE_MS", 5 * 60_000),

  // --- Ingestion durability ---
  maxIngestAttempts: envInt("LATTICE_MAX_INGEST_ATTEMPTS", 3),
  ingestBackoffBaseMs: envInt("LATTICE_INGEST_BACKOFF_BASE_MS", 10_000),

  // --- Dedup healer ---
  // Cosine similarity above which two same-type nodes are sent to the LLM judge.
  simThreshold: envFloat("LATTICE_DEDUP_SIM_THRESHOLD", 0.86),
  // Stricter threshold for comparing nodes of DIFFERENT types (catches the same entity extracted
  // under inconsistent types, e.g. a token typed Condition in one doc and Action in another).
  crossTypeSimThreshold: envFloat("LATTICE_DEDUP_CROSS_TYPE_SIM", 0.93),
  // Max LLM judge calls per heal cycle (protects against cost blowups on large graphs).
  dedupBudgetPerCycle: envInt("LATTICE_DEDUP_BUDGET_PER_CYCLE", 25),

  // --- Timeline healer ---
  // Max supersession-judge LLM calls per cycle. Retirement only happens on a confirmed
  // SUPERSEDES verdict, so multi-valued relations (a source legitimately related to many
  // targets) are never falsely retired.
  timelineBudgetPerCycle: envInt("LATTICE_TIMELINE_BUDGET_PER_CYCLE", 25),

  // --- Redundancy healer ---
  // Max redundancy-judge LLM calls per cycle. Parallel different-type edges on the same pair
  // are collapsed only when an LLM confirms they mean the same thing (else kept as-is).
  redundancyBudgetPerCycle: envInt("LATTICE_REDUNDANCY_BUDGET_PER_CYCLE", 25),

  // --- Health server ---
  healthPort: envInt("LATTICE_HEALTH_PORT", 8088),

  // --- Bulk backfill + async brain pass ---
  brainDrainIntervalMs: envInt("LATTICE_BRAIN_DRAIN_INTERVAL_MS", 5_000),
  // Adjacent chunks fed to the extractor alongside a flagged chunk (avoids losing facts that
  // straddle a chunk boundary).
  flagNeighborWindow: envInt("LATTICE_FLAG_NEIGHBOR_WINDOW", 1),
  maxBrainAttempts: envInt("LATTICE_MAX_BRAIN_ATTEMPTS", 3),

  // --- RAG (Qdrant vector store for full-text recall) ---
  qdrantUrl: envStr("LATTICE_QDRANT_URL", "http://localhost:6333"),
  qdrantApiKey: envStr("LATTICE_QDRANT_API_KEY", ""),
  qdrantCollection: envStr("LATTICE_QDRANT_COLLECTION", "lattice_chunks"),
  embeddingDim: envInt("LATTICE_EMBEDDING_DIM", 1024), // nv-embedqa-e5-v5 = 1024
  chunkChars: envInt("LATTICE_CHUNK_CHARS", 2400),
  chunkOverlap: envInt("LATTICE_CHUNK_OVERLAP", 300),
  retrieveTopK: envInt("LATTICE_RETRIEVE_TOPK", 6),
  // Minimum cosine score for a passage to count as relevant (drops junk on weak matches).
  retrieveMinScore: envFloat("LATTICE_RETRIEVE_MIN_SCORE", 0.4),
  // How the brain decides what to deeply study: 'llm' (judge gate), 'heuristic' (length/keywords),
  // 'all' (study everything), or 'off' (RAG only, no auto brain extraction).
  importanceMode: envStr("LATTICE_IMPORTANCE_MODE", "llm"),
  // Heuristic gate: docs shorter than this (chars) with no keyword hit are treated as chatter.
  importanceMinChars: envInt("LATTICE_IMPORTANCE_MIN_CHARS", 80),
  // Summarize docs longer than this (chars) before brain extraction (high-signal, cheaper).
  summarizeOverChars: envInt("LATTICE_SUMMARIZE_OVER_CHARS", 6000),

  // --- Sentinels ---
  // Open-ended validity marker for currently-active edges.
  validToInfinity: "Infinity",
} as const;

export type Config = typeof config;
