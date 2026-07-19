# Project Lattice

A **24×7 self-healing "company brain"** — a long-running system that ingests a company's
knowledge (Slack/Teams/email, tickets, docs, decisions), keeps a single **always-current, self-correcting**
picture of how the company works, and lets people **ask it, get advised by it, and act through it.**

**Built for any organization, not only tech.** A hospital's protocols, a law firm's approval chains, a
manufacturer's line procedures — the core type system is domain-neutral, new domain types are learned and
human-approved at runtime (periphery ontology), and the importance lexicon is per-deployment
configuration (`LATTICE_IMPORTANCE_KEYWORDS_EXTRA`). A new industry is **configuration plus a connector,
never a fork.**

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
- 🪪 **Cross-source entity resolution (v1)** — a record carrying a **strong identity anchor** (email,
  employee id, CRM id…) resolves to its one canonical node **before commit** via a unique
  `:ExternalRef` index — so "A. Sharma" in the HRIS and "Anita" in the CRM become **one person**, not
  two nodes, deterministically (no LLM). Ambiguity is never guessed — it defers to the dedup healer.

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
The **base constitution** — the layers, identity model, invariants, and migration path every future
feature must honor — is **[RUDOLFO_CEZE.md](docs/architecture/RUDOLFO_CEZE.md)** (v2, validated).

---

## Commercial deployment model

> **This section describes how Lattice is sold and operated. The brain/reasoning/skills/agent layers above
> are implemented today; **v1 of the productization layer has since landed** — import connectors
> (Slack/Notion/email), access-control (bearer-token RBAC + fact-level visibility), and the config
> console. The pieces still marked _(planned)_ — the license guardian, multi-user LLM serving, live
> OAuth/IMAP sync, and full multi-tenant permissions — are the remaining commercial roadmap.**

**Licensed, term-based.** A company buys Lattice for **3 / 6 / 12 / 24 months**. We **set it up directly**
(white-glove) on their infrastructure.

**Runs on the customer's AI server.** Lattice needs a **high-powered GPU server** that can run the LLMs
locally and **serve many concurrent users** — so the company's data never leaves their premises. _(Multi-user
LLM serving: planned.)_

**Lifecycle:**
1. **Configure** — via the **localhost admin console** (shipped; gateway + console with hot-reload config),
   we configure the brain for the company: which sources to connect, the model lane, importance
   thresholds, etc. Import connectors (Slack/Notion/email) are shipped; live OAuth/IMAP sync is planned.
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
npm run connect:slack  -- ./slack-export           # import a Slack export (comms)
npm run connect:notion -- ./notion-export          # import a Notion markdown export (docs)
npm run connect:email  -- ./mail.mbox              # import .eml files / an .mbox archive (comms); mints a Person identity anchor per unique sender From: (Tier-1 cross-source join)
npm run connect:structured -- ./owners.csv ./owners.map.json   # map a CSV/JSON straight into the graph — NO LLM (class 2, authority 1.0);
                                                   #   mapping `refs` declare identity anchors (email/employee_id/crm_id…) so the
                                                   #   same real person unifies across CRM/HRIS exports (entity resolution fires)
npm run ingest -- "Priya now owns billing." 2026-06-19   # a single dated message
npm run ask -- "Who owns billing and what depends on it?"
npm run insights                                   # proactive risks/gaps the brain found
npm run howto -- "How do I process a $15k refund?" # execute a confirmed procedure vs the graph
npm run backup                                     # snapshot the whole graph to backups/<ts>.json (+ Qdrant)
npm run restore -- backups/<file>.json --yes       # replace the graph from a backup (disaster recovery)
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

Access-gated when `LATTICE_TOKENS` is configured (bearer-token principals, viewer/editor/admin,
default-deny routing); fully open otherwise (legacy dev). See **[Access control](#access-control)**.

| Endpoint | Purpose |
|---|---|
| `GET /health` · `GET /metrics` | liveness (all loops fresh) · per-loop counters + per-lane LLM telemetry + token/cost estimates |
| `GET /alerts` · `GET /sources` | operator alerts (lane outages, stalled loops, revert-rate spike, cost burn) · per-source import health |
| `GET /graph` | live graph projection — **bounded** freshest-first slice (nodes/edges + confidence, heals, queues, counts, `totalNodes`/`truncated`) |
| `GET /query?q=&k=` · `GET /ask?q=&mode=auto\|local\|global[&at=YYYY-MM-DD][&explain=true]` | hybrid retrieval · a cited, confidence-scored, retired-aware **answer** (point-in-time + explain-trace optional) |
| `GET /timeline?entity=` · `/impact?entity=` · `/expertise?entity=` | an entity's chronological story · change blast-radius + what-if · who knows most about it |
| `GET /explain/:healEventId` · `/decay` · `/calibration` | a heal's full judge argument trace · knowledge-decay stats · the confidence-calibration curve |
| `GET /insights` · `/insights/act` · `/report/knowledge` · `/learning` | risk/gap proposals · accept-dismiss · weekly knowledge digest · self-improvement stats |
| `GET /contradictions` · `/contradictions/resolve` | open disagreements (both sides' arguments) · settle one |
| `GET /resolve/queue` · `POST /resolve/act` | Tier-3 identity resolution: mentions deferred for a human (with the proposed candidate) · confirm (merge, reversible) / reject (distinct) |
| `GET /communities` · `/proposed-patterns` · `/salience` `/salience/spikes` | theme summaries · auditor-proposed detectors · current attention signal |
| `GET/POST /constraints` · `/ontology` · `/commitments` | formal business-rule constraints (report-only) · core+periphery type system · durable timed follow-ups |
| `GET /howto?q=` · `/procedures` · `/procedures/act` | resolve a procedure vs the graph · list · confirm/retire |
| `POST /procedures/run` · `/run/advance` · `GET /procedures/run/:id` | **execute** a procedure step-by-step (five modes incl. durable WAIT; live resolution, human-in-loop) · run audit trail |
| `GET /whoami` · `/audit` · `GET/POST /access/rules` | your resolved role · query audit log · fact-visibility rules (admin) |

---

## Access control

**v1, opt-in.** With no `LATTICE_TOKENS` set the daemon is fully open (legacy/dev). Set
`LATTICE_TOKENS="tok1:alice:admin,tok2:bob:viewer"` (roles `viewer` < `editor` < `admin`; tokens are
SHA-256-digested, never surfaced via `/config`) and every request needs `Authorization: Bearer <tok>` —
an unknown/absent token is 401 (anonymous is **not** a viewer). Fact-level visibility rules
(`:VisibilityRule` keyed on provenance `source_class`, managed via `/access/rules`) are enforced
**below answer synthesis** — the answer LLM never sees restricted evidence — and routing is
**default-deny**: an unclassified endpoint is 403. Every content read is logged to `:QueryAudit`
(`GET /audit`). This is v1 — **not** SSO, DLP, or full multi-tenancy (those remain on the roadmap).

## Configuration

Environment-driven (`packages/core/src/config.ts`). Common knobs:

| Variable | Default | What it does |
|---|---|---|
| `LATTICE_BOLT_URL` / `LATTICE_QDRANT_URL` | local | Memgraph / Qdrant connections |
| `LATTICE_EXTRACTION_MODEL` | `moonshotai/kimi-k2.6` | extraction lane model — **probe with one real inference call before a run**: free-tier catalogs churn, and a *listed* model can still 404 on inference (kimi vanished mid-shakedown; `z-ai/glm-5.2` measured ~2s/extraction as a strong swap) |
| `LATTICE_EXTRACTION_THINKING_KWARGS` | `{"thinking":false}` | the reasoning-off kwarg **shape** for the extraction model (kimi-style default; GLM-series: `{"enable_thinking":false,"clear_thinking":true}`) — model quirks are config, not code |
| `LATTICE_NVIDIA_BASE_URL` | NVIDIA | extraction endpoint (point at Ollama to run local) |
| `LATTICE_JUDGE_MODEL` / `LATTICE_JUDGE_BASE_URL` | `minimax-m3:cloud` / Ollama | judge lane (dedup/supersession/importance/answer) |
| `LATTICE_JUDGE_PROVIDERS` | *(unset)* | ordered JSON failover chain for the judge lane, e.g. `[{"name":"minimax","model":"minimax-m3:cloud","baseUrl":"…","apiKeyEnv":"OLLAMA_API_KEY","maxTokens":2048},{"name":"gemini","model":"gemini-2.0-flash","baseUrl":"…","apiKeyEnv":"GEMINI_API_KEY","minIntervalMs":1000}]`. Tried in order; all exhausted ⇒ fail-safe throw. Unset = single provider. Per-provider `maxTokens` gives a reasoning model headroom to think *and* still emit the verdict (avoids empty-content completions). Keys read from `apiKeyEnv` (never in `/config`); only heal-eval-validated models belong here. **A provider whose `apiKeyEnv` names an unset/empty var fails the daemon boot LOUD** (naming the provider + var) rather than silently shrinking the chain — a **local Ollama endpoint still needs a dummy value** in its var (e.g. `OLLAMA_API_KEY=ollama`) |
| `LATTICE_EMBEDDING_PROVIDER` | `mistral` | `mistral` / `nvidia` / `ollama` (bge-m3) |
| `LATTICE_IMPORTANCE_MODE` | `hybrid` | what the brain studies: `hybrid` / `heuristic` / `llm` / `all` / `off` |
| `LATTICE_IMPORTANCE_KEYWORDS_EXTRA` | *(empty)* | comma-separated **domain lexicon** for the deployment (e.g. a clinic: `protocol,triage,discharge,formulary`) — added to the generic keyword core; grown further by the learned-keywords loop |
| `LATTICE_HEAL_INTERVAL_MS` | `60000` | self-healing cadence |

**All-local profile (no rate limits, matches production):** point extraction + embeddings + judge at Ollama —
`LATTICE_NVIDIA_BASE_URL=http://localhost:11434/v1`, a pulled extraction model, `LATTICE_EMBEDDING_PROVIDER=ollama`.

**$0 validation-run judge chain (heal-eval-gated — see [HEALER_IMPROVEMENTS.md](docs/subsystems/HEALER_IMPROVEMENTS.md)):**
only models that clear the declared quality floor (zero unsafe confirmations + ≥80% aggregate over heal-eval
suites B/C/D) belong in `LATTICE_JUDGE_PROVIDERS`. Measured chain — NVIDIA `llama-3.3-70b` (85%, primary) →
`minimax-m3:cloud` (73%, safe-but-conservative fallback):
```
LATTICE_JUDGE_PROVIDERS=[{"name":"nvidia-llama","model":"meta/llama-3.3-70b-instruct","baseUrl":"https://integrate.api.nvidia.com/v1","apiKeyEnv":"NVIDIA_API_KEY","minIntervalMs":1600},{"name":"minimax","model":"minimax-m3:cloud","baseUrl":"http://localhost:11434/v1","apiKeyEnv":"OLLAMA_API_KEY","minIntervalMs":350}]
```
Gemini Flash is **excluded** — its free tier here is **20 requests/day**, far too low to serve the judge lane
(capacity, not quality). **Same-account caveat:** don't share one NVIDIA account between the extraction lane and
an NVIDIA judge — the account-level throttle then couples both lanes (measured); assign different accounts.

---

## Project structure

```
packages/core/src/
  config·db·logger·lock·scheduler·throttle      # infrastructure
  llm·extractor·database·entity-resolution·provenance·confidence  # LLM lanes + graph + identity + trust
  ingest·ingest-bulk·ingest-structured·brain-drain·daemon   # pipelines (incl. schema→graph) + entry point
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
independently-throttled model lanes with per-lane telemetry + cost tracking, and the skills layer with a
**live-resolving executable-procedure executor** (five step modes incl. durable timed WAIT, crash-safe runs,
audit trail, draft-and-stage send behind approval) — all atomic / audited / reversible / fail-safe. Tier-1
reasoning (causal, temporal, uncertainty/calibration, explainability) and most of Tier-2 (ontology learning,
formal constraints, argumentation, event-driven heal) are in. **Productization v1 has landed:** import
connectors (Slack/Notion/email, export/file-first), a **deterministic structured-data adapter** (CSV/JSON →
graph, no LLM extraction — source class 2, authority 1.0), access-control (bearer-token RBAC + fact-level
visibility + query audit), an "Ask the brain" query panel, operator alerting + source-health, backup/restore,
and CI. **Newest: deterministic cross-source entity resolution v1** — whitelisted strong identity anchors
(email/employee_id/crm_id…) resolve records to one canonical node *pre-commit* via a unique `:ExternalRef`
index; the structured adapter attaches anchors from its mapping, so a CRM export and an HRIS export unify the
same real people. (Judge-gated weak-signal resolution + the human-defer queue are the next slice — see
[RUDOLFO_CEZE.md](docs/architecture/RUDOLFO_CEZE.md) §3.4.) **A first multi-source shakedown has now run
end-to-end** (2026-07-19: 199 real Enron emails + an employee CSV, $0, unattended — see
[VALIDATION_RUN_2.md](docs/roadmap/VALIDATION_RUN_2.md) §8): cross-source identity fusion worked (one
canonical person holding CSV + email facts, spouse correctly kept distinct), 97 audited heals converged,
zero hallucinations, and the judge failover chain survived a real provider outage — while also surfacing
the next fixes (reasoning-model output parsing on the judge lane, Tier-3 queue tuning, free-tier model churn).

**Not yet built:** live OAuth/IMAP connectors; SSO / DLP / full multi-tenant permissions; the licensing +
tamper-protection guardian; multi-user local LLM serving; GNN augmentation; and most of the next-gen cognitive
layer (only dynamic salience shipped).

**The honest caveat that matters most — real-data validation has barely begun.** A *first* real-data run has
now happened (15 real oss-security mailing-list threads — see
[REALDATA_VALIDATION.md](docs/roadmap/REALDATA_VALIDATION.md)): the core spine held up — effectively **10/11
correct answers, zero hallucinations**, converging self-healing — and it turned the top risk from *suspected*
into **measured**: LLM **judge-lane throughput** on the shared free tier is the real bottleneck. But that was a
small, *public, off-domain* corpus — the system has **never been run on real *company* data, nor at volume.**
So the three things that decide whether this is a company brain or a very good demo remain largely **unproven**:
(1) extraction *accuracy* on real, messy chatter *at volume*; (2) whether the healing loop makes the graph
*converge toward truth* over weeks; and (3) whether the LLM lanes can *keep up with, and cost-justify,* a real
company's message volume (now measured as the #1 constraint — give the judge its own lane). The differentiated
architecture — a brain that corrects itself, knows its own confidence, and knows how the company operates — is
genuinely built, and now shown to work on a first slice of real data; whether it *works on real company data at
scale* is the open question, and the next real milestone is a sustained run on a real company corpus, not more features.
