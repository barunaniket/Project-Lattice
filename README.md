# Project Lattice

A **24×7 self-healing GraphRAG memory system** for company knowledge (Slack/Teams conversations, documents, decisions).

Lattice has two halves that work together:

- 🧠 **The brain** — a knowledge graph (Memgraph) of *entities and relationships* extracted from text. A continuous self-healing loop keeps it clean: it merges duplicates, retires superseded facts, collapses redundancies, and repairs structural issues — every change atomic, audited, and reversible.
- 🗄️ **RAG** — a vector store (Qdrant) that keeps the *full text* searchable, cheaply and at scale.

> **Brain vs. RAG:** RAG answers *"find me where this was said"* (verbatim recall). The brain answers *"who owns what, what's connected, and what's the **current** truth"* (relationships, multi-hop, supersession). They're combined, not competing — that's **GraphRAG**.

---

## How it works

```
incoming doc/message
        │
        ▼
  ingest drain loop
        │
        ├─ ALWAYS:  chunk → embed → Qdrant            (cheap, lossless, searchable)
        │
        └─ IF IMPORTANT (gated by a cheap LLM):
              summarize (if long) → extract entities → reconcile into the brain
              → link the chunks to the entities they mention

  self-healing loop (every ~60s)
        timeline → dedup → redundancy → integrity      (LLM-confirmed, atomic, audited, reversible)

  query → embed → Qdrant top-k passages → enrich with 1-hop brain context
        → { passages, context }                        (graceful passages-only fallback)
```

**Ingestion** photocopies everything for search but only has the brain *deeply study* durable content (decisions, ownership, system facts) — casual chatter is searchable but doesn't clutter the graph.

**Self-healing** detects suspicious patterns with cheap graph queries, then asks an LLM judge to *confirm* before acting. It fails safe: on uncertainty or an unreachable judge, it does nothing.

**Retrieval** finds the closest passages and adds the brain's surrounding context (the people/systems/decisions connected to them), or returns passages alone when the brain has nothing relevant.

---

## Quick start

### 1. Prerequisites
- Node.js + npm, Docker.
- A `.env` file at the repo root with an LLM key:
  ```
  NVIDIA_API_KEY=nvapi-...
  ```
  (Extraction uses NVIDIA `gpt-oss-120b`; embeddings use `nv-embedqa-e5-v5`. See **Configuration** to point judges at a local model.)

### 2. Start the datastores
```bash
docker compose up -d        # Memgraph (7687), Qdrant (6333), Memgraph Lab (3000)
npm install
```

### 3. Run the daemon
```bash
npm run daemon              # starts ingestion + self-healing + the API server (port 8088)
```
Check it's alive: `curl localhost:8088/health` → `200 {"status":"ok"}`.

### 4. Feed it and query it
```bash
npm run demo                                   # seed a couple of sample docs
npm run ingest -- "Priya owns the auth service." 2026-06-19   # add one document
curl "localhost:8088/query?q=who+owns+the+auth+service"        # hybrid retrieval
```

### 5. Watch it live (optional)
```bash
npm run dev:frontend        # canvas at http://localhost:5173
```
Shows active vs. tombstoned nodes, active vs. retired edges, the ingest queue, and a live **self-heal activity feed**.

---

## API (daemon, port 8088)

| Endpoint | Purpose |
|---|---|
| `GET /health` | `200` if all loops are healthy, `503` if a loop stalled |
| `GET /metrics` | per-loop run/error counts and durations |
| `GET /graph` | live graph projection (nodes, edges, heals, ingest queue) — used by the frontend |
| `GET /query?q=...&k=6` | hybrid retrieval: `{ passages, context, usedGraph }` |

---

## Configuration

All config is environment-driven (`packages/core/src/config.ts`). Common knobs:

| Variable | Default | What it does |
|---|---|---|
| `LATTICE_BOLT_URL` | `bolt://localhost:7687` | Memgraph connection |
| `LATTICE_QDRANT_URL` | `http://localhost:6333` | Qdrant connection |
| `LATTICE_HEAL_INTERVAL_MS` | `60000` | self-healing cadence |
| `LATTICE_EXTRACTION_SAMPLES` | `3` | self-consistency votes per extraction (1 = fast/cheap, 3 = robust) |
| `LATTICE_IMPORTANCE_MODE` | `llm` | what the brain studies: `llm` / `heuristic` / `all` / `off` |
| `LATTICE_JUDGE_BASE_URL` | NVIDIA | route heal/importance judges elsewhere (e.g. `http://localhost:11434/v1` for Ollama) |
| `LATTICE_JUDGE_MODEL` | `deepseek-ai/deepseek-v4-pro` | judge model (e.g. `minimax-m3:cloud` on Ollama) |
| `LATTICE_LLM_MIN_INTERVAL_MS` | `350` | global request throttle (rate-limit protection) |

**Tip:** the judge calls (dedup/supersession/redundancy/importance) are high-volume and cheap. Point them at a local/free Ollama model to avoid provider rate limits — extraction and embeddings stay on NVIDIA.

---

## Project structure

```
packages/core/src/
  config·db·logger·lock·scheduler·throttle   # infrastructure
  llm·extractor·database                     # LLM + graph layer
  ingest·heal-audit·daemon·demo·cli-ingest   # pipeline + entry points
  health·graph-view·index                    # API + barrel
  healers/   timeline·dedup·redundancy·integrity   # the self-healing passes
  rag/       chunk·vectorstore·importance·summarize·retrieve   # the RAG layer
  eval/      score.ts + labeled datasets      # accuracy benchmark
  test/      unit·integration·rag             # Vitest suite
packages/frontend/                            # live React/XYFlow canvas
docker-compose.yml                            # Memgraph + Qdrant + Lab
```

---

## Testing & benchmarking

```bash
npm test                    # unit + RAG tests (no infra needed)
npm run eval                # measures extraction precision/recall + join accuracy on a labeled set
```

DB-backed integration tests are gated (they mutate the whole graph) — run them against a **throwaway** Memgraph:
```bash
docker run -d --rm --name mg-test -p 7688:7687 memgraph/memgraph-mage:latest --storage-mode=IN_MEMORY_TRANSACTIONAL
LATTICE_RUN_DB_TESTS=1 LATTICE_BOLT_URL=bolt://localhost:7688 npx vitest run
```

---

## Design principles & honest limits

**Principles:** every graph mutation is **atomic, audited (`:HealEvent`), reversible, and fail-safe** — the system never silently corrupts memory. Ingestion is idempotent and crash-recoverable.

**Known limits (measured, not hidden):**
- **Quality is bounded by the judge model.** A weak local judge merges nothing; a strong one (deepseek / minimax) works well. Default deepseek is rate-limited on free tiers.
- **Extraction is LLM-driven and non-deterministic** — self-consistency (`SAMPLES=3`) stabilizes it; edge recall (~70–90%) is the weakest metric.
- **Cross-document entity linking at ingest** is the main area for improvement — both dedup and retrieval enrichment depend on it.
- **Scale:** validated on small/medium graphs. For production volume, move embeddings to a local model and a higher-tier judge.

**Not built yet (deliberately):** turning retrieval results into a written answer, and any autonomous decision-making, are future "assistive" stages — Lattice today is *memory + search*, not an agent.
