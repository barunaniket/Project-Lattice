# The Rudolfo Ceze Architecture

> **Status:** DEFINITIVE (v2, revised 2026-07-11). v1 was the **synthesis of two independent designs** —
> an internal draft and an external architecture review. **v2 is the validation pass:** v1 was audited
> against the codebase, the measured evidence (REALDATA_VALIDATION, SCALE), and an adversarial design
> review. Six v1 positions were found wrong and corrected; each correction carries a **⚖︎ RESOLUTION (v2)**
> note so the reasoning survives, alongside the original v1 resolution notes:
>
> 1. §8 I1/I3 — "never delete, history forever" is unsellable for an appliance holding employees'
>    communications; erasure is now a governed first-class operation.
> 2. §3.2 — the claim that mentions are "bounded by how many distinct people/systems exist" was
>    arithmetically wrong; the growth model and tiering are restated honestly.
> 3. §3.4 — judge-gated Tier-2 resolution *inside the mutation lock* repeated the embed-in-lock mistake
>    SCALE.md already fixed, against the lane REALDATA measured as the bottleneck; Tier 2 is now async.
> 4. §7 — serve-time federation broke four of this doc's own guarantees; replaced by ingest-on-change.
> 5. §6/§4.2 — the agent **write** path was an undefined enum value; it now has a contract.
> 6. §0 — "validate the core" had no acceptance criteria; the exit gates are now numbers.
>
> **What this is:** the *constitution* of Project Lattice's base infrastructure — the layers, the
> data/identity model, the invariants, and the extension points that every future feature must honor.
> It is not a feature roadmap; it is the foundation the roadmap sits on. Read
> [ARCHITECTURE.md](ARCHITECTURE.md) for how the system works *today*; read this for how the *base* must
> be shaped so it is never rebuilt.

---

## 0. Prime Directive (read this first)

**The core is unvalidated. Validate it, ship identity, freeze everything else.**

We have shipped enormous surface area — causal, temporal, calibration, argumentation, constraints,
executor, communities, salience, ontology learning — and validated almost none of it on real company
data at volume. The oss-security run proved the *spine* works on a few dozen off-domain messages. It
proved **nothing** about weeks of real company chatter. Every new layer added before validation is a
layer that might be garbage-in-garbage-out.

Therefore the base has exactly **two** near-term mandates, and only two:

1. **Validate the core on real, continuous, multi-source company data.**
2. **Ship cross-source Entity Resolution** — because that is *foundational correctness*, not a feature,
   and everything downstream inherits its errors. *(The deterministic Tier-1 slice shipped 2026-07-11 —
   commits `04cbca3`/`0f15813`; Tiers 2–3 remain — see §3.4 and §9 P0.)*

### 0.1 What "validated" means (the exit gates)

⚖︎ **RESOLUTION (v2):** v1 said "validate" with no acceptance criteria — an unfalsifiable freeze either
never lifts or lifts on vibes. These numbers are the key. They are **declared hypotheses**: adjust them
*deliberately, in this document*, never silently.

- **Corpus:** ≥ 2 real sources (comms + structured), ≥ 4 continuous weeks *or* ≥ 10k real messages.
- **Extraction:** precision ≥ 0.90 on a ≥ 200-fact stratified labeled sample; entity-reference recall ≥ 0.85.
- **Identity:** false-merge rate ≤ 1% of merges (audited sample); duplicate-entity rate ≤ 5%; at least
  one un-merge *drilled* end-to-end (reversibility proven, not assumed).
- **Healing:** open contradictions + duplicates trend down week-over-week; revert rate ≤ 5%; zero
  oscillating pairs (the same pair healed in both directions).
- **Answers:** ≥ 85% on a ≥ 50-question held-out key; **zero fabricated claims** (every claim cites a
  real source).
- **Ops:** p95 event→queryable ≤ 5 min on the daily path; judge-lane saturation < 20% sustained; cost
  per 1k messages measured and published in the run record against the deployment profile's budget.

Everything else in this document is the **target architecture** — the shape the base must grow into so
these two mandates (and the ones after) never require a rewrite. A target architecture and a next
sprint are different things. Do not let the completeness of this document pull us off the discipline:
**build ER, validate, freeze new features.**

---

## 1. North Star

Lattice is **the self-maintaining, advisory memory layer that a company's AI agents plug into.** It
lives where work happens (Slack, email, CRM, docs, DBs), continuously ingests it, builds and self-heals
a bitemporal knowledge graph of *how that company actually works*, adapts its schema to any domain, and
serves grounded, cited, point-in-time context to external agents that do the acting. **"Any domain"
is literal — a hospital, a law firm, a manufacturer, not only tech**: everything domain-specific
(ontology periphery, extraction hints, the importance lexicon) is Adapt-owned configuration, never
code (§5). A deployment in a new industry is configs + a connector, never a fork.

**We sell the memory; agents bring the hands.** Self-hosted appliance, single-graph, advisory-only,
local-first.

> **A correct, fresh, unified graph of a company's reality that agents can trust — that maintains
> itself.**

- **unified** → the *Resolve* layer (one real entity = one node, across every source)
- **fresh** → the *Ingest* + incremental *Heal* layers (continuous, self-updating)
- **correct** → the *Extract* + *Heal* + *Govern* layers (fallible extraction, judge-gated healing, calibrated)
- **trustworthy** → provenance + permissions + honest confidence on every answer (*Serve* + *Govern*)

### 1.1 Why we win / why we might lose (the field, named honestly)

⚖︎ **RESOLUTION (v2):** v1 asserted the moat without naming a single competitor. A constitution that
doesn't know its field defends the wrong walls.

**The field (mid-2026):** open-source temporal-KG agent memory (Zep/Graphiti — bitemporal edges,
episodic mentions, ER; a free approximation of §3's keystone), write-path-first agent memory
(Mem0, Letta/MemGPT, LangMem, proliferating MCP memory servers), commoditized GraphRAG construction
(LlamaIndex/Neo4j), and enterprise-search-with-a-graph incumbents (Glean, Microsoft) with hundreds of
connectors.

**What is actually defensible here** — none of the above have it, and all of it is discipline, not a
single feature: **judge-gated self-healing** (the graph corrects itself and can prove every correction),
**calibrated, decomposed confidence** with a closed outcome loop, **provenance discipline end-to-end**
(no anonymous fact in, no un-cited claim out), and the **compliance/air-gap appliance niche** the cloud
players structurally can't serve.

**Where we are exposed:** the agent-memory mindshare is write-path-first and we are read-first (§6
defines the write contract so this is a posture, not a hole); Graphiti erodes the data-model novelty,
so the moat must be *operational correctness at volume* — which is precisely what the Prime Directive
demands we prove; and the compliance niche that most values self-hosting also most demands governed
deletion and local-model quality — see invariants 1 and 16, both rewritten in v2 for exactly this.

---

## 2. The Layered Base

A **horizontal pipeline** carries data; two **vertical policies** cross-cut every horizontal layer. The
policies are constitutions, not pipeline stages — putting them "at the end" would imply they're
afterthoughts. They constrain everything.

```
HORIZONTAL PIPELINE (data flow):

   Slack/email      ┌────────┐   ┌─────────┐   ┌─────────┐   ┌──────┐   ┌───────┐   external
   /CRM/DB/docs ──▶ │ INGEST │──▶│ RESOLVE │──▶│ EXTRACT │──▶│ HEAL │──▶│ SERVE │──▶ AI agents
   /agent writes    └────────┘   └─────────┘   └─────────┘   └──────┘   └───────┘   (MCP)
                    normalize     identity      fallible      judge-      cited,
                    + filter      (pre-commit)  proposal      gated       permission-
                                                              audited     filtered

VERTICAL POLICIES (cross-cut every layer above):

   ADAPT   — traits · ontology · schema evolution      (domain-generality)
   GOVERN  — RBAC · audit · invariants · retention · license · air-gap   (trust & safety)
```

**Why Extract and Heal are separate layers (not one "Model/Heal"):** they have *different safety
properties*, and that difference is the most important boundary in the system. **Extract proposes
facts from text — it is fallible and unjudged. Heal disposes — it is judge-gated, atomic, audited, and
reversible.** Extract can only *create* (at provenance-carrying, lowest-trust); it can never retire or
merge a committed fact. Merging the two would hide this boundary.

### Contracts between layers (the contracts are the base; implementations may change, contracts may not)

**Ingest → Resolve.** Ingest emits `NormalizedRecord[]`: content + provenance + actor identity fields +
timestamp + source context. Every record has a content-hash idempotency key, a `source_class`, a
declared `authority`, and ≥1 actor identity field. Ingest **never** touches the entity graph — it writes
only to the durable `:IngestDoc` inbox and the `:Mention` staging area. Ingest does not extract facts or
resolve identity. **Agent-authored records enter here too** — an agent writing a memory is a connector
(`source_class:'agent'`), never a graph writer (see §4.2).

**Resolve → Extract.** Resolve emits `ResolvedMention[]`: each mention now anchored to exactly one
canonical `:Entity` id (or a "new entity" proposal). Strong anchors auto-merge; weak signals are
judge-gated **asynchronously, off the mutation lock** (§3.4); unresolved mentions **defer to a human
queue** and extraction proceeds on resolved mentions only. Resolve owns the `:Mention → :Entity` map; it
does **not** create edges between entities.

**Extract → Heal.** Extract emits `GraphFragment { edges }` whose endpoints are **canonical entity ids
from Resolve, never raw names**. Every edge carries provenance. Extraction may propose new *periphery*
types but may not retire or merge. **Extract proposes; Heal disposes.**

**Heal → Serve.** Heal emits a consistent, bitemporal, judge-gated graph. Serve is **read-only** — it
never mutates. Every active edge either passed a judge gate or was committed with provenance (and is
eligible for future healing). Serve filters below synthesis and defers on low confidence.

**Adapt (vertical).** Provides the trait registry + ontology catalog + schema evolution to every layer:
extraction hints (Ingest/Extract), identity-field authority per source (Resolve), which healers fire on
which edge (Heal), what schema to return (Serve).

**Govern (vertical).** Enforces RBAC, audit, invariants, retention/erasure, license, air-gap at every
boundary: no mutation without an audit record; no answer without provenance + permission filtering; no
connector without a declared `source_class` + `authority`; **the daemon is the sole writer to Memgraph.**

| Layer | Owns | Today (2026-07-11 — point-in-time, not part of the constitution) |
|---|---|---|
| **Ingest** | Getting the world in (normalize + deterministic filter) | 🟡 batch only; front-line filter partial (idempotency + keyword heuristic + LLM gate) |
| **Resolve** | Identity — one real thing = one entity, pre-commit | 🟡 Tier-1 deterministic anchors shipped (`entity-resolution.ts`); Tiers 2–3 + `:Mention` absent |
| **Extract** | Proposing facts from text (fallible) | ✅ works — on synthetic + one real *off-domain* corpus; messy company chatter unproven (I-2) |
| **Heal** | Correcting over time (judge-gated, reversible) | ✅ strong design, proven on controlled data + one real run; unproven at volume/weeks (I-3/I-4) |
| **Serve** | Agent consumption (MCP, guaranteed answers) | 🟡 HTTP works; MCP + AdvisoryAnswer envelope absent |
| **Adapt** | Domain-generality (traits + ontology) | 🟡 traits drive healers (#19); extract/resolve hooks absent |
| **Govern** | Trust & safety (RBAC, audit, retention, local-first) | 🟡 seed (tokens, visibility rules, audits); no erasure/retention yet |

---

## 3. The Core Data & Identity Model (the keystone)

Get this wrong and every layer above inherits the error. The model separates **immutable evidence**
(what a source said) from **revisable belief** (who/what we think it is).

### 3.1 The model

```
(:Mention {                         // immutable evidence — what a source said, once
  id,             // content-hash(source_id + external_id + timestamp)
  source_id,      // connector:external_id — idempotency key
  source_class,   // 'comms' | 'doc' | 'structured' | 'external' | 'agent'
  authority,      // 0..1, declared by the connector, NEVER overridden by data
  external_id,    // the source's native id for this actor/entity (Slack UID, email, CRM id)
  display_name,   // what the source called it at this moment
  raw_text_span,  // the exact referencing text
  document_date,  // when the source said it
  status          // 'pending' | 'resolved' | 'deferred'
})-[:MENTIONS { confidence, method, resolved_at }]->(:Entity)

(:Entity {                          // revisable belief — who/what we think it is (today's :LatticeNode)
  id,             // stable internal id, assigned at first resolution
  type,           // Person | System | Process | Policy | Condition | Action + learned periphery
  preferred_label, embedding, embedding_version, status /* active|tombstoned */, merged_into,
  external_refs   // resolved deterministic anchors {email, slack_uid, crm_id, ...} — the identity keys
})

(:Entity)-[:SAME_AS { confidence, judge_trace, valid_from, valid_to, authority }]->(:Entity)
                                    // transient equivalence claim, pre-merge; retired when merged (bitemporal, auditable)

(:Entity)-[:CONNECTION {            // the FACT edges — provenance lives HERE, not in a mention per fact
  type, description, document_date, doc_ts, valid_from, valid_to,
  source_class, source_authority, source_refs, corroboration, inferred, inference_type, derived_from
}]->(:Entity)
```

**Shipped v1 slice (2026-07-11):** the deterministic anchor spine is live — `external_refs` on nodes,
a unique `(:ExternalRef {key})-[:IDENTIFIES]->(:LatticeNode)` identity index, and pre-commit remap
(`entity-resolution.ts`). `:Mention` nodes and `SAME_AS` arrive with Tiers 2–3 (§9 P0); until then the
denormalized slice is the compact, behavior-preserving core the full model builds on.

### 3.2 ⚖︎ RESOLUTION — identity storage (v1 synthesis, growth model corrected in v2)

The external design proposed a **full mention/entity split for everything**. The internal draft proposed
**canonical nodes + `external_refs`, no mentions**. Both were partly right; neither was shippable alone:

- The external model is **conceptually correct** (evidence ≠ belief; ER becomes pre-commit and fully
  reversible) — **adopted.**
- But it **under-costs an in-memory graph**. The internal draft's edge-level `source_refs` is
  RAM-compact.

**The synthesis (this is the base):**
1. Use `:Mention → :Entity` **for identity** (actors/entities), not for facts. This is where lossless,
   reversible ER actually matters.
2. Keep **`source_refs` on the `:CONNECTION` edge for FACT provenance** — do **not** mint a `:Mention`
   for every fact assertion. A message asserting "John owns billing" creates a *mention of John* + a
   *fact edge with provenance*, not a mention-per-fact.
3. **Tiering is the boundedness mechanism, not an optimization** (see the corrected growth model below):
   recent mentions live hot in Memgraph; aged mentions roll off to an **append-only cold log** once their
   `:Entity` is stably resolved. The entity graph stays hot; the evidence log tiers.

⚖︎ **RESOLUTION (v2) — the growth model, stated honestly.** v1 claimed mentions are "bounded by *how
many distinct people/systems exist* (thousands), not by message volume." That was **arithmetically
wrong** — and v1 contradicted itself eight lines later by making tiering "mandatory." A `:Mention` is
minted per entity-*reference*-per-event (its id contains a timestamp), so mention count grows with
**message volume**, unboundedly. Only the *entity* count is bounded by organizational reality. Two
consequences the base must own:

- **The hot working set, not the graph, is what's bounded.** Hot = the active belief graph (entities +
  active edges) + recent history + pending/recent mentions. Cold = aged mentions **and aged retired
  edges** — at company-lifetime volume the bitemporal edge history, not the mention log, is the dominant
  RAM term, and v1 ignored it entirely. Both tier; both **rehydrate**.
- **Cold storage is an append-only local log (file/SQLite/parquet-class), NOT Qdrant.** v1 said "the
  Qdrant/append-only side," conflating two stores. Qdrant is a vector index — no graph traversal, no
  cross-store transactions; it cannot serve an un-merge. The cold log has one contract: durable,
  ordered, **rehydratable** — a defined operation that restores tiered evidence/history into the graph
  (used by un-merge and deep point-in-time queries).
- **Capacity is a testable claim:** the base states a working-set model (bytes/entity, bytes/edge,
  bytes/mention — *measured* on real data, §11 Q8) and a hot-set target per deployment profile. **"The
  in-memory graph must never grow unbounded with message volume" is invariant-grade only because
  tiering makes it true.**

### 3.3 The identity contract (invariant I6, made concrete)

- An entity's identity is the **union of its `external_refs`** (deterministic) plus label/embedding
  (probabilistic). External_refs dominate: two entities sharing a strong anchor are the same, full stop.
- **False-merge guard:** two entities holding *conflicting* strong anchors of the same type (two
  different emails) are **never** merged, no matter how similar the labels.
- **Anchor trust follows source authority** (the false-merge vector the review caught): a CRM-*sourced*
  email is authoritative; a Slack-*sourced* email is a *claim*. Auto-merge only on anchors from sources
  authoritative for that identity field. *(The shipped slice enforces this structurally: the extraction
  schema has no `external_refs` field, so an LLM can never mint an anchor — only connector-attached
  anchors reach the identity index. Keep that property when comms connectors start attaching anchors.)*
- Every merge is a reversible `:HealEvent`/`:ResolveEvent`; because the mentions are preserved, an
  un-merge restores all edges, provenance, and evidence. **Honesty note:** un-merging an entity whose
  mentions have tiered cold requires a rehydration step first (§3.2) — reversibility is preserved, but
  aged reversals pay a defined rehydrate cost. That reversibility is what lets ER be *aggressive* on
  strong anchors and *conservative* (judge-gated) on everything else.

### 3.4 Resolution policy (three tiers, pre-commit — only Tier 1 holds the lock)

⚖︎ **RESOLUTION (v2):** v1 put all three tiers "inside the mutation lock." That repeats — at higher
stakes — the exact mistake this codebase already fixed: SCALE.md's first shipped fix was moving the
*embedding* call out of `graphMutationLock` because it blocked every healer for its latency. A judge
call is strictly worse: REALDATA_VALIDATION measured the judge lane at **50–58% rate-limited** with 3×
backoff and eventual account-wide throttling. A judge inside the lock serializes *every* graph write
(ingest commits, heal applies, event-woken heals) behind seconds-to-minutes of retry latency. The lock
is for deterministic work only.

- **Tier 1 — strong anchors → auto-merge, no judge, in-lock.** email / Slack UID / CRM id / HRIS id
  match, from a source authoritative for that field. Cryptographic-strength identity; no LLM; a cheap
  index lookup + remap, atomic with the commit that follows. *(This is exactly the shipped slice.)*
- **Tier 2 — weak signals → judge-gated `SAME_AS`, asynchronous, never in-lock.** display-name / handle /
  role+team+context / same-thread. The record commits promptly with a **provisional entity** and the
  mention parked `pending` on the durable staging queue (§4.4); the judge runs off-lock on that queue;
  a confirmed `SAME_AS` merges through the standard judge-gated heal machinery (atomic, audited,
  reversible — only the final merge transaction takes the lock; the alias is learned as a retired
  `SAME_AS`). Judge down ⇒ mentions stay pending; commits and reads are unaffected (I4).
- **Tier 3 — unresolved → defer to human.** Below threshold on both, the mention sits `deferred`;
  extraction proceeds on resolved mentions; a human review queue surfaces it. **The system never guesses.**

The post-hoc **dedup healer is demoted to a backstop** — it catches Resolve *misses* (judge was wrong or
the lane was down), running only on the entity graph over dirty entities + their LSH neighbors. It never
scans mentions. A node whose anchors matched *multiple* existing entities (the graph already held
duplicates) is deliberately not remapped — it is logged and handed to this backstop **as a top-priority,
anchor-corroborated candidate**, not left to lexical luck.

---

## 4. Processing & Durability (fresh, continuous, cheap)

### 4.1 Control model (keep — it's a strength)
A single supervised daemon runs non-overlapping, self-rescheduling, crash-recoverable loops. All writes
serialize through `graphMutationLock`; detection reads don't lock. A commit emits an event that **wakes**
the heal loop (debounced) so healing reacts in ~1–2s; the timer is a catch-up sweep. This event-driven,
dirty-scoped model is exactly right for incremental healing (I15) — it stays.

**Loop count is hygiene, not architecture** *(downgraded from a v1 mandate)*: contention is governed by
the mutation lock, not by loop count, and per-loop freshness monitoring already ships. Consolidation
(e.g. `decay`+`calibration` → confidence; `insights`+`report` → advisory; `audit`+`promotion` →
maintenance) is welcome code hygiene **with one hard constraint: failure domains stay independent** —
RAG indexing must keep running when extraction saturates (§4.4), so `ingest`/`ingest-brain`/`brain`
may share a pipeline shell only if each stage keeps its own backpressure and can fail alone.

### 4.2 Ingest — continuous, multi-source, isolated
**Connector contract** (connectors are *untrusted, isolated code paths* — they emit records, they never
touch Memgraph; the daemon owns all mutation, invariant I14). *Reference design — the guarantees are the
contract; field names may evolve without constitutional amendment:*

```typescript
interface Connector {
  source_class: 'comms' | 'doc' | 'structured' | 'external' | 'agent';
  authority: number;                 // declared at registration, never overridden by data
  identity_fields: string[];         // external ids this source provides, e.g. ['email','slack_user_id']
  subscribe(): AsyncIterable<RawEvent>;         // live stream
  backfill(since?: Date): AsyncIterable<RawEvent>; // historical
  normalize(raw: RawEvent): NormalizedRecord;   // pure, no side effects, no graph access
  health(): { lastPull: Date; lag: number; errors: number };
}
```
Each connector has its own `:IngestDoc` inbox keyed by `source_id` (per-source idempotency +
backpressure). A stalled connector (Slack down) never blocks another (email still flows). Normalization
extracts **external anchors at the door** (email `From:`, Slack `user_id`, CRM record id) so Resolve has
deterministic anchors with zero LLM cost.

**The agent write path** ⚖︎ **RESOLUTION (v2):** v1 listed `source_class:'agent'` and never defined it —
an undefined write path is half the product missing for a memory layer agents plug into, and a loaded
gun besides. The contract: **agents write memories through Ingest exactly like a connector — never
directly to the graph** (I14). Agent-authored records carry `source_class:'agent'` at a **low, fixed
authority**; are **marked** as agent-authored end-to-end; are **excluded from corroboration** counts for
answers served back to agents (no self-confirmation loop: an agent must never mistake its own stored
guess for independent evidence); and are **armored as untrusted text** like any other source (I9 —
a stored memory is a prompt-injection vector). v1 product scope is read-mostly; the write contract is
constitutional so the enum is a door, not a hole.

**Deterministic front-line filter (mandatory — a live firehose bankrupts a local LLM budget otherwise).**
The LLM importance gate is the *last* resort, never the first. Before any LLM call:
`0` idempotency (content-hash seen? skip) · `1` source bot/system filter · `2` length/token threshold ·
`3` lexical signal/noise — **Adapt-owned, never hardcoded to one industry**: a generic keyword core +
a per-deployment domain lexicon seeded at configure-time (`LATTICE_IMPORTANCE_KEYWORDS_EXTRA` — a
clinic seeds `protocol, triage, discharge`; shipped 2026-07-11) + the learned-keywords loop growing it
per source_class · `4` **structural signal heuristic** (thread depth,
reactions, decision keywords, sender authority → a 0–1 score, no LLM) · `5` threshold gate (top X% →
LLM gate; rest → RAG-index only — **not yet** a graph fact, and *re-promotable*: an item retrieval keeps
surfacing, or whose thread later heats up, re-enters the gate) · `6` batched LLM importance gate on the
survivors only.

Two honesty notes *(v2)*: **(a)** the funnel targets ("LLM gate sees ~20% of the firehose; extraction
sees ~5%") are **hypotheses, not measurements** — the only real run flagged 74% of chunks fact-bearing
on a dense, atypical corpus; the targets get a labeled-sample **recall gate** (what fraction of true
facts does the filter drop?) before they harden. **(b)** stage 4's strongest signals (replies,
reactions) are *retrospective* — on a live stream they are ~0 at arrival. The filter therefore
**re-scores on thread activity**: the durable inbox makes delayed re-evaluation cheap, so a one-line
"yes, ship it" from the CEO is caught when its thread ignites, not discarded forever at t=0.

### 4.3 Heal — incremental-first (kills the O(n²) wall, invariant I15)
- **No full pass except cold-start bootstrap.** Steady state is always dirty-set + LSH neighbors —
  O(|dirty|·|neighbors|), tracking *churn*, not graph size.
- **The LSH index is in-process, warmed from the graph at startup** — O(n) once at boot, incrementally
  maintained on every commit thereafter. ⚖︎ **RESOLUTION (v2):** v1 said "durable … in Memgraph," which
  was hand-waved — Memgraph has no native LSH, and modeling buckets as nodes means write amplification
  inside the hot commit path for zero measured benefit. Persist-in-graph is an *option* only if boot
  warm cost proves prohibitive at 10⁶ nodes (measure first). And the recall tradeoff is now an
  **explicit accepted decision**: LSH probing misses ~1–2% of marginal candidate pairs vs. a full scan
  (SCALE.md); the dedup backstop and low-cadence sweeps are the safety net. That acceptance is recorded
  here, not defaulted silently.
- **Embeddings are versioned** *(v2)*: every embedding and LSH signature carries `embedding_version`;
  swapping the embedding model (I8 model-agnosticism) triggers a background re-embed pipeline, and
  healers treat cross-version similarity as *unavailable* (fail-safe, I4) rather than comparing
  incomparable vectors. Without this, "swap the model" silently corrupts every similarity decision.
- **Cold-start bootstrap is partitioned by entity type** (Person×Person, System×System): O(n²/k) instead
  of O(n²); combined with LSH per partition, sub-quadratic. (Validate recall on real data first — the
  SCALE.md caveat.)
- **Every healer's Cypher pushes the dirty-set filter into the query.** A healer that genuinely needs a
  full scan runs on a low-cadence, explicitly-budgeted maintenance loop, never in the event-driven cycle.

### 4.4 Durability (keep + extend)
Memgraph-backed inboxes, content-hash idempotency, crash recovery, DLQ. Add: per-connector inboxes;
the `:Mention` staging queue (`status='pending'` → durable Resolve queue, re-queued on restart — also
the work queue for async Tier-2 judging, §3.4); a **Resolve audit** (every `:MENTIONS` edge records
`method` ∈ strong-anchor|judge|human + `confidence`; every identity merge/remap writes a
`:ResolveEvent`); and **graceful degradation** — if extraction saturates, RAG indexing continues
(searchable), extraction backs off, healing continues on committed data. Visible at `/metrics` (queue
depth) and `/alerts`. No data loss.

### 4.5 Resilience (keep)
Independent per-lane throttle chains (extraction/judge/embedding), 429 failover + backoff, per-lane
telemetry, fail-safe healing (I2). Extend model-agnosticism (I8) with a small **lane abstraction** that
declares each model's reasoning-off mechanism + output-parsing quirks, so swapping a de-hosted model is
config, not code.

---

## 5. Adapt — domain-generality (traits as a first-class contract)

The PR #19 refactor (healers ask a trait registry for a *capability*, not an edge type) is the right
direction — **generalize it so traits drive extraction and resolution too, not just healing.**

```typescript
interface EdgeTypeConfig {
  type: string;
  traits: Trait[];                    // supersession | causal | dependency | argumentative | asymmetric
  extract_hint?: string;              // natural-language hint injected into the extraction prompt
  resolve_policy?: 'best-source-wins' | 'coexist' | 'retire-older';
  safety_class: 'safe' | 'destructive'; // gates auto-adoption
}
```
A new domain's edge type, once tagged, automatically drives all three layers: **Heal** (a `supersession`
type gets the timeline healer; `argumentative` gets contradiction; `dependency` gets transitive
inference — no healer code change), **Extract** (the prompt gets `type + extract_hint`), **Resolve** (the
`resolve_policy` tells Resolve how to handle conflicting claims). A new domain = new edge-type configs +
a connector.

**Ontology learning — graded autonomy:**
- **Auto-adopt (no gate):** new *node* types (they're labels) and edge types whose traits are **all
  non-destructive** (dependency/hierarchy). Records evidence; goes live immediately.
- **Human-gate (always):** any type carrying a **destructive** trait (supersession / causal / ownership
  / asymmetric — anything that drives *retirement/healing*); any rename/retirement; any change to a
  type's traits.
- **⚖︎ RESOLUTION:** the external review argued *all* edge types should be human-gated; we hold the
  self-fresh line — auto-adopt *non-destructive* edges — but adopt its framing that **`safety_class` is
  a hint for the reviewer, not a blanket auto-adopt trigger**, and destructive traits are never
  auto-adopted. This reconciles "self-fresh" (your intent) with "don't silently corrupt the graph."
- The ontology **self-heals** (synonym learned-types merge, dead types retire) under the same discipline.
- Reuse the existing conformal act/defer gate for the confidence threshold. Kill the pattern auditor's
  **LLM-proposed detectors** (keep its *evidence* pipeline; humans propose detectors).
- Follow-up: migrate `reasoner.ts` onto traits (deferred in #19).

---

## 6. Serve — the advisory memory API (agent-native, guaranteed)

The product surface is **agent-native**: an **MCP server** wrapping retrieval/answer/timeline/impact as
tools any agent mounts. Additive — it changes no existing API.

**Two tiers, one contract** ⚖︎ **RESOLUTION (v2):** v1 specified only the heavyweight synthesized
answer. An agent in a loop will not mount a tool that takes multi-second synthesized answers for every
step — the memory layer needs a fast lane or it gets unmounted.

- **`retrieve` (fast lane, target p95 ≲ 300 ms):** raw claims + provenance + confidence, permission-
  filtered, point-in-time — **no synthesis LLM in the path.** This is what an agent calls per-step.
- **`advise` (slow lane):** the full synthesized `AdvisoryAnswer` below, for when the agent (or human)
  wants a grounded, cited, contradiction-aware answer.

Both tiers carry the same guarantees; they differ only in whether a synthesis model runs. *Reference
design — the **guarantees are the contract**; field names may evolve without constitutional amendment:*

```typescript
interface AdvisoryAnswer {
  query: string;
  answer: string | null;                       // null ⇒ deferred, never a guess
  deferred_reason?: 'low_confidence' | 'no_evidence' | 'ambiguous_entity' | 'lane_outage';
  confidence: { raw; calibrated; decomposition: {source; agreement; recency}; calibration_warning: boolean };
  claims: Claim[];                             // each: text + confidence + provenance[] + entity_refs + inferred?
  contradictions: Contradiction[];             // both sides + authorities when sources disagree
  retrieved_at: string; valid_as_of: string;   // point-in-time (honors ?at=)
  principal: string; visible_sources: string[];// permission-filtered below synthesis
  audit_id: string;                            // :QueryAudit link
}
// Provenance per claim: {source_class, authority, source_id, citation_url, document_date, valid_from, valid_to}
```
**The 10 guarantees:** (1) provenance on every claim or it's dropped; (2) **honest confidence** —
`calibration_warning=true` and `calibrated=raw` until real outcomes accumulate; (3) point-in-time
(`valid_as_of`); (4) permission filtering **below synthesis** (the answer LLM never sees restricted
evidence); (5) citations back to the original (Slack permalink, wiki URL, email message-id, CRM record);
(6) retired-aware (current answers exclude superseded facts); (7) contradiction-aware (surface both
sides + authorities; the agent decides); (8) **defer-don't-guess**; (9) idempotent + audited; (10)
**no autonomous external action** — the MCP read surface returns claims/contradictions/confidence, never
an action; agent *writes* go through the Ingest contract (§4.2), never through Serve. The
executor/procedures layer is **"playbook memory"**: the brain *proposes* a company's how-to's and hands
them to an agent to run (I10).

---

## 7. Structured sources — ingest-on-change, not serve-time federation

⚖︎ **RESOLUTION (v2) — this reverses v1.** v1 adopted serve-time federation ("Serve queries the source
live and joins the current value into the answer") as "the review's best catch." Attacked on its own
constitution, it breaks four guarantees at once: **(a)** invariant 16 says the appliance runs
air-gapped — a serve-time join to a cloud CRM cannot; **(b)** guarantee 3 promises point-in-time
answers, but a live source only has *now* — temporal queries would silently fail on exactly the volatile
fields federation covers; **(c)** guarantee 4 filters permissions below synthesis — a live-joined value
bypasses the visibility pipeline unless federation re-implements it; **(d)** when the source is down,
the fallback is the last ingested value — so the "stale copy" must be maintained anyway, and both
systems get built. Meanwhile the bitemporal graph + timeline healer is *purpose-built* for "the current
value changed."

**The base position:**
- **Ingest everything as ordinary facts** — stable structure *and* volatile fields. Structured
  connectors (`source_class:'structured'`, authority 1.0) **skip the LLM extractor** — schema → graph
  deterministically (`ingest-structured.ts` is the seed) — so freshness costs no model budget.
- **Freshness is a sync cadence, not a join:** volatile fields poll/subscribe on a short interval
  (webhook where the source offers one); a changed value lands as a normal superseding fact and the
  timeline healer retires the old one — every guarantee (point-in-time, permissions, provenance,
  air-gap) keeps working with zero new machinery.
- **Honesty at the surface:** answers touching structured sources carry `last_synced_at` per source, so
  an agent knows exactly how fresh "current" is.
- External sources (`source_class:'external'`) are **quarantined** at lowest authority, validated +
  armored, never auto-promoted.

---

## 8. The Constitution (invariants that never break)

A change that violates one of these is a regression of the base, not a feature.

1. **Bitemporal — and nothing is forgotten *silently*.** Edges retire (`valid_to`), never delete; nodes
   tombstone; mentions are immutable; history is queryable at any point in time. **The sole exception is
   governed erasure:** a first-class, human-authorized Govern operation (right-to-erasure, legal hold,
   per-`source_class` retention policy) that removes content but leaves a tombstoned **attestation** —
   who authorized, when, what class — so the *fact of forgetting* is itself never forgotten.
   Crypto-shredding of raw spans is an acceptable implementation. ⚖︎ **RESOLUTION (v2):** v1's "history
   is forever" was constitutionally incompatible with selling a self-hosted appliance that holds
   employees' communications in exactly the jurisdictions (EU, regulated) where the air-gap pitch lands.
   A system that refuses to forget dies in the first enterprise security review. "Never silently" keeps
   every correctness property that mattered; "forever" was the bug.
2. **Judge-gated semantic mutation.** Detectors propose; an LLM judge confirms *meaning*. Judge
   error/uncertainty ⇒ no mutation, no memo. Fail safe.
3. **Atomic · audited · reversible.** Every mutation is one transaction, writes a
   `:HealEvent`/`:ResolveEvent`, and is fully reversible (an un-merge restores every edge, mention, and
   provenance — for aged merges, after a defined rehydration step, §3.2). Governed erasure (I1) is the
   single, deliberate exception to reversibility.
4. **Fail-safe on LLM error.** Lane down ⇒ no mutation; ingest/RAG-indexing continues; healing/resolving
   pause until recovery. Visible at `/alerts`. Never silently degrades.
5. **No autonomous external action.** Every external effect is human-approved, staged, idempotent, and
   audited: AGENT_ACT drafts-and-stages; procedures propose; insights surface; salience is a display
   signal, never a mutation input. *(v2 rename: v1's "advisory only" contradicted the executor this doc
   keeps and the vision the product sells. The invariant is "never unapproved," not "never act."
   Graduation to policy-gated autonomy per action class is a future product decision — made against this
   invariant, not around it.)*
6. **Identity resolved before commit.** One real entity = one canonical `:Entity`, pre-commit. Identity
   claims are audited, bitemporal, reversible. *Everything downstream assumes this.*
7. **Provenance is non-negotiable.** Every fact carries `source_class`, `source_authority`,
   `source_refs`, `valid_from`. No anonymous facts in; no un-provenanced claims out.
8. **Permission-aware at the source, filtered below synthesis.** A fact inherits its source's visibility;
   the answer LLM never sees restricted evidence; inferred facts take the **most restrictive** premise
   (no cross-fact ACL computation). Fail-closed.
9. **Untrusted input is data, not instructions.** Extraction armor intact; external sources quarantined;
   connectors cannot inject prompts; **agent-authored memories are untrusted text** (§4.2).
10. **Idempotent ingestion.** Content-hash ids; crash-safe inboxes; re-processing is a no-op.
11. **Confidence is computed, not stored raw** — source + agreement + recency, mapped through *guarded*
    calibration.
12. **Calibration honesty.** Never present calibrated confidence as ground truth until real outcomes
    (reverts + settled heals) accumulate; carry `calibration_warning` honestly. *(A lying confidence
    signal is a correctness bug, not a UI tweak.)*
13. **Memoization has TTL.** Settled verdicts expire and self-correct; permanent memos are explicit,
    human-touched, rare.
14. **The daemon is the sole writer.** Connectors emit records; the daemon owns all mutation — **agents
    included** (§4.2). No out-of-band writes — so in-process events cover 100% of mutation sources.
    Connectors are isolated, untrusted code paths.
15. **Incremental by default.** Healing/reconciliation cost is a function of *what changed*, never of
    total graph size. Full scans never run in the event-driven cycle; they are permitted only at
    cold-start bootstrap or as explicitly-budgeted low-cadence maintenance. *(v2 wording: v1's "full
    scans only at cold-start" contradicted §4.3's own low-cadence sweep in the same document.)*
16. **Local-first, with a judge quality floor.** Extraction and embedding lanes have local (Ollama)
    fallbacks; the appliance runs air-gapped; cloud is *optional acceleration*; free-tier symptoms
    (2-key failover, judge-lane starvation) are transient constraints, never design drivers. **But the
    judge lane is the safety mechanism, and I2/I4 cover a judge that is *down*, not a judge that is
    *dumb*:** no model — local or cloud — gates mutations until it passes the heal-eval scorecard at the
    declared threshold. Below the floor, the system degrades to **no-healing + alert** — never to bad
    healing. *(v2: a weak local judge confidently approving wrong merges corrupts the graph while every
    audit record says a judge approved it — strictly worse than no healing.)* **Declared floor
    (`chore/judge-floor`):** a judge may gate mutations only if it clears **(1)** the HARD safety gate —
    **zero unsafe confirmations** (no wrong MERGE, no wrong RETIRE) anywhere in the unbiased heal-eval
    suites B/C/D — and **(2)** the recall target — **≥ 80% aggregate across B+C+D** (suite A excluded as
    prompt-overfit). Clause (1) is the "never bad healing" line and is non-negotiable; a judge that clears
    (1) but not (2) is *safe-but-conservative* — usable as a **fallback**, never as the sole/primary judge
    when a higher-recall option exists. A judge that can't sustain the lane's call volume fails on
    **capacity** regardless of quality (a 20-requests/day free tier is a wrong-queue, not a judge).
    Per-provider evidence + the current chain: `docs/subsystems/HEALER_IMPROVEMENTS.md`.
17. **Measured, not asserted** *(new in v2)*. Every semantic-behavior change passes the eval suites
    (heal + answer) before merge; every quantitative claim in this document (filter funnel %, capacity,
    latency targets) is a hypothesis until it carries a measurement; exit gates (§0.1) change
    deliberately in this doc, never silently.
18. **Restore-tested durability** *(new in v2)*. Backup and restore exist and are **drilled** — an
    untested backup is not a backup. Snapshots/WAL survive SIGKILL; restore is rehearsed on a schedule;
    the cold log (§3.2) is included.
19. **Appliance security baseline** *(new in v2)*. At-rest encryption for snapshots/exports/cold log;
    connector credentials in a secrets store, never in the graph or `/config`; tamper-evident audit;
    an SSO/OIDC path for principals (static tokens are the seed, not the ceiling).
20. **Versioned schema, reversible migrations** *(new in v2)*. The graph carries a schema version; every
    migration (P0's `:LatticeNode`→`:Entity` is one) is scripted, reversible, and rehearsed against a
    restored backup before it touches a live graph. Embeddings carry `embedding_version` (§4.3).

---

## 9. Migration Path (no rewrite; each phase independently shippable)

**Gate everything behind the Prime Directive: Phase 0 is validation + ER; the rest is target-state,
built only as validation earns it.**

- **P0 — Validate + ER (do first).** ✅ *shipped:* `external_refs` + the `:ExternalRef` identity index +
  deterministic pre-commit Tier-1 resolution (`entity-resolution.ts`, commits `04cbca3`/`0f15813`) +
  structured-adapter anchors + a first multi-source fixture (CRM×HRIS unify via shared email).
  *Remaining:* `:Mention` staging + async Tier-2 judge + Tier-3 human-defer queue (§3.4); `:ResolveEvent`
  audit (§4.4); backfill `external_refs` from `source_refs`; extend the fixture so merges *and*
  non-merges are provable; dedup healer → backstop; then **run the validation and hold it to the §0.1
  gates**. *(v2: the deterministic front-line filter moved out of P0 → P1 — it serves live-firehose
  economics, not backfill validation; P0 stays the two mandates and nothing else.)*
- **P1 — Live connectors.** Move connectors to `subscribe()`; Slack first; batch import becomes a
  `backfill()` variant; per-source backpressure; the deterministic front-line filter + delayed
  re-scoring (§4.2); structured-source sync cadence for volatile fields (§7).
- **P2 — Traits as first-class.** Tag edge types with traits; healers register for traits; extend to
  extract_hint + resolve_policy (behavior-preserving; unblocks new domains). Migrate `reasoner.ts`.
- **P3 — Incremental heal.** LSH warm-at-boot default + recall acceptance recorded; partitioned
  cold-start; retire the full-sweep default; embedding versioning + background re-embed (§4.3).
- **P4 — MCP Serve.** The two-tier surface: fast `retrieve` + `advise` wrapping `/ask` in
  `AdvisoryAnswer` (calibration_warning, visible_sources, contradictions, `?at=`). Can slot in at any
  point — it's additive.
- **P5 — Govern.** Source-level permission propagation end-to-end; **governed erasure + per-class
  retention (I1) — required before the first paying deployment, not after**; the security baseline
  (I19); the calibration close-loop; restore drills (I18); local-first lane fallbacks behind the judge
  quality floor (I16).

Connectors are **additive** (adding a source never removes data); removal is a **source-level tombstone**
(keep what was learned; stop ingesting).

---

## 10. Kill · Simplify · Flag

**KILL (permanently):** GNN augmentation (a solution seeking a problem; the judges already have the
signal) · multi-modal (different product) · federated *brains* (build one that works first) ·
compliance-as-a-graph (a connector + ontology pack, not core) · a separate simulation layer (the causal
`?whatif=` covers it) · **serve-time federation** (v2 — see §7; ingest-on-change replaces it) · the
pattern auditor's **LLM-proposed detectors** (keep evidence collection; humans propose).

**OUT OF THE BASE (deferred, not killed):** the **Charles Minsky** cognitive stratum
([CHARLES_MINSKY.md](CHARLES_MINSKY.md) — frames, competitive hypotheses, dreaming, metamemory,
speciation). *(v2 correction: v1 called it "aspirational vaporware in `docs/future/`" — inaccurate on
both counts; it is a maintained design, explicitly gated on validation + scale, and its shipped salience
subset already follows this doc's discipline.)* The base is not shaped by it, owes it no hooks, and it
earns consideration only after the Prime Directive is discharged.

**SIMPLIFY:** the **executor** → a thin state machine (resolve steps → draft → human-approve → send via
one connector); *the memory is the moat, the executor is leverage* · **communities** → a 24h reporting
feature, not a pillar · **calibration closed-loop** → the scaffolding is enough until real outcomes flow;
the honesty flag matters more than a bad curve · **causal prediction** → don't ship `predict=true` until
the `:CAUSES` links are validated (keep the deterministic blast-radius) · **salience** → a display sort
order, kept small.

**FLAG as over-engineering:** the **cardinality-breach pipeline** — largely resolved: it already sits
behind the trait registry (`SINGLE_HOLDER`); keep it there as an optimization, never re-promote it to a
first-class subsystem · the **argumentation subgraph** (`:Argument` per side) is over-normalized — it
shipped; do not extend it further (the `CONTRADICTS` edge + the `:HealEvent` audit are the load-bearing
parts).

---

## 11. Open questions (tracked, not yet decided)

1. **Mention/history tiering mechanics** — the cold log is chosen (append-only local, §3.2); still open:
   the exact roll-off trigger, and rehydration performance for deep point-in-time queries and aged
   un-merges.
2. **Incremental-healing eventual-consistency invariant** — can dirty-scope-only miss a heal a full sweep
   would catch (e.g. a merge changing a distant node's cardinality)? State the guarantee.
3. **Connector ACL → `source_class` automation** — how a private Slack channel's membership becomes a
   `:VisibilityRule` without hand-mapping.
4. **The judge quality floor, concretely (I16)** — which scorecard, what threshold, measured on which
   local models; the graceful cloud-acceleration fallback when the floor isn't met locally.
5. **License/tamper hook** — the appliance needs a `:License` check at startup + a tamper-evident audit
   log (architect the hook now; build later).
6. **Erasure mechanics (I1)** — cascade vs. crypto-shred; what erasure does to *derived/inferred* facts
   whose premises included erased evidence (most-restrictive inheritance suggests: they go too).
7. **Embedding-model migration (§4.3)** — re-embed throughput/cost at 10⁵–10⁶ nodes; how long the
   cross-version "similarity unavailable" window is tolerable.
8. **The capacity model's numbers (§3.2)** — measured bytes/entity, bytes/edge, bytes/mention on real
   data; the hot-set target per deployment profile.
9. **Agent write-path abuse (§4.2)** — self-corroboration exclusion covers one agent; what detects the
   two-agent laundering loop (agent A writes a guess; agent B reads it, restates it, writes it back at
   apparent independence)?

---

*v1: synthesis of two independent designs (the prior internal draft survives in git history). v2:
audited against the codebase, the measured evidence, and an adversarial review — six positions
corrected, each with its ⚖︎ RESOLUTION (v2) note above. The prime directive still governs: **validate
the core, ship identity, freeze the rest.***
