# How Project Lattice Actually Works

A precise, end-to-end walkthrough of the running system — the data flow, the model lanes, the
self-healing pipeline, the reasoning layer, the control plane, and the agents. This is the *mechanics*
doc. For the *why*, see [VISION.md](../product/VISION.md); for *what's built + how to run it*, see
[README.md](../../README.md); for the terse engineering map + gotchas, see [CLAUDE.md](../../CLAUDE.md).

---

## 1. The shape of the system

Lattice is **one long-running supervised process** (`packages/api/src/main.ts` → `packages/core/src/daemon.ts`)
that owns three stores and a set of self-rescheduling loops, fronted by an HTTP API.

**Three stores:**
- **Memgraph** (Bolt `:7687`) — the **brain**: a knowledge graph of entities and relationships. Also
  holds the durable work queues (`:IngestDoc`, `:BrainTask`), the audit trail (`:HealEvent`), and
  control state — so there is no Redis.
- **Qdrant** (`:6333`) — the **RAG** store: full-text chunks as vectors (collection `lattice_chunks`),
  plus separate collections for community summaries and agent memory.
- The process memory — warmed caches (decay half-lives, calibration curve, importance keywords,
  cardinality constraints) so the hot paths don't hit the DB.

**The daemon** runs ~12 non-overlapping, self-rescheduling loops (`scheduler.ts`). Each records a
heartbeat (run count, duration, errors, last-item count) consumed by `/health` for stall detection:

| Loop | Cadence | What it does |
|---|---|---|
| `ingest` | 5 s | drain `:IngestDoc`: RAG-index every doc, gate importance |
| `ingest-brain` | 5 s | batch-extract `ready_brain` docs of the same date into the graph |
| `brain` | 5 s | extract bulk-flagged `:BrainTask` chunks into the graph |
| `heal` | **60 s** | `runAllHealers()` — the self-correction engine |
| `causal` | 10 m | derive `:CAUSES` links (judge-gated, lowest authority) |
| `decay` | 6 h | measure per-(type, source) fact lifespans → `:DecayStat` |
| `calibration` | 1 h | learn the empirical confidence curve from reverts/settled heals |
| `communities` | 1 h | Louvain detect + LLM-summarize → Qdrant (global sensemaking) |
| `insights` | 24 h | propose risks/gaps for human review |
| `audit` | 24 h | propose *new* healer detector patterns for human review |
| `promotion` | 1 h | graduate distilled agent memories into the graph (lowest authority) |
| `skills` | 1 h | mine executable procedures from messages |

---

## 2. Ingestion: two paths, one brain + one RAG store

Every piece of text takes one of two paths. **Both** end in the same graph and the same vector store;
the difference is *batching strategy*, not destination.

### 2a. Daily path (chats / messages) — `ingest.ts`
```
enqueueDocument(text, date, provenance)
  └─ :IngestDoc {status:'pending'}                          (durable, content-hash id = idempotent)
        │  ingest loop (5s): drainOnce → processIndex
        ▼
   STAGE B — ALWAYS index, THEN gate:
     chunkText (≈800 chars)  →  indexChunks → embed (Mistral) → Qdrant      ← searchable instantly
     isImportant(text)  (rag/importance.ts: hybrid heuristic + judge gate)
        ├─ "chatter"   → status:'done'        → RAG only, never a graph fact
        └─ important   → status:'ready_brain'                                ← the BRAIN gate
        │
        │  ingest-brain loop (5s): drainBrainBatchOnce
        ▼
   STAGE C — collect ready_brain docs of the SAME document_date, flush on
     dailyBatchSize (15) OR dailyBatchMaxWaitMs (30s), extract the whole
     date-group in ONE call → streamAndExtractGraph (NVIDIA kimi) → reconcileAndCommitGraph
```
The key design: **the importance gate is the *brain* gate, not the *RAG* gate.** Everything is
searchable; only fact-bearing messages become graph nodes — which protects both the graph from noise
and the rate-limited extraction lane from "lol thanks".

### 2b. Bulk path (documents / backfill) — `ingest-bulk.ts` + `brain-drain.ts`
```
backfillDoc(text)  /  bootstrap job
  └─ chunkText
     flagFactChunks (rag/flag.ts: cheap keyword pass; borderline chunks → judge)
     indexChunks → embed (Mistral) → Qdrant                                 ← all chunks searchable
     enqueueBrainTask(factChunk)  →  :BrainTask {status:'pending'}          (durable, idempotent)
        │  brain loop (5s): brainDrainOnce → processBrainTask
        ▼
     streamAndExtractGraph (NVIDIA kimi) → reconcileAndCommitGraph
```
So a big document is **embedded once per chunk** (cheap) but its **facts are extracted per
fact-bearing chunk** (the expensive NVIDIA calls). Document authorship date is resolved cheaply —
filename → `Date:` header → mtime → (gated) LLM head (`date-resolver.ts`) — because the timeline
healer needs it to order supersessions.

---

## 3. The three model lanes

Lanes are split by **job**, not by input type. Chats and documents both use all three.

| Lane | Default model / provider | Job | Where |
|---|---|---|---|
| **Extraction** | NVIDIA `moonshotai/kimi-k2.6` (2-key 429 failover) | text → graph facts | `extractor.ts streamAndExtractGraph` |
| **Embedding** | Mistral (`LATTICE_EMBEDDING_PROVIDER`) | text → vectors | `llm.ts embed/embedBatch` |
| **Judge** | `minimax-m3:cloud` @ Ollama | confirm heal/gate decisions | `llm.ts judge*` |

- **Per-lane throttle.** `throttle.ts` keeps **three independent promise chains** — one per lane
  (extraction / embedding / judge) — so a free judge/embedding call no longer queues behind the
  rate-limited extraction lane. Each lane is spaced by its own interval (extraction ~800 ms ≈ 75 RPM,
  the NVIDIA-safe cap; judge/embedding default 350 ms). Per-lane latency/wait/429s surface at
  `/metrics`.
- **Keep the judge off the extraction provider.** The judge runs on Ollama precisely so healing isn't
  starved by extraction's NVIDIA 429s.
- **Agents use the extraction lane** (NVIDIA, `LATTICE_AGENT_MODEL` or `extractionModel`) — see §7.

---

## 4. The graph model (bitemporal, soft-delete, provenance)

```
(:LatticeNode { id, type, label, embedding, status, source_class, source_authority, source_refs, corroboration })
   -[:CONNECTION { type, description, document_date, doc_ts, valid_from, valid_to,
                   source_class, source_authority, source_refs, corroboration, inferred }]->
(:LatticeNode)
```
- **Bitemporal edges.** `valid_to = "Infinity"` means *active*. Healing **retires** an edge by setting
  `valid_to` to a date — it never deletes, so history and point-in-time queries survive.
- **Soft-delete nodes.** Dedup tombstones a duplicate (`status:'tombstoned'`, `merged_into:<survivor>`)
  and remaps its edges — never a hard delete.
- **Provenance at commit, never extracted.** Each fact carries `source_class` (doc/comms/structured/
  external/agent/inferred), `source_authority` (0–1), and the set of `source_refs`. On a re-assert,
  **best-source-wins**: a higher-authority source overwrites class/authority/ref; every distinct source
  is appended to `source_refs`, and `corroboration = size(source_refs)`.
- **Commit is batched + lock-guarded** (`database.ts reconcileAndCommitGraph`): ONE `UNWIND` upsert for
  all nodes (+ a single `embedBatch` of only changed labels), ONE `UNWIND` temporal upsert for all
  edges, under `graphMutationLock` so it can't race healing. Every committed node is then marked
  `heal_dirty` so the next heal cycle scopes its work to exactly what changed.
- **Confidence is computed, not stored raw** (`confidence.ts`): `source` (authority) + `agreement`
  (corroboration, capped) − `recency` (decay against a *learned* per-type half-life), then mapped
  through the empirical **calibration** curve.

---

## 5. The self-healing engine (the heart)

Every 60 s, `healers/index.ts runAllHealers()` runs. **The one invariant:** never mutate on a
structural heuristic alone — a cheap detector only produces *candidates*; an LLM **judge** confirms the
semantics before any change; on judge error or uncertainty → **do nothing** (fail-safe). Every mutation
is atomic (`graphMutationLock`), audited (`:HealEvent` via `recordHeal`), and reversible (`revertHeal`).

### The cycle, in order
```
runAllHealers():
  0. resolveCardinalityBreaches()   ← FIRST, UNCONDITIONAL (before the idle fast-path)
  ── if incremental and nothing dirty → skip the rest ──
  1. timeline      (supersession: reroutes + ownership transfers)
  2. dedup         (merge duplicate nodes)
  3. redundancy    (collapse parallel same-fact edges)
  4. integrity     (deterministic: dangling / self-loop / bad-window)
  5. contradiction (reciprocal asymmetric edges → retire one)
  6. reasoner      (belief revision + transitive/ownership inference)
  ── clear heal_dirty for the nodes examined this cycle ──
  (causal runs on its own 10-minute loop)
```

### How each healer decides
| Healer | Detects (candidate) | Judge confirms | Mutation |
|---|---|---|---|
| **timeline** | same source→2 targets (reroute) *or* 2 sources→same target (transfer), older `doc_ts` | `judgeSupersession`: SUPERSEDES vs COEXISTS (authority-weighted) | set `valid_to` on the older edge |
| **dedup** | cosine ≥ threshold **or** acronym/numeronym/near-dup/normalized-equal (`normalize.ts`) | `judgeDuplicate`: same entity? | tombstone duplicate, remap edges, learn an alias |
| **redundancy** | >1 active edge type for one (source,target) | `judgeRedundantRelation`: same fact? | delete the lower-priority edge |
| **integrity** | tombstoned endpoint / self-loop / `valid_to<valid_from` | *(deterministic — no judge)* | delete or repair the window |
| **contradiction** | reciprocal `OVERRIDES`/`IS_SUBCOMPONENT_OF`/`DEPENDS_ON` | `judgeContradiction`: truly conflicting? | retire the lower-authority direction |
| **reasoner** | transitive (A→B→C) / ownership chains; premises that vanished | `judgeInference`: valid + useful? | CREATE an inferred edge (lowest authority) / retire stale inferences |
| **causal** | intervention on X → later change in dependent Y, within a window | `judgeCausalLink`: plausible mechanism? | CREATE a `:CAUSES` edge |

### The machinery that keeps it cheap, safe, and convergent
- **Incremental dirty-set scoping** (`heal-scope.ts`): detectors push `WHERE id IN $scope` into Cypher,
  scoped to `heal_dirty` nodes + 1-hop neighbors (full-scan fallback ≥1500 dirty). A settled graph is
  not re-judged.
- **Adaptive budget + idle controller** (`heal-context.ts`): each healer has a per-cycle judge budget
  (grows up to 3× under backlog); a healer idle ≥3 cycles runs only every 3rd cycle. High-stakes
  mutations (authority ≥0.8, cross-type merges, inferences) **escalate to a majority vote**.
- **Memoization with TTL**: settled verdicts are cached so the 60 s loop doesn't re-judge them —
  `:CoexistPair` / `:DistinctPair` / `:NonRedundantPair` **expire** (a wrong verdict self-corrects);
  `:RejectedInference` / `:NonCausalPair` are permanent.
- **Oscillation damper** (`heal-damper.ts`): a `target_ref` healed too often within a window is FROZEN
  (`:FlapState`) — healers skip it, and it's surfaced for human review.
- **Revert-lesson loop**: a human revert writes a `:RevertLesson`; healers never re-apply that ref.
- **Review queue** (`review-queue.ts`): a high-similarity pair the judge ruled DISTINCT becomes a
  `:HealProposal` for a human (accept → merge + learn alias) instead of being silently dropped.
- **Cardinality constraints** (`cardinality.ts`) — the event-driven path: some relations are
  single-holder per target (a System has one `RESPONSIBLE_FOR` owner, defined as `:CardinalityConstraint`
  nodes). When a commit pushes a target over its limit, a cheap Cypher count (no LLM, inside the lock)
  flags a `:CardinalityBreach`; `resolveCardinalityBreaches` runs **first and unconditionally** each
  cycle (outside the lock), judges the competing holders, and retires the superseded one. This catches
  ownership transfers *instantly and structurally* instead of discovering them by a hub-wide pair scan
  that can starve the judge budget.

---

## 6. The reasoning layer (read paths, all judge-gated where they mutate)

- **Answer** (`answer.ts`, `GET /ask`): routes the query (local/global/relational), retrieves
  multi-hop graph context + RAG passages (`rag/retrieve.ts`), and writes a **cited, confidence-scored,
  retired-aware** answer — it uses the *current* owner, never a retired fact, and cites `[n]`. Strict
  grounding: the model may only use supplied sources.
- **Temporal** (`temporal.ts`): `reconstructTimeline(entity)` (`GET /timeline`) emits the chronological
  story of a relationship (asserted/retired events); point-in-time filters (`?at=YYYY-MM-DD`) work on
  `/ask` `/query` `/graph`.
- **Decay** (`:DecayStat`, `GET /decay`): median fact lifespan per (edge-type, source-class), feeding a
  learned recency half-life into confidence — not a global guess.
- **Calibration** (`calibration.ts`, `:CalibrationBin`): a *closed loop* — reverted heals = "wrong",
  settled heals = "right", bucketed by predicted confidence → an empirical raw→calibrated map (clamped).
- **Causal / impact** (`impact.ts`): blast-radius (`computeImpact`), forward prediction over the
  derived `:CAUSES` subgraph (`predictImpact`), and read-only what-if (`whatIf`) — `GET /impact`.
- **Sensemaking** (`sensemaking.ts`): Louvain community detection + LLM summaries (isolated `:Community`
  nodes + a Qdrant collection) answer "what's the overall state of X?" — healers never touch communities.
- **Org intelligence (D2)** — deterministic, no-LLM: expertise finding (`/expertise`), change velocity,
  knowledge silos, and info-flow lag; plus **dynamic salience** (`salience.ts`, `/salience`), an
  in-memory attention signal (never an input to mutations).

> **Also running but not detailed here** (see [CLAUDE.md](../../CLAUDE.md) + [ROADMAP.md](../roadmap/ROADMAP.md)
> for the full mechanics): the **Tier-2** layers — ontology learning (`:OntologyType` periphery, §2.1),
> formal business-rule constraints (`:IntegrityConstraint`, report-only, §2.5), argumentation/
> contradiction linking (§2.2), and the event-driven heal wake (§2.4 lite) — plus `:Commitment` timed
> follow-ups and the D6 weekly knowledge digest. All follow the same propose→judge→atomic/audited/
> reversible discipline as the core.

---

## 7. The control plane and the agents

### Sealed daemon + gateway BFF + access control (v1)
- The daemon's HTTP API (`packages/api/src/server.ts`, `:8088`) enforces **access control v1**
  (`access.ts`, `access-routes.ts`) when `LATTICE_TOKENS` is set: bearer-token **principals** with
  `viewer`/`editor`/`admin` roles (SHA-256 digests, constant-time compare), a **default-deny** route
  table (unclassified routes 403), fact-level **`:VisibilityRule`** filtering enforced *below* answer
  synthesis (the answer LLM never sees restricted evidence), and a **`:QueryAudit`** log. With no
  tokens configured it stays fully open (legacy dev). The legacy single `controlToken` still works as a
  super-admin bearer. Surface (now ~35 routes) includes `/health` `/metrics` `/alerts` `/sources`
  `/graph` `/query` `/ask` `/timeline` `/impact` `/expertise` `/decay` `/calibration` `/explain/:id`
  `/insights*` `/contradictions*` `/report/knowledge` `/learning` `/communities` `/salience*`
  `/constraints*` `/ontology*` `/commitments*` `/procedures*` `/heal/*` `/config` `/bootstrap/*`
  `/whoami` `/audit` `/access/rules` `/connectors/{slack,notion,email}/import`.
- The **gateway** (`packages/gateway/`) is a *separate* process (imports nothing from core). A browser
  authenticates with a shared password → a stateless HMAC-signed cookie; the gateway proxies only an
  **allowlisted** set of daemon routes and **injects the control token** server-side. Secrets never
  reach the browser.
- **Hot-reload config** (`runtime-config.ts`, `:LatticeConfig`): tunables are tiered — `live` (loops
  re-read each reschedule), `restart` (applied at next boot), `envOnly` (display-only). `POST /config`
  applies live knobs immediately and persists restart ones.
- **Bootstrap** (`bootstrap.ts`): a cancellable, progress-tracked bulk-ingest job (the ~3–5 day
  "warm the brain from history" path). **Import connectors** (`packages/api/src/connectors/`) turn a
  **Slack** export, a **Notion** markdown export, and **email** (`.eml`/`.mbox`) into dated documents
  through the ingestion paths — all export/file-first (live OAuth/IMAP sync is roadmap). Each records
  `:SourceHealth` (surfaced at `/sources`). Untrusted document text is **armored** against prompt
  injection before extraction (`extractor.ts armorUntrustedText` — sentinel-wrapped, data-not-
  instructions preamble).

### The agent layer (`packages/agents/`, one-way `agents → core`)
- **Runtime**: an `Agent` takes a request, pulls brain knowledge via `retrieve(...)`, reasons via a
  single-shot LLM (NVIDIA lane), and produces an outcome. `withMemory` wraps every agent: it recalls
  similar past runs (a separate Qdrant store) before, and records the outcome after (fail-open).
- **Six agents**: `pdf` / `docx` / `xlsx` / `pptx` (LLM writes generation code → `script-builder` runs
  it in a temp dir with a timeout → artifact; a **self-repair loop** feeds build errors back, up to 3
  tries), `email` (composes content, writes a `.eml` draft), and `sql` (read-only).
- **SQL safety (3 layers)**: read-only connection → regex guard (`sql-guard.ts`: SELECT/CTE only,
  enforced LIMIT) → pre-execution **judge** (`sql-judge.ts`: static comment/stacked-statement checks +
  an LLM SAFE/UNSAFE verdict; fail-safe rejects).

---

## 8. Durability & crash safety

- **Memgraph persistence**: `IN_MEMORY_TRANSACTIONAL` **plus snapshots + WAL** (per-tx flush) — verified
  to survive a hard `SIGKILL`. The graph, audit trail, memos, and queues all persist.
- **Durable inboxes**: `:IngestDoc` and `:BrainTask` live in Memgraph (no Redis). Content-hash ids are
  idempotent; `recoverInFlight` / `recoverBrainTasks` re-queue anything stuck `processing` on restart;
  exhausted items go to a `failed` DLQ.
- **Rate-limit resilience**: the per-lane throttle + NVIDIA 2-key 429-failover + exponential backoff
  keep ingestion alive under provider limits; on sustained saturation, work backs off and DLQs rather
  than crashing.
- **Backup/restore**: `npm run backup` / `restore` export/import the entire graph (every label + edge +
  property) as one JSON file + trigger Qdrant snapshots — disaster recovery beyond Memgraph's own WAL
  (`backup.ts`, fail-closed restore).

---

## 9. Operational realities (honest)

The differentiated core — the self-correcting graph — is solid and verified on **held-out
synthetic/test datasets with a live LLM judge**. It has **not** been run on real company data at
volume (see the caveat below). The parts that *rent* their intelligence are where it strains:

- **The LLM lanes are the throughput ceiling.** The per-lane throttle now bounds the NVIDIA extraction
  lane independently (~75 RPM), so it no longer starves the free judge/embedding lanes — but the lane
  is still capped by the provider's rate limit, and **sustained throughput + cost at a real company's
  message volume is untested.** This is the single biggest open risk to the whole design.
- **The agent runtime** now has the same 2-key 429-failover + retry as the extractor (was a single
  key). Its logic (retrieve → codegen → self-repair) is sound.
- **Scale is unproven at volume** (largest real run ~75 nodes; the free scale harness measures the
  graph algorithms to 100k synthetically). Ops is single-node/single-operator with gateway password +
  bearer-token RBAC.

**The caveat that governs all of the above:** everything is built, typechecked, and tested on
curated/synthetic data — the system has never ingested real company chatter at volume. Extraction
*accuracy* on messy real text, whether healing makes the graph *converge or drift* over weeks, and
whether the LLM lanes can *keep up and cost-justify* the real firehose are all **unproven**, and no
amount of additional features closes that gap. The hard architectural bet — a brain that corrects
itself, knows its own confidence, and is safe to act on — is genuinely built; whether it *works on
reality* is the open question, and the next real milestone is a sustained run on a real corpus.
