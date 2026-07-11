# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Project Lattice — a 24×7 self-healing **hybrid GraphRAG "company brain."** A long-running daemon ingests text, extracts a knowledge graph into **Memgraph** (the "brain"), indexes full text into **Qdrant** (RAG), and continuously **self-heals** the graph (retires superseded facts, merges duplicates) — every change atomic, audited, and reversible. TypeScript monorepo run entirely through `tsx` (no build step): `packages/core` is the daemon, `packages/frontend` is a React/XYFlow canvas that visualizes the live graph.

## Documentation map (read these for context)

Start here, then dive into whichever doc matches the task. Keep these current as the project moves. The
full set lives under [`docs/`](docs/README.md) (grouped: `product/`, `architecture/`, `roadmap/`,
`subsystems/`); only `README.md` and `CLAUDE.md` stay at the repo root.

| Doc | What it's for | Read it when |
|---|---|---|
| **[VISION.md](docs/product/VISION.md)** | The product vision — the *why*, the moat, the three layers, the commercial model, the long arc. | You need the big picture / product intent. |
| **[ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md)** | How the platform *actually works* end-to-end — data flow, the two ingestion paths, model lanes, the self-healing engine, reasoning layer, control plane, agents, durability. | You want to understand the running mechanics in depth. |
| **[RUDOLFO_CEZE.md](docs/architecture/RUDOLFO_CEZE.md)** | The **base constitution** (v2, validated 2026-07-11): the layered base (Ingest→Resolve→Extract→Heal→Serve + Adapt/Govern), the Mention/Entity identity model, the 20 invariants, the P0–P5 migration path, and the Prime Directive with concrete validation exit gates (§0.1). Corrections to v1 carry ⚖︎ RESOLUTION (v2) notes. | You're changing the base architecture, adding a layer-crossing feature, or need the invariants. **Read before architectural decisions.** |
| **[README.md](README.md)** | What's built today + how to run it (quick start, API surface, config, honest status). | You're setting up, running, or want the feature inventory. |
| **CLAUDE.md** (this file) | The engineering map — architecture, invariants, gotchas, key env vars, commands. | Every session. The single source for "how the code works." |
| **[ROADMAP.md](docs/roadmap/ROADMAP.md)** | The 8.5→9.5 roadmap from the architecture + product audit: Tier-1/2 reasoning capabilities (causal, temporal, uncertainty, explainability, ontology, argumentation…) and the product tier (connectors, permissions, query UI, admin, executable procedures). Shipped foundation collapsed into §0. | You're picking up roadmap work or want design rationale. |
| **[OPEN_ISSUES.md](docs/roadmap/OPEN_ISSUES.md)** | The developer/agent-facing **open-issues register + real-data validation playbook**: each issue as symptom → code location → how to measure → fix → acceptance, led by the #1 unproven risk (never run on real company data at volume; extraction accuracy, healing convergence, and LLM throughput/cost all untested). | You're picking up the work and want "what's actually broken and what to do next." **Read before adding features.** |
| **[REALDATA_VALIDATION.md](docs/roadmap/REALDATA_VALIDATION.md)** | Record of the **first real-data run** (15 real oss-security threads): extraction/healing/answer results (effectively 10/11, zero hallucinations), the honest feature-coverage map, and the **judge-lane throughput bottleneck — I-1 now *measured*, not suspected**. | You want the honest "does it work on real data?" evidence, or to reproduce the run. |
| **[HEALER_IMPROVEMENTS.md](docs/subsystems/HEALER_IMPROVEMENTS.md)** | The self-healing layer's optimization log + the heal-quality eval (`npm run eval:heal`, suites A–D) and scorecard. | You're touching healers or the heal eval. |
| **[SCALE.md](docs/subsystems/SCALE.md)** | The scale-proofing workstream — the free scale harness (`npm run scale`), measured findings (the dedup O(n²) wall + ~18h@100k), and the fixes. | You're working on scale / volume / perf. |
| **[TIER1_REASONING.md](docs/subsystems/TIER1_REASONING.md)** | The Tier-1 reasoning layer (causal/temporal/uncertainty/explainability): build record, test plan (incl. the live "go all-out" checklist), and an honest "works-now vs latent vs unproven" assessment. | You're touching the reasoning layer or about to test it on the live stack. |
| **[CORE_INFRASTRUCTURE_ASSESSMENT.md](docs/architecture/CORE_INFRASTRUCTURE_ASSESSMENT.md)** | Honest, no-hype evaluation of the core infra (what's solid, the gaps, priority order). | You want a grounded "where do we really stand" read. |
| **[CHARLES_MINSKY.md](docs/architecture/CHARLES_MINSKY.md)** *(proposed)* | The next-generation cognitive stratum — frames, competitive hypotheses, dreaming, salience, metamemory, speciation. **Not implemented**; gated on scale + connectors. | You're thinking about the long-term cognitive layer (post-foundation). |
| **[packages/agents/README.md](packages/agents/README.md)** | The agent layer's contract (`agents → core`, one-way) and how to add an agent. | You're working in `packages/agents`. |

`packages/*/src/**/skill/skill.md` files are **functional prompts** the agents load at runtime, not human docs — don't treat them as documentation.

## Commands

- Run the daemon (main entry): `npm run daemon`
- Seed sample data: `npm run demo`
- Ingest one document: `npm run ingest -- "<text>" [YYYY-MM-DD]`
- Bulk backfill a file/folder: `npm run backfill -- <path>`
- Import a Slack export: `npm run connect:slack -- <dir>` · Notion export: `npm run connect:notion -- <dir>` · emails (.eml dir / .mbox): `npm run connect:email -- <path>`
- Map a **structured** export (CSV/JSON) straight into the graph — **no LLM extraction**: `npm run connect:structured -- <data.csv|json> <mapping.json>` (source class 2, authority 1.0; schema→graph via a small declarative spec — `ingest-structured.ts`)
- Wipe graph + Qdrant for a clean slate: `npm run reset`
- **Back up the whole graph:** `npm run backup [-- <path.json>]` (every label + rel + prop; triggers Qdrant snapshots). **Restore:** `npm run restore -- <path.json> --yes` (replaces the graph; `--yes` required to wipe a non-empty one).
- Frontend canvas: `npm run dev:frontend` (Vite; polls the daemon's `/graph`)
- Tests: `npm test` (vitest). Watch: `npm run test:watch`
- Single test file: `npx vitest run packages/core/test/unit.test.ts`
- Single test by name: `npx vitest run -t "<test name>"`
- Typecheck (there is **no lint script**): `npx tsc --noEmit`
- Accuracy eval: `npm run eval`

DB-integration tests are **gated** because they run heal passes that mutate a whole graph. Run them only against a **throwaway** Memgraph:

```
LATTICE_RUN_DB_TESTS=1 LATTICE_BOLT_URL=bolt://localhost:7688 npx vitest run
```

Config is entirely env-driven (`.env`, loaded via tsx `--env-file=.env`).

## Services (docker-compose.yml — `docker compose up -d`)

- **Memgraph** (Bolt) on `7687`, container `lattice-memgraph`, `IN_MEMORY_TRANSACTIONAL`
- **Qdrant** on `6333` (REST) / `6334` (gRPC), container `lattice-qdrant`
- **Memgraph Lab** UI on `3000`, container `lattice-lab`

## Architecture (the big picture)

Single supervised process: `packages/core/src/daemon.ts`. It starts non-overlapping, self-rescheduling loops via `Scheduler` (`scheduler.ts`), plus an HTTP server. The loops:

- **ingest** (`ingest.ts`) — drains the durable `:IngestDoc` inbox; RAG-indexes every doc immediately, then runs a cheap importance gate (`rag/importance.ts`); important docs are parked as `status:'ready_brain'`.
- **ingest-brain** (`ingest.ts` → `drainBrainBatchOnce`) — collects `ready_brain` docs of the **same `document_date`** and extracts them in **one call per batch** (hybrid flush on `dailyBatchSize` or `dailyBatchMaxWaitMs`). This is what keeps the daily path off a one-call-per-message backlog.
- **brain** (`brain-drain.ts`) — async extraction of fact-bearing chunks flagged by the bulk path (`:BrainTask` queue).
- **heal** (`healers/index.ts` → `runAllHealers`) — every 60s runs **timeline → dedup → redundancy → integrity**, in that order. **Event-driven (§2.4 lite):** every commit also *wakes* this loop (`Scheduler.wake` via `events.ts`, debounced `LATTICE_HEAL_WAKE_DEBOUNCE_MS`=1.5s, coalescing, non-overlap preserved) so healing reacts in ~1–2s; the 60s timer is the catch-up sweep.
- **causal** (`healers/causal.ts` → `runCausalAnalysis`) — derives a causal subgraph: links an intervention/retirement on X to a later change in a downstream dependent Y, judge-gated, written as a lowest-authority `(:LatticeNode)-[:CAUSES]->(:LatticeNode)`.
- **resolve** (`resolve-worker.ts` → `runResolvePass`) — Rudolfo §3.4 **Tier 2**: drains the durable `:Mention` queue (entities committed without a Tier-1 strong-anchor resolution), generates weak-signal candidates (normalized-name / alias / embedding), and calls `judgeSameEntity` **off-lock** — a confirmed MATCH merges through the standard dedup-merge machinery + a bitemporal `SAME_AS` record (reversible). Judge down ⇒ mentions stay `pending` (retry→DLQ); commits/reads never blocked.
- **decay** (`temporal.ts` → `runDecayStats`) — measures median fact lifespan per (edge-type, source-class) → `:DecayStat`; feeds a per-type recency half-life into confidence.
- **calibration** (`calibration.ts` → `runCalibrationUpdate`) — learns the empirical confidence curve (`:CalibrationBin`) from reverts (wrong) + settled heals (right); `calibratedConfidence` maps raw→calibrated, guarded.
- **report** (`insights/report.ts` → `runKnowledgeReport`) — D6 knowledge-gap digest: daily tick, generates a **deterministic (no-LLM)** weekly `:KnowledgeReport` (gaps/risks/disagreements/stale/violations/learning); `GET /report/knowledge`. D1 staleness (`detectStaleFacts`, `:DecayStat`-powered), D7 learning stats (`learning-stats.ts`, `GET /learning`), D2 change velocity, and §2.5 constraint violations feed it.
- **constraints** (`healers/constraints.ts` → `runConstraintSweep`) — §2.5 formal constraints: evaluates declarative `:IntegrityConstraint` business rules (`required_edge` / `forbidden_edge`; `cardinality_max` delegates to the `:CardinalityConstraint` breach pipeline) every 5m. **Report-only, never auto-repairs**: violations are `:ConstraintViolation` records that auto-resolve when a sweep finds the rule satisfied. `GET/POST /constraints`, `/constraints/act`, `/constraints/violations`, `/constraints/refresh`. Seeded examples ship disabled.
- **commitments** (`commitments.ts` → `runCommitmentSweep`) — durable `:Commitment` timed follow-ups (agent-memory step 4); the sweep flips overdue `pending` → `due` (surfaced, never acted on autonomously) **and resumes procedure runs parked on a WAIT step** (`executor.resumeDueRuns`). `GET/POST /commitments`, `/commitments/act`.
- **health** (`api/src/server.ts`) — `/health`, `/metrics` (incl. per-lane token/cost estimates + `entityLinking`), `/graph`, `/query?q=`, `/ask?q=`, `/alerts` (lane outages · stalled loops · revert-rate spike · cost burn), `/sources` (per-source import health), `/salience` (+`/spikes`), `/whoami`, `/audit`, `/access/rules` on port `8088`. The frontend polls `/graph` and has an **Ask-the-brain panel** (`frontend/src/AskPanel.tsx`) over `/ask`. Loop freshness is **per-loop** (`max(heartbeatStaleMs, 2× the loop's own interval)`) so 1h/6h/24h loops don't read as stalled.

**Access control v1 (`access.ts` + `api/src/access-routes.ts`):** static bearer principals from `LATTICE_TOKENS` ("token:name:role", roles viewer<editor<admin; SHA-256 digests, constant-time compare; env-read directly so tokens never surface via `/config`). **Nothing configured = legacy fully-open; once configured, unknown bearer = 401 (anonymous ≠ viewer).** Fact visibility: `:VisibilityRule {source_class → min_role}` enforced **below synthesis** in `retrieve()` (restricted passages dropped before entities seed the graph walk; graph facts filtered before the answer LLM sees them; inferred facts visible only to roles satisfying EVERY rule — fail-closed). Global/community mode is coarse-gated to the max configured rule role. Routing is **default-deny** (`requiredRoleFor`): unclassified endpoints 403; aggregates that can't be fact-filtered (`/impact` `/expertise` `/explain` `/report` `/communities`, executor) are editor-gated. `:QueryAudit` on `/ask` `/query` `/explain`, self-trimming.

**Dynamic salience (`salience.ts`):** in-memory decayed mention/query counters per entity (half-life `LATTICE_SALIENCE_HALFLIFE_HOURS`=6, lazy decay, bounded map). Commits record mentions; retrieval records query hits. Ephemeral, **never a mutation input**. `GET /salience`, `/salience/spikes`.

**Tier-1 reasoning layer (the "reasoning system" capabilities, all judge-gated/audited where they mutate):**
- **Explainability** — judges return `JudgeVerdict {verdict, confidence, reasoning, alternatives}` (`llm.ts`); stored as `reasoning_json` on `:HealEvent`. `GET /explain/:id`, `GET /ask?…&explain=true`.
- **Temporal** — point-in-time `?at=YYYY-MM-DD` on `/ask` `/query` `/graph` (filters `valid_from ≤ t < valid_to`); narrative `GET /timeline?entity=` (`temporal.ts`); decay stats `GET /decay`.
- **Uncertainty** — `computeConfidenceBreakdown` (source/agreement/recency); closed-loop calibration (`/calibration`); conformal act-vs-defer gate in `skills/howto.ts`.
- **Causal/impact** — `INTERVENTION` edge type; `impact.ts` blast-radius + prediction + read-only what-if (`GET /impact?entity=…[&predict=true][&whatif=remove]`); `:CAUSES` links surfaced in `/graph` as `causalEdges`.
- **Org intelligence (D2)** — deterministic, no-LLM: **change velocity** (`detectChangeVelocity`, edge churn over the bitemporal log → insights + digest risks), **expertise finding** (`insights/expertise.ts`, `GET /expertise?entity=` — 2× active + 1× retired facts, so past owners still rank), **knowledge silos** (`detectKnowledgeSilos` — ≥`LATTICE_SILO_MIN_DEGREE` facts all from ONE source class), and **info-flow lag** (`detectInfoFlowLag` — one class's newest fact trails another's by ≥`LATTICE_INFOFLOW_LAG_DAYS`).

**Skills layer — executable procedures (the moat, executor v1):**
- A `:Procedure` (trigger/steps/escalation, mined + human-confirmed; `skills/procedure.ts`, `mine.ts`, `howto.ts`) becomes *runnable* when it has structured `:Step` nodes (`skills/steps.ts`).
- **The executor** (`skills/executor.ts`) runs it as a state machine over five modes — **INFORM / HUMAN_ACT / AGENT_ACT / VERIFY / WAIT** (WAIT = durable multi-day timed pause: `wake_at` persisted on the run, resumed by the commitments loop, human-advance cuts it short; unparseable durations defer). The **miner can emit structured steps** (`STEP:` lines parsed fail-safe in `mine.ts`; AGENT_ACT and WAIT are deliberately un-minable) so a mined proposal is runnable the moment it's confirmed. Each step **re-resolves its variables against the live graph** at execution time (the moat: the same untouched procedure resolves to whoever owns the system *now*). **Gotchas:** resolve specs are *whitelisted/parameterized* (`r.type=$edgeType` validated vs `ALLOWED_EDGE_TYPES`) — never raw Cypher. **AGENT_ACT drafts-and-stages, then SENDS only on human approval** via the outbound layer (`skills/outbound.ts`, `dispatchAction`) — **dry-run by default** (records a `:SentAction`, no network), **idempotent** (`runId:step` id never sent twice), audited; a real Slack send (`api/connectors/slack/outbound.ts`) activates only with `SLACK_BOT_TOKEN`/`SLACK_WEBHOOK_URL`. A missing/ambiguous resolution **defers to a human** (never guesses); low-confidence procedures defer via the same conformal gate as `howto.ts`.
- **Crash-safe:** every transition persists to a durable `:ProcedureExecution` node (the `:BrainTask` pattern); `recoverProcedureRuns()` resumes in-flight runs on restart; the finished node is the audit record. API: `POST /procedures/run` `/procedures/run/advance` `/procedures/run/abort`, `GET /procedures/runs` `/procedures/run/:id`.

**Two ingestion paths, one brain + one RAG store:**
- *Daily stream*: `enqueueDocument` → `:IngestDoc` → index + gate → batched brain extraction.
- *Bulk backfill*: `cli-backfill` → `ingest-bulk.ts` → chunk + embed everything (searchable immediately) + flag fact-bearing chunks (`rag/flag.ts`) → `:BrainTask` → `brain-drain.ts`.
- **Entity linking** (`entity-linking.ts`): every extraction's entity reference list comes from `selectRelevantEntities(text)` — an event-fresh in-memory directory; **full list ≤ `LATTICE_LINK_FULL_LIST_MAX` (300, legacy behavior), top-k lexical candidates above** (no LLM/embedding in the hot path). Kill switch `LATTICE_LINK_ENABLED=false` = the old unbounded `getExistingSystemEntities` read. Semantic misses fall through to the alias table + the (event-woken) dedup healer. `entityLinking` stats on `/metrics`; see SCALE.md Finding #2.
- **Entity resolution** (`entity-resolution.ts`, Rudolfo Ceze §3 Tier 1): **pre-commit deterministic identity.** A fragment node carrying a whitelisted strong anchor (`external_refs`: email/slack_uid/crm_id/employee_id/…) is remapped to its canonical `:LatticeNode` via the UNIQUE `(:ExternalRef {key})-[:IDENTIFIES]->` index *inside the commit lock* — no LLM, no duplicate ever minted. Anchors matching **multiple** entities = ambiguous → no remap, logged, left for the dedup healer (never guesses). **Only connectors can attach anchors** — the extraction schema deliberately has no `external_refs` field, so an LLM can't hallucinate an identity anchor. The structured adapter attaches anchors from its mapping's `refs` (`ingest-structured.ts`). **Tier 2** (async judge-gated `SAME_AS`) ships in the `resolve` loop (`mentions.ts` + `resolve-worker.ts`, see the loops list); the human-defer **Tier 3** queue is the next slice.
- **Resolution observability** (`resolve-audit.ts` + `healers/anchor-candidates.ts`, §3 P0 Phase A): every identity **decision** writes a `:ResolveEvent` (I3 audit, mirrors `heal-audit.ts`; self-trims to `LATTICE_RESOLVE_EVENT_RETENTION`) capturing the remap detail, the ambiguity groups, and the **anchor conflicts** — `upsertExternalRefs` now *returns* the previously-silent skip (an anchor already owned by a different active entity), counted on `/metrics` (`resolution`). An ambiguous-anchor node's pairs (bridging node ∪ matched entities) are persisted as durable `:AnchorDupCandidate` rows; the dedup healer loads them (`LATTICE_ANCHOR_DEDUP_BATCH`) and judges them **first**, ahead of similarity candidates — anchor-corroborated, not left to lexical luck (§3.4). Still judge-gated (the anchors are in conflict); a settled verdict clears the candidate, a deferral/judge-failure retries it. A commit with no anchors is a pure no-op.

**Graph model** (`database.ts`, `extractor.ts`): `(:LatticeNode {id,type,label,embedding,status})-[:CONNECTION {type,description,document_date,doc_ts,valid_from,valid_to}]->(:LatticeNode)`. Edges are **bitemporal** — `valid_to = "Infinity"` means active; healing "retires" an edge by setting `valid_to` (never deletes). Nodes soft-delete via `status='tombstoned'` + `merged_into`. **Type system = core + periphery (§2.1, `ontology.ts`):** the core enums (`ALLOWED_NODE_TYPES` / `ALLOWED_EDGE_TYPES`, built from `CORE_NODE_TYPES`/`CORE_EDGE_TYPES` in `ontology.ts`) are fixed; **approved periphery types** (`:OntologyType`, human-reviewed via `GET /ontology` + `POST /ontology/review`) extend the extraction prompt/schema and validation live. Extraction **lenient-parses then sanitizes** (`sanitizeFragment`): an unknown type drops only its own node/edge and is recorded as an `:OntologyType` proposal with a mention counter — it no longer fails the whole fragment.

**Three independent model lanes** (separate endpoints so none share a rate limit — see Gotchas):
- *Extraction* (`extractor.ts` → `streamAndExtractGraph`): NVIDIA `moonshotai/kimi-k2.6` with `chat_template_kwargs.thinking=false`. The **only** lane on NVIDIA's ~40 RPM limit.
- *Judge* (`llm.ts` → `judgeDuplicate` / `judgeSupersession` / `judgeRedundantRelation` / `judgeImportance`): `minimax-m3:cloud` via Ollama (`LATTICE_JUDGE_BASE_URL`).
- *Embedding* (`llm.ts` → `embed` / `embedBatch`): provider-pluggable (`nvidia` / `mistral` / `ollama`).

**Self-healing invariants** (`healers/`, the heart of the system):
- **Never mutate the graph on a structural heuristic alone.** Detectors only produce *candidates*; an LLM judge must confirm semantics (SUPERSEDES vs COEXISTS, MATCH vs DISTINCT) before any change. On judge error → **fail safe**: no mutation, no memo.
- Every heal is atomic (`executeWrite`), writes a `:HealEvent` audit (`heal-audit.ts`), is reversible (`revertHeal`), and soft-deletes.
- Settled verdicts are memoized (`:CoexistPair`, `:DistinctPair`, `:NonRedundantPair`) so the 60s loop doesn't re-judge them.
- The timeline healer detects **two** supersession shapes: same-source/different-target *and* same-target/different-source (ownership transfer).
- **Argumentation (§2.2/D5):** a judge-confirmed contradiction whose sides have *similar authority* is **linked, not retired** (`contradictions.ts`): an open `:Contradiction` + per-side `:Argument` nodes + a derived `CONTRADICTS` marker edge, audited as a `contradiction_link` heal (reversible). A clear authority gap (≥ `LATTICE_CONTRADICTION_RETIRE_GAP`, 0.2) still retires best-source-wins. `CONTRADICTS` is also an extractor edge type for *stated* disagreements (materialized judge-free, excluded from timeline/redundancy candidates). Surface: `GET /contradictions`, `POST /contradictions/resolve` (`a`/`b`/`coexist`), open count on `/graph`.
- All graph **writes** (ingest commit + heal applies) go through `graphMutationLock` (`lock.ts`); detection **reads** do not take the lock.

**Durability:** Memgraph-backed inboxes (`:IngestDoc`, `:BrainTask`) make the system crash-safe without Redis. Content-hash ids are idempotent; `recoverInFlight` / `recoverBrainTasks` re-queue on restart; exhausted items go to a `failed` DLQ.

## Prototype workflow (current phase)

Test on the **live stack** and watch it in the frontend. Start each run with `npm run reset` (DETACH DELETE all + recreate the Qdrant collection) for a clean slate. (The earlier "never touch the live DB" rule is intentionally relaxed for hands-on prototype iteration.)

## Gotchas

- **Memgraph `LIMIT` must be an integer literal**, not a query param (the driver sends JS numbers as floats). Inline a trusted int: `LIMIT ${Math.floor(n)}` (see `graph-view.ts`, `ingest.ts`).
- **Memgraph: a NULL value inside a map carried through later pipeline stages silently EMPTIES a downstream `OPTIONAL MATCH`'s results** (no error). Coalesce every field of any map you `collect(...)` and keep using in the same query — use a sentinel (e.g. `-1` for a 0..1 authority) and decode in JS (see `rag/retrieve.ts graphContextMultiHop`). A null-valued map in the *final* collect before `RETURN` is fine.
- **Per-lane LLM throttle** (`throttle.ts`): three *independent* promise chains, one per lane (extraction / embedding / judge), so a free judge/embedding call no longer queues behind the rate-limited extraction lane (the old single global chain froze the soak twice). Each lane is spaced by its own interval — `LATTICE_EXTRACTION_MIN_INTERVAL_MS` (default 800ms ≈ 75 RPM, the NVIDIA-safe cap), `LATTICE_JUDGE_MIN_INTERVAL_MS` / `LATTICE_EMBEDDING_MIN_INTERVAL_MS` (default `LATTICE_LLM_MIN_INTERVAL_MS`, 350ms). **Gotcha:** extraction's default is deliberately *slower* than the global — splitting the chains means an independent extraction chain at 350ms could burst to ~170 RPM and 429; 800ms bounds the lane. 429s still get 3× backoff (`llm.ts`, `extractor.ts`). Per-lane spacing + measured latency/wait/429s surface at `GET /metrics` (`lanes`). Keep the **judge lane off the extraction provider** regardless.
- **ESM with NodeNext**: import specifiers are written `.js` but resolve to `.ts` on disk (vitest has a jsToTs plugin). Always write `./foo.js` in imports.
- **Node embeddings are stored PACKED** — a base64 Float32 string, not a list of doubles (`embedding-codec.ts`, memory diet). Always read `n.embedding` through `unpackEmbedding()` (dual-format: accepts the packed string *or* a legacy `number[]`) and write through `packEmbedding()`. A raw `r.get("embedding") as number[]` will now get a base64 string.
- **Untrusted document text is armored before extraction** (`armorUntrustedText`, T6): sentinel-wrapped with embedded markers neutralized, and the extraction prompt opens with a data-not-instructions preamble. The connectors feed untrusted text (emails/wiki), so never bypass `streamAndExtractGraph` with a hand-built extraction call.
- **`getGraphView` returns a BOUNDED slice** (`graphViewMaxNodes`, freshest-first) + `totalNodes`/`truncated`, not the whole graph — don't assume `/graph` is exhaustive at scale.
- **CI** (`.github/workflows/ci.yml`): `check` (typecheck + unit) on every push; `integration` runs the gated suite against a Memgraph service container (dead judge/embedding endpoints → fail-safe, no API cost).
- **Heal passes and DB-integration tests mutate the WHOLE graph** — only run them against data you are willing to lose.
- **Chunking** (`rag/chunk.ts`, `LATTICE_CHUNK_CHARS=800`): kept small so a single-sentence fact isn't averaged away inside a large chunk (2400 chars failed needle retrieval).
- **Don't commit unless asked.**

## Key env vars (all in `config.ts`)

`LATTICE_BOLT_URL` (7687) · `LATTICE_QDRANT_URL` (6333) · `LATTICE_HEALTH_PORT` (8088) · `LATTICE_EXTRACTION_MODEL` (kimi-k2.6) · `LATTICE_JUDGE_MODEL` / `LATTICE_JUDGE_BASE_URL` (minimax / Ollama) · `LATTICE_EMBEDDING_PROVIDER` · `LATTICE_HEAL_INTERVAL_MS` (60000) · `LATTICE_DAILY_BATCH_SIZE` (15) / `LATTICE_DAILY_BATCH_MAX_WAIT_MS` (30000) · `LATTICE_IMPORTANCE_MODE` (hybrid) · `LATTICE_IMPORTANCE_KEYWORDS_EXTRA` (empty — comma-separated per-deployment **domain lexicon** for the importance heuristic; domain-generality, e.g. a clinic seeds `protocol,triage,discharge`) · `LATTICE_CHUNK_CHARS` (800). **Tier-1 reasoning:** `LATTICE_DECAY_STAT_INTERVAL_MS` (6h) · `LATTICE_RECENCY_HALFLIFE_DAYS` (180, fallback) · `LATTICE_CALIBRATION_ENABLED` (true) / `LATTICE_CALIBRATION_MIN_BIN_SAMPLES` (20) / `LATTICE_CALIBRATION_MAX_SHIFT` (0.25) / `LATTICE_CALIBRATION_INTERVAL_MS` (1h) · `LATTICE_SKILL_CONFORMAL_THRESHOLD` (0.7) / `LATTICE_CONFORMAL_TARGET_ERROR_RATE` (0.1) · `LATTICE_CAUSAL_ENABLED` (true) / `LATTICE_CAUSAL_WINDOW_DAYS` (30) / `LATTICE_CAUSAL_INTERVAL_MS` (10m) / `LATTICE_CAUSAL_BUDGET_PER_CYCLE` (15). **Tier-2 + D2:** `LATTICE_CONSTRAINTS_ENABLED` (true) / `LATTICE_CONSTRAINT_INTERVAL_MS` (5m) / `LATTICE_CONSTRAINT_MAX_PER_SWEEP` (100) · `LATTICE_HEAL_WAKE_ENABLED` (true) / `LATTICE_HEAL_WAKE_DEBOUNCE_MS` (1500) · `LATTICE_COMMITMENT_INTERVAL_MS` (60s) · `LATTICE_VELOCITY_WINDOW_DAYS` (30) / `LATTICE_VELOCITY_MIN_CHANGES` (4). **Entity linking:** `LATTICE_LINK_ENABLED` (true) / `LATTICE_LINK_FULL_LIST_MAX` (300) / `LATTICE_LINK_TOP_K` (40) / `LATTICE_LINK_TTL_MS` (5m). **Entity resolution (§3 P0):** `LATTICE_RESOLVE_EVENT_RETENTION` (2000 — newest `:ResolveEvent`s kept, self-trimming) / `LATTICE_ANCHOR_DEDUP_BATCH` (100 — anchor-corroborated candidates the dedup healer injects per cycle). **Tier 2 (async `SAME_AS`):** `LATTICE_RESOLVE_TIER2_ENABLED` (true — kill switch for both minting + the worker) / `LATTICE_RESOLVE_WORKER_INTERVAL_MS` (45s) / `LATTICE_RESOLVE_WORKER_BUDGET` (15 judge calls/cycle) / `LATTICE_RESOLVE_WORKER_BATCH` (50 mentions/cycle) / `LATTICE_RESOLVE_SIM_THRESHOLD` (0.85 embedding candidacy) / `LATTICE_RESOLVE_CANDIDATE_MAX` (25) / `LATTICE_SAME_ENTITY_MEMO_TTL_MS` (7d) / `LATTICE_MAX_MENTION_ATTEMPTS` (5 → DLQ). **Deployable push:** `LATTICE_TOKENS` ("token:name:role,…" — access principals; never in /config) · `LATTICE_SALIENCE_HALFLIFE_HOURS` (6) · `LATTICE_REVERT_ALERT_RATE` (0.1) / `LATTICE_COST_ALERT_USD_PER_DAY` (0=off) / `LATTICE_COST_PER_MTOK_EXTRACTION|_JUDGE|_EMBEDDING` (0=free lane) · `LATTICE_SILO_MIN_DEGREE` (4) / `LATTICE_INFOFLOW_LAG_DAYS` (21). Secrets live in `.env` (`NVIDIA_API_KEY`, `MISTRAL_API_KEY`, `GEMINI_API_KEY`, `LATTICE_TOKENS`) — reference names, never values.
