# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Project Lattice — a 24×7 self-healing **hybrid GraphRAG "company brain."** A long-running daemon ingests text, extracts a knowledge graph into **Memgraph** (the "brain"), indexes full text into **Qdrant** (RAG), and continuously **self-heals** the graph (retires superseded facts, merges duplicates) — every change atomic, audited, and reversible. TypeScript monorepo run entirely through `tsx` (no build step): `packages/core` is the daemon, `packages/frontend` is a React/XYFlow canvas that visualizes the live graph.

## Documentation map (read these for context)

Start here, then dive into whichever doc matches the task. Keep these current as the project moves.

| Doc | What it's for | Read it when |
|---|---|---|
| **[VISION.md](VISION.md)** | The product vision — the *why*, the moat, the three layers, the commercial model, the long arc. | You need the big picture / product intent. |
| **[README.md](README.md)** | What's built today + how to run it (quick start, API surface, config, honest status). | You're setting up, running, or want the feature inventory. |
| **CLAUDE.md** (this file) | The engineering map — architecture, invariants, gotchas, key env vars, commands. | Every session. The single source for "how the code works." |
| **[ROADMAP.md](ROADMAP.md)** | Design docs for planned/in-flight work (connectors, agent memory, SQL hardening, skills, brain-efficiency audit). | You're picking up roadmap work or want design rationale. |
| **[HEALER_IMPROVEMENTS.md](HEALER_IMPROVEMENTS.md)** | The self-healing layer's optimization log + the heal-quality eval (`npm run eval:heal`, suites A–D) and scorecard. | You're touching healers or the heal eval. |
| **[CORE_INFRASTRUCTURE_ASSESSMENT.md](CORE_INFRASTRUCTURE_ASSESSMENT.md)** | Honest, no-hype evaluation of the core infra (what's solid, the gaps, priority order). | You want a grounded "where do we really stand" read. |
| **[packages/agents/README.md](packages/agents/README.md)** | The agent layer's contract (`agents → core`, one-way) and how to add an agent. | You're working in `packages/agents`. |

`packages/*/src/**/skill/skill.md` files are **functional prompts** the agents load at runtime, not human docs — don't treat them as documentation.

## Commands

- Run the daemon (main entry): `npm run daemon`
- Seed sample data: `npm run demo`
- Ingest one document: `npm run ingest -- "<text>" [YYYY-MM-DD]`
- Bulk backfill a file/folder: `npm run backfill -- <path>`
- Wipe graph + Qdrant for a clean slate: `npm run reset`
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
- **heal** (`healers/index.ts` → `runAllHealers`) — every 60s runs **timeline → dedup → redundancy → integrity**, in that order.
- **health** (`health.ts`) — `/health`, `/metrics`, `/graph`, `/query?q=` on port `8088`. The frontend polls `/graph`.

**Two ingestion paths, one brain + one RAG store:**
- *Daily stream*: `enqueueDocument` → `:IngestDoc` → index + gate → batched brain extraction.
- *Bulk backfill*: `cli-backfill` → `ingest-bulk.ts` → chunk + embed everything (searchable immediately) + flag fact-bearing chunks (`rag/flag.ts`) → `:BrainTask` → `brain-drain.ts`.

**Graph model** (`database.ts`, `extractor.ts`): `(:LatticeNode {id,type,label,embedding,status})-[:CONNECTION {type,description,document_date,doc_ts,valid_from,valid_to}]->(:LatticeNode)`. Edges are **bitemporal** — `valid_to = "Infinity"` means active; healing "retires" an edge by setting `valid_to` (never deletes). Nodes soft-delete via `status='tombstoned'` + `merged_into`. Node/edge types are a fixed enum in `extractor.ts` (`ALLOWED_NODE_TYPES` / `ALLOWED_EDGE_TYPES`).

**Three independent model lanes** (separate endpoints so none share a rate limit — see Gotchas):
- *Extraction* (`extractor.ts` → `streamAndExtractGraph`): NVIDIA `moonshotai/kimi-k2.6` with `chat_template_kwargs.thinking=false`. The **only** lane on NVIDIA's ~40 RPM limit.
- *Judge* (`llm.ts` → `judgeDuplicate` / `judgeSupersession` / `judgeRedundantRelation` / `judgeImportance`): `minimax-m3:cloud` via Ollama (`LATTICE_JUDGE_BASE_URL`).
- *Embedding* (`llm.ts` → `embed` / `embedBatch`): provider-pluggable (`nvidia` / `mistral` / `ollama`).

**Self-healing invariants** (`healers/`, the heart of the system):
- **Never mutate the graph on a structural heuristic alone.** Detectors only produce *candidates*; an LLM judge must confirm semantics (SUPERSEDES vs COEXISTS, MATCH vs DISTINCT) before any change. On judge error → **fail safe**: no mutation, no memo.
- Every heal is atomic (`executeWrite`), writes a `:HealEvent` audit (`heal-audit.ts`), is reversible (`revertHeal`), and soft-deletes.
- Settled verdicts are memoized (`:CoexistPair`, `:DistinctPair`, `:NonRedundantPair`) so the 60s loop doesn't re-judge them.
- The timeline healer detects **two** supersession shapes: same-source/different-target *and* same-target/different-source (ownership transfer).
- All graph **writes** (ingest commit + heal applies) go through `graphMutationLock` (`lock.ts`); detection **reads** do not take the lock.

**Durability:** Memgraph-backed inboxes (`:IngestDoc`, `:BrainTask`) make the system crash-safe without Redis. Content-hash ids are idempotent; `recoverInFlight` / `recoverBrainTasks` re-queue on restart; exhausted items go to a `failed` DLQ.

## Prototype workflow (current phase)

Test on the **live stack** and watch it in the frontend. Start each run with `npm run reset` (DETACH DELETE all + recreate the Qdrant collection) for a clean slate. (The earlier "never touch the live DB" rule is intentionally relaxed for hands-on prototype iteration.)

## Gotchas

- **Memgraph `LIMIT` must be an integer literal**, not a query param (the driver sends JS numbers as floats). Inline a trusted int: `LIMIT ${Math.floor(n)}` (see `graph-view.ts`, `ingest.ts`).
- **Global LLM throttle** (`throttle.ts`, `LATTICE_LLM_MIN_INTERVAL_MS`, default 350ms) serializes *all* LLM/embedding calls; 429s get 3× backoff (`llm.ts`, `extractor.ts`). Keep the **judge lane off the extraction provider**, or healing gets starved by 429s.
- **ESM with NodeNext**: import specifiers are written `.js` but resolve to `.ts` on disk (vitest has a jsToTs plugin). Always write `./foo.js` in imports.
- **Heal passes and DB-integration tests mutate the WHOLE graph** — only run them against data you are willing to lose.
- **Chunking** (`rag/chunk.ts`, `LATTICE_CHUNK_CHARS=800`): kept small so a single-sentence fact isn't averaged away inside a large chunk (2400 chars failed needle retrieval).
- **Don't commit unless asked.**

## Key env vars (all in `config.ts`)

`LATTICE_BOLT_URL` (7687) · `LATTICE_QDRANT_URL` (6333) · `LATTICE_HEALTH_PORT` (8088) · `LATTICE_EXTRACTION_MODEL` (kimi-k2.6) · `LATTICE_JUDGE_MODEL` / `LATTICE_JUDGE_BASE_URL` (minimax / Ollama) · `LATTICE_EMBEDDING_PROVIDER` · `LATTICE_HEAL_INTERVAL_MS` (60000) · `LATTICE_DAILY_BATCH_SIZE` (15) / `LATTICE_DAILY_BATCH_MAX_WAIT_MS` (30000) · `LATTICE_IMPORTANCE_MODE` (hybrid) · `LATTICE_CHUNK_CHARS` (800). Secrets live in `.env` (`NVIDIA_API_KEY`, `MISTRAL_API_KEY`, `GEMINI_API_KEY`) — reference names, never values.
