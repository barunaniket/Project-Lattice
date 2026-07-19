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

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

/**
 * One judge-lane provider in the failover chain (Rudolfo §4.5 lane abstraction). Declares WHAT to call
 * and HOW to pace it, but never the key VALUE — only `apiKeyEnv`, the env var NAME the client reads at
 * construction (the `LATTICE_TOKENS` precedent, so /config can never leak a key).
 */
export interface JudgeProviderSpec {
  /** Short label for telemetry / alerts (e.g. "minimax", "gemini", "nvidia-llama"). */
  name: string;
  model: string;
  baseUrl: string;
  /** The ENV VAR NAME holding this provider's key (value read at client build, never stored/logged). */
  apiKeyEnv: string;
  /** This provider's own request spacing (ms). Independent per provider so one never delays another. */
  minIntervalMs?: number;
  /** Reasoning-off mechanism: `false` sends `chat_template_kwargs.thinking=false` (kimi-style); omit for none. */
  thinking?: boolean;
  /** `max_tokens` ceiling for THIS provider — reasoning models burn budget thinking before emitting the
   *  verdict, so a bigger ceiling avoids an empty-content completion. Overrides the call's max_tokens. */
  maxTokens?: number;
}

/**
 * Parse `LATTICE_JUDGE_PROVIDERS` — a JSON array of provider specs, tried in order. UNSET (or invalid) ⇒
 * `[]`, which llm.ts resolves to exactly today's single judge client (behavior-preserving by default).
 * Only providers that pass the heal-eval scorecard (invariant 16) belong here — being in this list IS
 * the explicit enable; validate with `npm run eval:heal` before adding one.
 */
function parseJudgeProviders(): JudgeProviderSpec[] {
  const raw = process.env.LATTICE_JUDGE_PROVIDERS;
  if (raw === undefined || raw.trim() === "") return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
      .filter((p) => typeof p.model === "string" && typeof p.baseUrl === "string" && typeof p.apiKeyEnv === "string")
      .map((p, i) => ({
        name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : `judge${i + 1}`,
        model: p.model as string,
        baseUrl: p.baseUrl as string,
        apiKeyEnv: p.apiKeyEnv as string,
        minIntervalMs: typeof p.minIntervalMs === "number" ? p.minIntervalMs : undefined,
        thinking: typeof p.thinking === "boolean" ? p.thinking : undefined,
        maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
      }));
  } catch {
    return [];
  }
}

// Global default request spacing (ms). Kept as the fallback the three PER-LANE intervals inherit when
// their own env var is unset, so `LATTICE_LLM_MIN_INTERVAL_MS` alone still tunes every lane at once.
const llmMinInterval = envInt("LATTICE_LLM_MIN_INTERVAL_MS", 350);

const base = {
  // --- Database (Memgraph over the Bolt protocol) ---
  boltUrl: envStr("LATTICE_BOLT_URL", "bolt://localhost:7687"),
  boltUser: envStr("LATTICE_BOLT_USER", ""),
  boltPassword: envStr("LATTICE_BOLT_PASSWORD", ""),

  // --- LLM / embeddings (NVIDIA integrate endpoint, reusing NVIDIA_API_KEY) ---
  nvidiaBaseUrl: envStr("LATTICE_NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"),
  // Extraction lane. kimi-k2.6 is fast and strong, and honors chat_template_kwargs.thinking=false
  // (deepseek-v4-pro does NOT accept the flag; glm-5.1 needs a different kwarg). mistral-large-3 is
  // the no-flag fallback. This is the ONLY lane on NVIDIA, so it's the only one bound by the 40 RPM
  // limit — batching keeps usage far under it.
  extractionModel: envStr("LATTICE_EXTRACTION_MODEL", "moonshotai/kimi-k2.6"),
  // Disable the model's chain-of-thought ("thinking") for structured extraction — much faster, no
  // quality loss on this task. Sent as chat_template_kwargs.thinking (kimi-k2.6 format). false = off.
  extractionThinking: envBool("LATTICE_EXTRACTION_THINKING", false),
  // The reasoning-off kwarg SHAPE for the extraction model (lane abstraction, Rudolfo §4.5: a model's
  // quirks are config, not code). Default is the kimi-style `{"thinking":false}`; GLM-series models
  // need `{"enable_thinking":false,"clear_thinking":true}` instead. Only sent when
  // LATTICE_EXTRACTION_THINKING=false (the default); invalid JSON falls back to the kimi default.
  extractionThinkingKwargs: ((): Record<string, unknown> => {
    const fallback = { thinking: false };
    try {
      const v: unknown = JSON.parse(envStr("LATTICE_EXTRACTION_THINKING_KWARGS", '{"thinking":false}'));
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : fallback;
    } catch {
      return fallback;
    }
  })(),
  // Output token ceiling. Higher than before because a batch of messages yields a bigger graph.
  extractionMaxTokens: envInt("LATTICE_EXTRACTION_MAX_TOKENS", 16384),
  // Self-consistency: number of independent extraction samples per document/batch. Nodes/edges are
  // kept by majority vote across samples, which drops one-off hallucinations. 1 = single (fast);
  // 3 = robust (3x cost). With a stronger model + batching, 1 is often enough — tune here.
  extractionSamples: envInt("LATTICE_EXTRACTION_SAMPLES", 1),
  judgeModel: envStr("LATTICE_JUDGE_MODEL", "minimax-m3:cloud"),
  // The judge (dedup/supersession/redundancy) lane runs on its OWN endpoint so its high-volume
  // calls never compete with extraction for a rate limit (the soak showed NVIDIA 429s starving
  // healing when they shared a lane). Default: Ollama Cloud via the local proxy (minimax-m3:cloud).
  judgeBaseUrl: envStr("LATTICE_JUDGE_BASE_URL", "http://localhost:11434/v1"),
  judgeApiKey: envStr("LATTICE_JUDGE_API_KEY", ""),
  // Multi-provider judge failover chain (Rudolfo §4.5). Ordered JSON array in LATTICE_JUDGE_PROVIDERS;
  // each entry {name, model, baseUrl, apiKeyEnv, minIntervalMs?, thinking?}. Tried in order — on a
  // provider's exhausted retries the next takes over; all exhausted ⇒ throw (the existing fail-safe: no
  // mutation, no memo). UNSET ⇒ exactly today's single-provider behavior. Values are NAMES-only (keys
  // read from apiKeyEnv at build), so /config never leaks a secret. Only heal-eval-validated models
  // belong here (invariant 16). CAVEAT: don't point a fallback at the SAME account as extraction — an
  // account-level throttle then hits both lanes at once (measured); the operator assigns keys.
  judgeProviders: parseJudgeProviders(),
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
  // Retry cap for an EMPTY-CONTENT judge completion specifically (distinct from a transport error). An
  // empty completion is not a transport failure — retrying the same provider rarely helps and burns quota
  // (a reasoning model returning content:"" repeats it), so cap it low and fail over sooner. 1 = one retry.
  judgeEmptyMaxRetries: envInt("LATTICE_JUDGE_EMPTY_MAX_RETRIES", 1),
  // Global minimum spacing between two requests, used as the per-lane DEFAULT below. Historically this
  // was ONE shared chain across all lanes, so a free judge/embedding call queued behind the
  // rate-limited extraction lane (verified: froze the soak twice). The throttle is now split into three
  // independent per-lane chains (`throttle.ts`) — each lane below has its own spacing.
  llmMinIntervalMs: llmMinInterval,
  // --- Per-lane request spacing (ms). The throttle (`throttle.ts`) keeps one independent chain per
  // lane, so each lane is paced for ITS provider and no lane blocks another. ---
  // Extraction = NVIDIA (~80 RPM, the ONLY rate-limited lane). 800ms ≈ 75 RPM keeps a single key safely
  // under the cap; the 2-key failover (extractor.ts) absorbs bursts. NOTE: this is deliberately slower
  // than the global default — when the lanes shared one chain, extraction was only a FRACTION of total
  // traffic, so an independent extraction chain at 350ms could burst to ~170 RPM and 429. 800ms bounds
  // the lane architecturally (the fix for "a 119-task burst caused 50 failovers + 2 DLQs").
  extractionMinIntervalMs: envInt("LATTICE_EXTRACTION_MIN_INTERVAL_MS", Math.max(llmMinInterval, 800)),
  // Judge = Ollama/minimax on its OWN endpoint. Its ~6s call latency self-paces it, so spacing only
  // guards a cloud judge's RPM; defaults to the global so healing stays responsive (no longer stuck
  // behind extraction). Lower it (toward 0) for a local Ollama with no RPM limit.
  judgeMinIntervalMs: envInt("LATTICE_JUDGE_MIN_INTERVAL_MS", llmMinInterval),
  // Embedding = Mistral/Ollama/NVIDIA. embedBatch packs 64 inputs/call so call volume is low; defaults
  // to the global. Mistral free tier is ~1 req/s — set LATTICE_EMBEDDING_MIN_INTERVAL_MS=1100 there.
  embeddingMinIntervalMs: envInt("LATTICE_EMBEDDING_MIN_INTERVAL_MS", llmMinInterval),

  // --- Loop cadences (ms) ---
  ingestIntervalMs: envInt("LATTICE_INGEST_INTERVAL_MS", 5_000),
  healIntervalMs: envInt("LATTICE_HEAL_INTERVAL_MS", 60_000),
  heartbeatStaleMs: envInt("LATTICE_HEARTBEAT_STALE_MS", 5 * 60_000),
  // Global sensemaking: how often to recompute community summaries (low cadence — it's an LLM sweep).
  communityIntervalMs: envInt("LATTICE_COMMUNITY_INTERVAL_MS", 60 * 60_000),
  // Only summarize communities with at least this many members (singletons aren't a "theme").
  communityMinSize: envInt("LATTICE_COMMUNITY_MIN_SIZE", 3),
  // Max communities to summarize per sweep (cost guard).
  communityBudgetPerSweep: envInt("LATTICE_COMMUNITY_BUDGET_PER_SWEEP", 25),
  // Insights advisor: low-cadence daemon that detects decision-worthy situations (read-only) and
  // reasons over them (+ optional external trends) into proposals. Stays on the NVIDIA lane (cheap
  // because it only calls the LLM on a detected trigger + this per-sweep budget cap).
  insightsModel: envStr("LATTICE_INSIGHTS_MODEL", ""), // "" -> falls back to extractionModel
  insightsIntervalMs: envInt("LATTICE_INSIGHTS_INTERVAL_MS", 24 * 60 * 60_000),
  insightsBudgetPerSweep: envInt("LATTICE_INSIGHTS_BUDGET_PER_SWEEP", 8),
  insightsSpofThreshold: envInt("LATTICE_INSIGHTS_SPOF_THRESHOLD", 3),
  insightsExternalEnabled: envBool("LATTICE_INSIGHTS_EXTERNAL", true),
  // SQL agent: run the pre-execution LLM safety judge (on the judge lane). On when the judge lane is
  // available; set false to rely only on the static guard + read-only connection if it isn't.
  sqlJudgeEnabled: envBool("LATTICE_SQL_JUDGE", true),
  // Daily pattern auditor: low-cadence LLM sweep that samples the graph for NEW kinds of inconsistency
  // the fixed detector set misses, and proposes detector patterns into a review queue (#5).
  auditIntervalMs: envInt("LATTICE_AUDIT_INTERVAL_MS", 24 * 60 * 60_000),
  auditSampleSize: envInt("LATTICE_AUDIT_SAMPLE_SIZE", 60),
  // Agent-memory promotion: periodically let a genuinely brain-worthy agent memory graduate into the
  // world graph at LOWEST authority, via promoter -> judge-with-reference -> commit. Opt-in (off by
  // default — today's agents mostly produce task outputs, not durable company facts).
  agentPromotionEnabled: envBool("LATTICE_AGENT_PROMOTION", false),
  agentPromotionIntervalMs: envInt("LATTICE_AGENT_PROMOTION_INTERVAL_MS", 60 * 60_000),
  agentPromotionBatch: envInt("LATTICE_AGENT_PROMOTION_BATCH", 10),
  // Commitments (agent-memory step 4): durable :Commitment follow-ups; the sweep flips overdue
  // pending records to 'due' (surfaced at GET /commitments — the system never acts on one itself).
  commitmentIntervalMs: envInt("LATTICE_COMMITMENT_INTERVAL_MS", 60_000),
  // Entity linking: the extraction reference list comes from an event-fresh directory instead of an
  // unbounded all-nodes read. At/below linkFullListMax active entities the FULL list is passed
  // (legacy behavior); above it only the linkTopK lexically-relevant candidates ride the prompt.
  // linkEnabled=false is the kill switch back to the exact legacy path.
  linkEnabled: envBool("LATTICE_LINK_ENABLED", true),
  linkFullListMax: envInt("LATTICE_LINK_FULL_LIST_MAX", 300),
  linkTopK: envInt("LATTICE_LINK_TOP_K", 40),
  linkDirectoryTtlMs: envInt("LATTICE_LINK_TTL_MS", 5 * 60_000),
  // Dynamic salience (in-memory attention signal; ephemeral, NEVER an input to mutation decisions).
  salienceHalflifeHours: envFloat("LATTICE_SALIENCE_HALFLIFE_HOURS", 6),
  salienceMentionWeight: envFloat("LATTICE_SALIENCE_MENTION_WEIGHT", 0.6),
  salienceQueryWeight: envFloat("LATTICE_SALIENCE_QUERY_WEIGHT", 0.4),
  salienceMaxTracked: envInt("LATTICE_SALIENCE_MAX_TRACKED", 5000),
  salienceSpikeThreshold: envFloat("LATTICE_SALIENCE_SPIKE_THRESHOLD", 0.3),
  // T5 alerting: revert-rate alert fires at/above this weekly rate (0 disables); cost alert fires
  // when the projected $/day exceeds this (0 disables). Per-lane $ rates live in llm-telemetry
  // (LATTICE_COST_PER_MTOK_EXTRACTION / _JUDGE / _EMBEDDING, default 0 = free/local).
  revertAlertRate: envFloat("LATTICE_REVERT_ALERT_RATE", 0.1),
  costAlertUsdPerDay: envFloat("LATTICE_COST_ALERT_USD_PER_DAY", 0),
  // Skills layer (MVP): low-cadence mining of recurring decision-rules (procedures) from messages.
  skillsMiningIntervalMs: envInt("LATTICE_SKILLS_MINING_INTERVAL_MS", 60 * 60_000),
  skillsMiningSampleSize: envInt("LATTICE_SKILLS_MINING_SAMPLE_SIZE", 30),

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
  // A confirmed DISTINCT verdict is memoized so settled pairs aren't re-judged every cycle — but NOT
  // forever, or a single wrong DISTINCT is permanent. After this TTL the memo expires and the pair is
  // re-judged (self-correcting); a re-confirmed DISTINCT refreshes the clock.
  distinctMemoTtlMs: envInt("LATTICE_DISTINCT_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),
  // When the dedup judge rules DISTINCT but structural similarity is at/above this, surface the pair
  // as a :HealProposal for human review instead of silently keeping it split forever — the judge is
  // deliberately conservative on ambiguous aliases ("Metrics Service" vs "Metrics API").
  dedupReviewSimThreshold: envFloat("LATTICE_DEDUP_REVIEW_SIM", 0.9),
  // --- Sub-quadratic dedup blocking (ANN/LSH) — OPT-IN, default OFF. ---
  // The full (non-incremental) candidate pass is O(n²) all-pairs cosine — the bulk-bootstrap wall
  // (~hours @100k; see docs/subsystems/SCALE.md). With this ON, a random-hyperplane LSH index over
  // embeddings generates only near-neighbour pairs (∪ the EXACT lexical buckets), making the pass
  // sub-quadratic. This is APPROXIMATE: a high-cosine pair with no lexical overlap that LSH misses can
  // be dropped (≈98–99% recall). A real recall tradeoff → an explicit decision, never on by default.
  // Steady-state healing (the incremental dirty-set path) is unaffected; this only changes the full pass.
  dedupAnnEnabled: envBool("LATTICE_DEDUP_ANN", false),
  dedupAnnTables: envInt("LATTICE_DEDUP_ANN_TABLES", 8), // L: more tables → higher recall, more work
  dedupAnnBits: envInt("LATTICE_DEDUP_ANN_BITS", 16), // K: bits/table → smaller buckets, lower recall
  dedupAnnMaxBucket: envInt("LATTICE_DEDUP_ANN_MAX_BUCKET", 512), // cap per-bucket pairs (anti-blowup)

  // --- Dedup active-node cache (scope-before-load) — EXACT, default ON. ---
  // readActiveNodes() pulled EVERY active node + its embedding from Memgraph every cycle (~800MB at
  // 100k×1024-dim — the soak's dominant steady-state cost) even when only a few nodes changed. The
  // cache keeps the active NodeRows in process and each cycle re-reads only the dirty SCOPE nodes
  // (evicting tombstoned ones), so the per-cycle DB read tracks churn, not graph size. Candidate
  // output is IDENTICAL (same nodes/labels/embeddings) — a pure I/O win, not a recall change. The DB
  // stays the source of truth; a full re-warm every N cycles self-corrects any missed change.
  dedupCacheEnabled: envBool("LATTICE_DEDUP_CACHE", true),
  dedupCacheRewarmCycles: envInt("LATTICE_DEDUP_CACHE_REWARM_CYCLES", 50),

  // --- Entity resolution observability (Rudolfo §3, P0 Phase A) ---
  // Every identity decision (remap / ambiguous / anchor-conflict) writes a :ResolveEvent audit,
  // mirroring :HealEvent. The log self-trims to the newest N so it can't grow unbounded once comms
  // connectors start attaching anchors (one event per anchor-bearing commit).
  resolveEventRetention: envInt("LATTICE_RESOLVE_EVENT_RETENTION", 2000),
  // Ambiguous-anchor pairs (a node whose anchors matched MULTIPLE existing entities — the graph already
  // held duplicates) are handed to the dedup backstop as top-priority, anchor-corroborated candidates
  // (§3.4). This caps how many such candidates the dedup healer injects ahead of similarity pairs per
  // cycle; the rest wait for the next cycle (they are never dropped, only deferred).
  anchorDedupBatch: envInt("LATTICE_ANCHOR_DEDUP_BATCH", 100),

  // --- Tier 2 resolution: async judge-gated SAME_AS (Rudolfo §3.4, P0 Phase B) ---
  // Entities committed WITHOUT a Tier-1 strong-anchor resolution stage a durable :Mention (the
  // :BrainTask pattern). A low-cadence, OFF-LOCK worker pulls pending mentions, generates weak-signal
  // candidates (normalized-name / alias / embedding), and calls judgeSameEntity — a confirmed match
  // merges through the standard dedup-merge machinery (reversible). The judge NEVER runs in the mutation
  // lock (v1's mistake, reversed against measured judge-lane saturation). Kill switch stops both the
  // minting and the worker.
  resolveTier2Enabled: envBool("LATTICE_RESOLVE_TIER2_ENABLED", true),
  resolveWorkerIntervalMs: envInt("LATTICE_RESOLVE_WORKER_INTERVAL_MS", 45_000),
  // Judge calls per worker cycle (the scarce lane) and mentions drained per cycle (candidate-less
  // mentions cost no judge call, so the mention cap bounds the cheap work; the budget bounds the LLM).
  resolveWorkerBudget: envInt("LATTICE_RESOLVE_WORKER_BUDGET", 15),
  resolveWorkerBatch: envInt("LATTICE_RESOLVE_WORKER_BATCH", 50),
  // Embedding cosine at/above which a name-overlapping entity is a weak-signal MERGE candidate worth a
  // judge call (name-exact / alias hits are candidates regardless of embedding).
  resolveSimThreshold: envFloat("LATTICE_RESOLVE_SIM_THRESHOLD", 0.85),
  // Tier-3 defer floor (Rudolfo §3.4): a candidate scoring in [deferThreshold, simThreshold) is too weak
  // to auto-judge but too strong to silently ignore — the mention is DEFERRED to the human review queue
  // instead of resolving to a (possibly duplicate) new entity. Must be < resolveSimThreshold.
  resolveDeferThreshold: envFloat("LATTICE_RESOLVE_DEFER_THRESHOLD", 0.72),
  // Max weak-signal candidates fetched per mention (bounds the cosine scan to name-overlapping entities).
  resolveCandidateMax: envInt("LATTICE_RESOLVE_CANDIDATE_MAX", 25),
  // A confident SAME-ENTITY DISTINCT verdict is memoized (own memo, not the dedup one) with this TTL so a
  // settled mention-pair isn't re-judged; expiry self-corrects a wrong split.
  sameEntityMemoTtlMs: envInt("LATTICE_SAME_ENTITY_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),
  // Retry ceiling before a mention goes to the DLQ (a judge that keeps erroring never blocks the queue).
  maxMentionAttempts: envInt("LATTICE_MAX_MENTION_ATTEMPTS", 5),

  // --- Timeline healer ---
  // Max supersession-judge LLM calls per cycle. Retirement only happens on a confirmed
  // SUPERSEDES verdict, so multi-valued relations (a source legitimately related to many
  // targets) are never falsely retired.
  timelineBudgetPerCycle: envInt("LATTICE_TIMELINE_BUDGET_PER_CYCLE", 25),
  // A COEXISTS verdict is memoized so the pair isn't re-judged every cycle — but not FOREVER, or an
  // ambiguous owner stays stuck. After this TTL the memo expires and the pair is re-judged (and the
  // memo's clock resets if it's still COEXISTS).
  coexistMemoTtlMs: envInt("LATTICE_COEXIST_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),

  // --- Redundancy healer ---
  // Max redundancy-judge LLM calls per cycle. Parallel different-type edges on the same pair
  // are collapsed only when an LLM confirms they mean the same thing (else kept as-is).
  redundancyBudgetPerCycle: envInt("LATTICE_REDUNDANCY_BUDGET_PER_CYCLE", 25),
  // TTL for NonRedundant (DISTINCT-relation) memos — re-judge settled pairs after a window so a wrong
  // "these are distinct facts" verdict self-corrects instead of being permanent.
  nonRedundantMemoTtlMs: envInt("LATTICE_NONREDUNDANT_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),

  // --- Health / control server ---
  healthPort: envInt("LATTICE_HEALTH_PORT", 8088),
  // Interface the daemon's HTTP API binds to. Default 127.0.0.1 so the control plane is NOT exposed
  // to the network — only the local gateway (BFF) can reach it. Set to "0.0.0.0" only if you
  // deliberately want it reachable off-host (not recommended; put the gateway in front instead).
  apiBindHost: envStr("LATTICE_API_BIND_HOST", "127.0.0.1"),
  // Shared secret the gateway must present (Authorization: Bearer <token>) on every API request.
  // When empty, the API is UNAUTHENTICATED (legacy/dev behavior — the canvas can hit it directly).
  // Set it (and give the same value to the gateway) to seal the daemon: every route then 401s
  // without the token. The gateway is then the only client that can talk to the daemon.
  controlToken: envStr("LATTICE_CONTROL_TOKEN", ""),

  // --- Daily ingestion batching (the daily path collects important messages and extracts them in
  // ONE call instead of one-call-per-message — the fix for the soak's ingest backlog). The batch
  // flushes on a HYBRID trigger: dailyBatchSize messages accumulated OR the oldest waiting message
  // exceeds dailyBatchMaxWaitMs. Messages are batched per document_date to preserve the temporal
  // ordering the timeline healer depends on. ---
  dailyBatchSize: envInt("LATTICE_DAILY_BATCH_SIZE", 15),
  dailyBatchMaxWaitMs: envInt("LATTICE_DAILY_BATCH_MAX_WAIT_MS", 30_000),
  dailyBatchIntervalMs: envInt("LATTICE_DAILY_BATCH_INTERVAL_MS", 5_000),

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
  // Agents' own episodic memory lives in a SEPARATE collection (isolated from the world RAG + brain).
  agentMemoryCollection: envStr("LATTICE_AGENT_MEMORY_COLLECTION", "lattice_agent_memory"),
  // Global sensemaking: community summaries live in their own collection (routed to for "global" queries).
  communitiesCollection: envStr("LATTICE_COMMUNITIES_COLLECTION", "lattice_communities"),
  // /graph is polled frequently by the frontend; cache the projection briefly to coalesce rapid polls.
  graphCacheTtlMs: envInt("LATTICE_GRAPH_CACHE_TTL_MS", 1000),
  // Bound the /graph payload: return at most this many nodes (freshest-first) + their induced edges,
  // with total counts. A browser canvas can't render a 100k-node graph; this keeps the poll O(cap).
  graphViewMaxNodes: envInt("LATTICE_GRAPH_VIEW_MAX_NODES", 1500),
  embeddingDim: envInt("LATTICE_EMBEDDING_DIM", 1024), // nv-embedqa-e5-v5 = 1024
  // Smaller chunks keep a buried single-sentence fact from being averaged away inside a large,
  // filler-heavy chunk (the benchmark's needle failed at 2400 because one vector summarized ~2400
  // chars of mostly-filler). ~800 chars (a few sentences) keeps each chunk's embedding focused so
  // needles stay retrievable; niceBreak still prefers sentence/paragraph boundaries.
  chunkChars: envInt("LATTICE_CHUNK_CHARS", 800),
  chunkOverlap: envInt("LATTICE_CHUNK_OVERLAP", 120),
  retrieveTopK: envInt("LATTICE_RETRIEVE_TOPK", 6),
  // Minimum cosine score for a passage to count as relevant (drops junk on weak matches).
  retrieveMinScore: envFloat("LATTICE_RETRIEVE_MIN_SCORE", 0.4),
  // Multi-hop GraphRAG: how many hops out from the seed entities to assemble a connected subgraph
  // (1 = the old behavior), and a hard cap on collected nodes so a hub can't explode the context.
  retrieveHops: envInt("LATTICE_RETRIEVE_HOPS", 2),
  retrieveMaxNodes: envInt("LATTICE_RETRIEVE_MAX_NODES", 60),
  // How the brain decides what to deeply study: 'hybrid' (heuristic first; LLM only on borderline —
  // the cheap default), 'llm' (judge gate on every doc), 'heuristic' (length/keywords, zero LLM),
  // 'all' (study everything), or 'off' (RAG only, no auto brain extraction).
  importanceMode: envStr("LATTICE_IMPORTANCE_MODE", "hybrid"),
  // Heuristic gate: docs shorter than this (chars) with no keyword hit are treated as chatter.
  importanceMinChars: envInt("LATTICE_IMPORTANCE_MIN_CHARS", 80),
  // Per-deployment importance lexicon (domain-generality, Rudolfo Ceze §4.2): comma-separated extra
  // keyword stems seeded at configure-time for the customer's domain (a clinic might add
  // "protocol,triage,discharge,formulary"). Additive to the built-in generic list; the learned-keywords
  // loop grows it further from judge-confirmed borderline messages. Lattice serves ANY organization —
  // the built-in tech-ops stems are a default lexicon, not an assumption.
  importanceKeywordsExtra: envStr("LATTICE_IMPORTANCE_KEYWORDS_EXTRA", "")
    .split(",")
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 1),
  // Self-growing keywords: a mined signal word is promoted into the cheap keyword check after it has
  // recurred this many times in LLM-confirmed-important borderline messages (fewer LLM calls over time).
  keywordPromoteThreshold: envInt("LATTICE_KEYWORD_PROMOTE_THRESHOLD", 3),
  // Summarize docs longer than this (chars) before brain extraction (high-signal, cheaper).
  summarizeOverChars: envInt("LATTICE_SUMMARIZE_OVER_CHARS", 6000),

  // --- Answer grounding guard (deterministic anti-hallucination on /ask) ---
  // After the answer LLM synthesizes, a FREE post-check (no extra LLM call — the judge lane is the
  // throughput bottleneck) flags name-like tokens in the answer that appear in NO source, graph fact,
  // or the question (the "Sam Torres" failure: a surname the graph never held). When any are found the
  // answer's confidence is multiplied by answerUngroundedPenalty and the terms surface on the Answer —
  // a SIGNAL, never a rewrite/block. Off = trust the (hardened) prompt alone.
  answerGroundingGuard: envBool("LATTICE_ANSWER_GROUNDING_GUARD", true),
  answerUngroundedPenalty: envFloat("LATTICE_ANSWER_UNGROUNDED_PENALTY", 0.5),

  // --- Knowledge-source provenance ---
  // Default trust weight (0..1) per source class. Every node/edge/chunk records the class + authority
  // of the source that asserted it; "best source wins" on conflict (an SOP outranks a Slack guess).
  // Bulk path defaults to 'doc', daily path to 'comms'.
  sourceAuthorityDefaults: {
    structured: envFloat("LATTICE_AUTHORITY_STRUCTURED", 1.0),
    doc: envFloat("LATTICE_AUTHORITY_DOC", 0.8),
    comms: envFloat("LATTICE_AUTHORITY_COMMS", 0.4),
    external: envFloat("LATTICE_AUTHORITY_EXTERNAL", 0.2),
    // Agent-proposed memory enters at the lowest tier (quarantined) — only the promoter+judge
    // pipeline (deferred) can ever commit it to the brain, and best-source-wins keeps it below SOPs.
    agent: envFloat("LATTICE_AUTHORITY_AGENT", 0.2),
    // Brain-DERIVED edges (the reasoner). LOWEST of all so any stated fact — even a chat guess —
    // outranks an inference, and a later stated assertion promotes the inferred edge to a fact.
    inferred: envFloat("LATTICE_AUTHORITY_INFERRED", 0.15),
  } as Record<string, number>,

  // --- Reasoner (the inference + belief-revision layer) ---
  // Master switch for the "dangerous" derived-knowledge layer. Off = brain only stores what it's told.
  reasonerEnabled: envBool("LATTICE_REASONER_ENABLED", true),
  // Max inference-judge LLM calls per heal cycle (derived edges are only committed on a confirmed
  // verdict, so this caps cost like the other healer budgets).
  reasonerBudgetPerCycle: envInt("LATTICE_REASONER_BUDGET_PER_CYCLE", 20),
  // TTL for rejected-inference memos (:RejectedInference). Like the dedup/timeline memos, a settled
  // rejection is re-judged after this window so a wrong/low-confidence "not inferable" verdict
  // self-corrects instead of suppressing a real inference forever.
  reasonerMemoTtlMs: envInt("LATTICE_REASONER_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),
  // Max contradiction-judge LLM calls per heal cycle.
  contradictionBudgetPerCycle: envInt("LATTICE_CONTRADICTION_BUDGET_PER_CYCLE", 20),
  // §2.2 argumentation: a confirmed conflict whose sides have SIMILAR authority is LINKED as an open
  // :Contradiction (per-side :Argument records + a CONTRADICTS marker edge) instead of retiring one —
  // a legitimate disagreement is information, not noise. Retirement still wins when one side clearly
  // outranks the other (authority gap >= the threshold). Gap 0 restores always-retire; the enable
  // flag is the kill-switch back to pre-argumentation behavior.
  contradictionLinkEnabled: envBool("LATTICE_CONTRADICTION_LINK_ENABLED", true),
  contradictionRetireAuthorityGap: envFloat("LATTICE_CONTRADICTION_RETIRE_GAP", 0.2),

  // --- Cardinality constraints (event-driven ownership-transfer detection) ---
  // Single-holder relations (a System has one RESPONSIBLE_FOR owner) get a structural breach check at
  // commit time; the heal loop resolves open breaches FIRST every cycle, bypassing the dirty-scope/idle
  // heuristics so a genuine transfer is never starved. The judge still confirms each retirement.
  cardinalityEnabled: envBool("LATTICE_CARDINALITY_ENABLED", true),
  // Max breaches resolved per heal cycle (each may issue a few judge calls). Breaches are rare.
  cardinalityBudgetPerCycle: envInt("LATTICE_CARDINALITY_BUDGET", 10),

  // --- Formal integrity constraints (§2.5, declarative business rules) ---
  // Data-driven :IntegrityConstraint rules (required_edge / forbidden_edge) checked on their own loop;
  // violations are REPORTED as :ConstraintViolation records (auto-resolve when fixed), never repaired.
  constraintsEnabled: envBool("LATTICE_CONSTRAINTS_ENABLED", true),
  constraintIntervalMs: envInt("LATTICE_CONSTRAINT_INTERVAL_MS", 5 * 60_000),
  // Per-constraint findings cap per sweep. A truncated sweep skips auto-resolution for that
  // constraint (resolving what we didn't re-check would be a silent lie).
  constraintMaxPerSweep: envInt("LATTICE_CONSTRAINT_MAX_PER_SWEEP", 100),

  // --- Event-driven heal wake (§2.4 lite) ---
  // An ingest/brain commit wakes the heal loop (debounced, coalescing) so healing reacts in ~1-2s
  // instead of waiting out healIntervalMs; the interval timer remains the catch-up sweep.
  healWakeEnabled: envBool("LATTICE_HEAL_WAKE_ENABLED", true),
  healWakeDebounceMs: envInt("LATTICE_HEAL_WAKE_DEBOUNCE_MS", 1500),

  // --- Smarter heal loop ---
  // Incremental healing: only judge regions touched since the last cycle (dirty-set scoping). The
  // graph is still scanned (cheap, in-memory), but scarce LLM judge calls are spent only where the
  // graph actually changed. Off = every healer judges the whole graph every cycle (legacy).
  healIncrementalEnabled: envBool("LATTICE_HEAL_INCREMENTAL", true),
  // Risk-proportional judging: high-stakes candidates (high authority / high degree) are judged this
  // many times and decided by majority — the judge runs at temperature, so re-sampling surfaces
  // disagreement on genuinely ambiguous mutations. 1 = no escalation.
  healEscalateSamples: envInt("LATTICE_HEAL_ESCALATE_SAMPLES", 3),
  // Oscillation damper: a single target_ref healed this many times within the window is "flapping"
  // and gets FROZEN (healers skip it) and flagged for human review.
  healFlapThreshold: envInt("LATTICE_HEAL_FLAP_THRESHOLD", 5),
  healFlapWindowMs: envInt("LATTICE_HEAL_FLAP_WINDOW_MS", 24 * 60 * 60_000),

  // --- Temporal reasoning (knowledge-decay statistics) ---
  // Low-cadence pass that measures how long facts of each (edge-type, source-class) actually live
  // (from retired edges) and stores the median as a :DecayStat. Feeds confidence recency + proactive
  // staleness. Read-only w.r.t. graph facts.
  decayStatIntervalMs: envInt("LATTICE_DECAY_STAT_INTERVAL_MS", 6 * 60 * 60_000),
  // Minimum retired-edge samples before a (type,class) decay median is trusted enough to use.
  decayMinSamples: envInt("LATTICE_DECAY_MIN_SAMPLES", 5),
  // D1 proactive staleness: a fact is "probably stale" once it has lived staleFactor x the measured
  // median lifespan for its (edge-type, source-class); cap flagged facts per insights sweep.
  staleFactor: envFloat("LATTICE_STALE_FACTOR", 2),
  staleMaxPerSweep: envInt("LATTICE_STALE_MAX_PER_SWEEP", 10),
  // D2 change velocity: flag an entity whose facts were asserted/retired >= minChanges times inside
  // the window ("the payment flow changed 4x in 30 days"). Purely structural over bitemporal edges.
  velocityWindowDays: envInt("LATTICE_VELOCITY_WINDOW_DAYS", 30),
  velocityMinChanges: envInt("LATTICE_VELOCITY_MIN_CHANGES", 4),
  // D2 knowledge silo: an entity with >= this many facts, all from ONE source class, is silo'd.
  siloMinDegree: envInt("LATTICE_SILO_MIN_DEGREE", 4),
  // D2 info-flow lag: flag when one source class's newest fact trails another's by >= this many days.
  infoFlowLagDays: envInt("LATTICE_INFOFLOW_LAG_DAYS", 21),
  // D6 knowledge-gap reports: the loop ticks daily; a new report is generated when the newest one is
  // older than reportPeriodDays (weekly digest by default).
  reportIntervalMs: envInt("LATTICE_REPORT_INTERVAL_MS", 24 * 60 * 60_000),
  reportPeriodDays: envInt("LATTICE_REPORT_PERIOD_DAYS", 7),
  // Fallback recency half-life (days) when no per-(type,class) :DecayStat is available yet.
  recencyHalflifeDays: envInt("LATTICE_RECENCY_HALFLIFE_DAYS", 180),

  // --- Uncertainty calibration (closed-loop) ---
  // The confidence scorer's raw output is mapped through an empirical calibration curve built from
  // ground-truth signals (reverts = wrong; settled heals + eval matches = right). GUARDED: a bin only
  // adjusts once it has >= calibrationMinBinSamples, the shift is capped at +/- calibrationMaxShift,
  // and it falls back to identity when sparse — so a thin/bad curve can never distort all confidence.
  calibrationEnabled: envBool("LATTICE_CALIBRATION_ENABLED", true),
  calibrationBucketCount: envInt("LATTICE_CALIBRATION_BUCKETS", 10),
  calibrationMinBinSamples: envInt("LATTICE_CALIBRATION_MIN_BIN_SAMPLES", 20),
  calibrationMaxShift: envFloat("LATTICE_CALIBRATION_MAX_SHIFT", 0.25),
  calibrationIntervalMs: envInt("LATTICE_CALIBRATION_INTERVAL_MS", 60 * 60_000),
  // Days a confirmed (non-reverted) heal must survive before it counts as a "correct" ground-truth point.
  calibrationSettleDays: envInt("LATTICE_CALIBRATION_SETTLE_DAYS", 7),
  // Skills act-vs-defer: a procedure executes only when its CALIBRATED confidence clears the conformal
  // threshold (the smallest cutoff whose empirical error <= target); else it defers to a human.
  skillConformalThreshold: envFloat("LATTICE_SKILL_CONFORMAL_THRESHOLD", 0.7),
  conformalTargetErrorRate: envFloat("LATTICE_CONFORMAL_TARGET_ERROR_RATE", 0.1),

  // --- Causal reasoning ---
  // Derives a causal subgraph: links a change (an INTERVENTION edge or a timeline retirement) to a
  // later change in a downstream dependent, judge-confirmed, at lowest authority. Same atomic/audited/
  // reversible discipline as the other healers.
  causalEnabled: envBool("LATTICE_CAUSAL_ENABLED", true),
  causalIntervalMs: envInt("LATTICE_CAUSAL_INTERVAL_MS", 10 * 60_000),
  // A downstream change must occur within this many days AFTER a cause to be a causal-link candidate.
  causalWindowDays: envInt("LATTICE_CAUSAL_WINDOW_DAYS", 30),
  // Max causal-judge LLM calls per cycle.
  causalBudgetPerCycle: envInt("LATTICE_CAUSAL_BUDGET_PER_CYCLE", 15),
  // TTL for non-causal memos (:NonCausalPair) — same self-correction window as the other healer memos.
  causalMemoTtlMs: envInt("LATTICE_CAUSAL_MEMO_TTL_MS", 7 * 24 * 60 * 60_000),

  // --- Sentinels ---
  // Open-ended validity marker for currently-active edges.
  validToInfinity: "Infinity",
} as const;

/**
 * Runtime overrides for the hot-reloadable ("live-tunable") subset of config.
 *
 * The control console can change knobs like batch sizes, intervals, and thresholds WITHOUT a daemon
 * restart. Those changes land here, and the `config` Proxy below overlays them on the env-derived
 * `base` — so every existing `config.x` read site sees the new value on its next read, with zero
 * call-site changes. Only keys vetted by the tunables registry (`runtime-config.ts`) are ever put
 * here; restart-required keys (ports, model endpoints, DB URLs) are never overlaid at runtime.
 */
const runtimeOverrides: Record<string, number | string | boolean> = {};

/** Merge live overrides (called at boot from the persisted :LatticeConfig node, and on each update). */
export function applyRuntimeOverrides(patch: Record<string, number | string | boolean>): void {
  for (const [k, v] of Object.entries(patch)) runtimeOverrides[k] = v;
}

/** Drop a single override, reverting that key to its env/default base value. */
export function clearRuntimeOverride(key: string): void {
  delete runtimeOverrides[key];
}

/** Snapshot of the currently-applied live overrides. */
export function currentOverrides(): Record<string, number | string | boolean> {
  return { ...runtimeOverrides };
}

/**
 * The config every module imports. Reads overlay `runtimeOverrides` on top of `base`, so a knob the
 * console changes is reflected immediately at the next read. Typed as the base so all literal/static
 * types (e.g. validToInfinity: "Infinity") are preserved and no read site needs to change.
 */
export const config = new Proxy(base, {
  get(target, prop, receiver) {
    if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(runtimeOverrides, prop)) {
      return runtimeOverrides[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
}) as typeof base;

export type Config = typeof base;
