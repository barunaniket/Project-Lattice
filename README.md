# Project Lattice

A **24×7 self-healing "company brain"** — a long-running system that ingests a company's
knowledge (Slack/Teams/email, tickets, docs, decisions), keeps a single **always-current, self-correcting**
picture of how the company works, and lets people **ask it, get advised by it, and act through it.**

Lattice is delivered as an **on-prem, licensed appliance**: it runs on the customer's own AI server, sees
their data, and is set up white-glove for a fixed term. See **[Commercial deployment model](#commercial-deployment-model)**.

> 📄 **New to Lattice — or want the non-technical version?** Read **[The Company Brain — a plain-language overview (PDF)](docs/product/Company-Brain-Overview.pdf)** ([HTML source](docs/product/company-brain-overview.html)): what it is, what it does for a business, and real use cases — no engineering background needed.

---

## What it is

Three layers, built on each other:

**1. The memory core (the "brain" + RAG)**
- 🧠 **Brain** — a knowledge graph (Memgraph) of *entities and relationships*, **bitemporal** and
  **self-healing**: it merges duplicates, retires superseded facts, resolves ownership transfers, and
  repairs structural issues — every change **atomic, audited, and reversible**.
- 🗄️ **RAG** — a vector store (Qdrant) keeping the *full text* searchable at scale.
- **Provenance + confidence on every fact** — where it came from, how many independent sources agree,
  and a trust score; an official doc outranks a chat guess ("best-source-wins").

> **Brain vs. RAG:** RAG answers *"where was this said?"* (verbatim recall). The brain answers *"who owns
> what, what's connected, and what's **currently** true"* (relationships, multi-hop, supersession). Combined,
> that's **GraphRAG**.

**2. The reasoning layer**
- **Answer** (`/ask`) — cited, confidence-scored, *retired-aware* answers (it uses the current owner, not
  the stale one), with **multi-hop** reasoning and **global sensemaking** (community summaries for
  "what's the overall state of X?").
- **Insights advisor** (`/insights`) — proactively surfaces risks, conflicts, and gaps (single points of
  failure, unowned systems, contradictions), optionally fused with external trends. Read-only; it proposes.
- **Self-improvement loops** — learns from human corrections (reverts), teaches its own extractor canonical
  aliases, grows its own importance keywords, and proposes new self-healing detectors for review.

**3. The skills + action layer**
- **Skills** (`/howto`, `/procedures/run`) — *executable* company procedures ("when a refund > $10k comes
  in, loop in the account manager") mined from messages, **confirmed by a human**, and **resolved against
  the live graph** at execution time ("the account manager" → who that is, right now). The **executor**
  runs a procedure step-by-step (INFORM / HUMAN_ACT / AGENT_ACT / VERIFY), re-resolving each step live —
  so it **never goes stale** — with crash-safe runs, a full audit trail, and a **draft-and-stage** send
  that fires only on human approval (dry-run by default; real connectors are opt-in).
- **Agents** — produce real deliverables grounded in the brain: PDF / Word / Excel / PowerPoint documents,
  email drafts, and read-only SQL answers — each with its own episodic memory so it improves over time.

---

## Documentation

**Non-technical?** Start with **[The Company Brain — a plain-language overview (PDF)](docs/product/Company-Brain-Overview.pdf)** — what it is and its real-world use cases.

Full docs live under **[`docs/`](docs/README.md)**, grouped by purpose:
[product](docs/product/VISION.md) · [architecture](docs/architecture/ARCHITECTURE.md) ·
[roadmap](docs/roadmap/ROADMAP.md) · [subsystems](docs/subsystems/HEALER_IMPROVEMENTS.md).
The engineering map — architecture, invariants, gotchas, commands — is **[CLAUDE.md](CLAUDE.md)**.

---

## Commercial deployment model

> **This section describes how Lattice is sold and operated. The brain/reasoning/skills/agent layers above
> are implemented today; the productization pieces marked _(planned)_ — connectors, permissions, the license
> guardian, the config UI, multi-user LLM serving — are the commercial roadmap, not yet in this codebase.**

**Licensed, term-based.** A company buys Lattice for **3 / 6 / 12 / 24 months**. We **set it up directly**
(white-glove) on their infrastructure.

**Runs on the customer's AI server.** Lattice needs a **high-powered GPU server** that can run the LLMs
locally and **serve many concurrent users** — so the company's data never leaves their premises. _(Multi-user
LLM serving: planned.)_

**Lifecycle:**
1. **Configure** — via a **localhost admin console**, we configure the brain for the company: which sources
   to connect, the model lane, importance thresholds, etc. _(Config UI + source connectors: planned.)_
2. **Bootstrap (~3–5 days)** — the platform runs **idle and ingests the company's history**: it chunks and
   embeds old messages/docs into RAG and builds out the knowledge graph until the knowledge base is "warm."
3. **Operate** — it then runs continuously, 24×7, as intended: ingesting new messages, self-healing,
   answering, advising, and executing procedures for the license term.

**Licensing & tamper protection _(planned)_.** A **license key** keeps the infrastructure running for exactly
the purchased term, and a **guardian daemon** continuously verifies the platform's integrity — if it detects
tampering or reverse-engineering attempts, it puts the **entire infrastructure into lockdown**. This protects
both the IP and the customer's data boundary.

---

## How it works (engine)

```
incoming doc / message
        │
        ▼
  ingest loops  ── ALWAYS: chunk → embed → Qdrant            (searchable immediately)
        │        └ IF IMPORTANT (cheap gate): extract entities → reconcile into the brain
        │                                       (provenance + confidence attached at commit)
        ▼
  self-healing loop (~60s):  cardinality → timeline → dedup → redundancy → integrity → contradiction → reasoner
        │   (a cheap detector PROPOSES, an LLM judge CONFIRMS, then it acts — atomic/audited/reversible)
        ▼
  low-cadence loops:  communities (themes) · insights (advice) · auditor (new detectors) · skills (procedures)
        ▼
  ask / howto:  retrieve (multi-hop + RAG) → synthesize a cited, confidence-scored answer
```

**Self-healing never mutates on a heuristic alone** — a detector only produces *candidates*; an LLM judge
confirms the semantics before any change. On uncertainty or an unreachable judge it **does nothing** (fail-safe).

**Three model lanes** (separate endpoints, so none share a rate limit): **extraction** (NVIDIA kimi by
default), **judge** (minimax via Ollama), **embedding** (Mistral / Ollama). All are provider-pluggable; in
production all three run on the on-prem GPU server via Ollama.

---

## Quick start (developer / single-node)

### 1. Prerequisites
- Node.js + npm, Docker.
- A `.env` at the repo root with provider keys (referenced, never committed):
  ```
  NVIDIA_API_KEY=nvapi-...        # extraction lane (kimi-k2.6)
  MISTRAL_API_KEY=...             # embedding lane
  ```
  The judge lane defaults to a local Ollama (`minimax-m3:cloud`). To run **everything local** (no rate limits),
  point all three lanes at Ollama — see **Configuration**.

### 2. Start the datastores + install
```bash
docker compose up -d        # Memgraph (7687), Qdrant (6333), Memgraph Lab (3000)
npm install
```

### 3. Run the daemon
```bash
npm run daemon              # ingestion + self-healing + reasoning loops + API server (:8088)
curl localhost:8088/health  # → 200 {"status":"ok"}
```

### 4. Feed it, then ask / advise / how-to
```bash
npm run demo                                       # drop 2 sample dated docs into the durable inbox
npm run backfill -- ./company-export               # bulk-ingest a folder of files (the "bootstrap" path)
npm run ingest -- "Priya now owns billing." 2026-06-19   # a single dated message
npm run ask -- "Who owns billing and what depends on it?"
npm run insights                                   # proactive risks/gaps the brain found
npm run howto -- "How do I process a $15k refund?" # execute a confirmed procedure vs the graph
npm run reset                                       # wipe graph + vector stores for a clean run
```

> **Watch it self-heal.** The two `npm run demo` docs are dated a week apart; within ~60s (the heal
> cadence) the timeline healer retires the older `logs → Central Audit Ledger` edge in favor of the
> newer `logs → Supabase`. Watch it live in the frontend (`npm run dev:frontend`) or via `GET /graph`.

### 5. Agents
```bash
npm run agent:pdf  -- "One-page brief on the billing system"
npm run agent:sql  -- "How many deals closed in Q2?"     # read-only, guarded
```

---

## API (daemon, port 8088)

| Endpoint | Purpose |
|---|---|
| `GET /health` · `GET /metrics` | liveness (all loops fresh) · per-loop counters + per-lane LLM telemetry |
| `GET /graph` | live graph projection (nodes/edges + confidence, heals, queues, counts) — the frontend |
| `GET /query?q=&k=` | hybrid retrieval: `{ passages, context }` (multi-hop + RAG) |
| `GET /ask?q=&mode=auto\|local\|global` | a cited, confidence-scored **answer** |
| `GET /insights` · `/insights/act` | decision-grade proposals · accept/dismiss |
| `GET /communities` · `/proposed-patterns` | theme summaries · auditor-proposed detectors |
| `GET /howto?q=` · `/procedures` · `/procedures/act` | resolve a procedure vs the graph · list · confirm/retire |
| `POST /procedures/run` · `/run/advance` · `GET /procedures/run/:id` | **execute** a procedure step-by-step (live resolution, human-in-loop) · run audit trail |

---

## Configuration

Environment-driven (`packages/core/src/config.ts`). Common knobs:

| Variable | Default | What it does |
|---|---|---|
| `LATTICE_BOLT_URL` / `LATTICE_QDRANT_URL` | local | Memgraph / Qdrant connections |
| `LATTICE_EXTRACTION_MODEL` | `moonshotai/kimi-k2.6` | extraction lane model |
| `LATTICE_NVIDIA_BASE_URL` | NVIDIA | extraction endpoint (point at Ollama to run local) |
| `LATTICE_JUDGE_MODEL` / `LATTICE_JUDGE_BASE_URL` | `minimax-m3:cloud` / Ollama | judge lane (dedup/supersession/importance/answer) |
| `LATTICE_EMBEDDING_PROVIDER` | `mistral` | `mistral` / `nvidia` / `ollama` (bge-m3) |
| `LATTICE_IMPORTANCE_MODE` | `hybrid` | what the brain studies: `hybrid` / `heuristic` / `llm` / `all` / `off` |
| `LATTICE_HEAL_INTERVAL_MS` | `60000` | self-healing cadence |

**All-local profile (no rate limits, matches production):** point extraction + embeddings + judge at Ollama —
`LATTICE_NVIDIA_BASE_URL=http://localhost:11434/v1`, a pulled extraction model, `LATTICE_EMBEDDING_PROVIDER=ollama`.

---

## Project structure

```
packages/core/src/
  config·db·logger·lock·scheduler·throttle      # infrastructure
  llm·extractor·database·provenance·confidence  # LLM lanes + graph + trust
  ingest·ingest-bulk·brain-drain·daemon         # pipelines + entry point
  health·graph-view·index                       # API + barrel
  healers/   timeline·dedup·redundancy·integrity·auditor   # self-healing + pattern auditor
  rag/       chunk·vectorstore·importance·retrieve·learned-keywords   # RAG + multi-hop + #4
  sensemaking·answer·insights/                  # communities · answer layer · advisor
  alias·heal-audit·agent-memory-store·agent-promotion       # self-improvement loops
  skills/    procedure·steps·executor·outbound·mine·howto   # executable procedures (the moat): live-resolving runner + send
packages/agents/src/   pdf·docx·xlsx·pptx·email·sql + runtime   # the agent layer
packages/frontend/                              # live React/XYFlow canvas
```

---

## Testing & benchmarking

```bash
npm test          # unit + RAG tests (no infra needed)
npm run eval      # extraction precision/recall + entity-join accuracy on a labeled set
```
DB-backed integration tests are gated (they mutate the whole graph) — run against a **throwaway** Memgraph:
```bash
LATTICE_RUN_DB_TESTS=1 LATTICE_BOLT_URL=bolt://localhost:7688 npx vitest run
```

---

## Honest status

**Built today:** the self-healing bitemporal brain + RAG, provenance/confidence, multi-hop retrieval, global
sensemaking, the cited answer layer, the insights advisor, the self-improvement loops, the agent layer + memory,
independently-throttled model lanes with per-lane telemetry, and the skills layer with a **live-resolving
executable-procedure executor** (crash-safe runs, audit trail, draft-and-stage send behind approval) — all
atomic / audited / reversible / fail-safe, with a test suite green.

**Planned (the productization layer):**
- **Source connectors** — today data is fed via CLI; real Slack/Gmail/CRM/doc connectors (the "senses") are next.
- **Permissions / multi-tenancy** — who-can-see-what; required before any real deployment.
- **Licensing + tamper-protection guardian** — the term license key and lockdown daemon.
- **Config UI + multi-user LLM serving** — the localhost admin console and concurrent-user model serving.
- **Scale + accuracy benchmark at volume** — validated today on small/medium graphs.

**The thesis:** the hard, differentiated part — a brain that *corrects itself*, *knows its own confidence*, and
*knows how the company operates* — is the part that's built. Connectors, permissions, and licensing are
finite, well-understood engineering on top of it.
