# The Rudolfo Ceze Architecture

> **Status:** DEFINITIVE (v1). This is the **synthesis of two independent designs** — an internal draft
> and an external architecture review — reconciled into one base. Where the two disagreed, the
> resolution is recorded inline in a **⚖︎ RESOLUTION** note so the reasoning survives.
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
   and everything downstream inherits its errors.

Everything else in this document is the **target architecture** — the shape the base must grow into so
these two mandates (and the ones after) never require a rewrite. A target architecture and a next
sprint are different things. Do not let the completeness of this document pull us off the discipline:
**build ER, validate, freeze new features.**

---

## 1. North Star

Lattice is **the self-maintaining, advisory memory layer that a company's AI agents plug into.** It
lives where work happens (Slack, email, CRM, docs, DBs), continuously ingests it, builds and self-heals
a bitemporal knowledge graph of *how that company actually works*, adapts its schema to any domain, and
serves grounded, cited, point-in-time context to external agents that do the acting.

**We sell the memory; agents bring the hands.** Self-hosted appliance, single-graph, advisory-only,
local-first.

> **A correct, fresh, unified graph of a company's reality that agents can trust — that maintains
> itself.**

- **unified** → the *Resolve* layer (one real entity = one node, across every source)
- **fresh** → the *Ingest* + incremental *Heal* layers (continuous, self-updating)
- **correct** → the *Extract* + *Heal* + *Govern* layers (fallible extraction, judge-gated healing, calibrated)
- **trustworthy** → provenance + permissions + honest confidence on every answer (*Serve* + *Govern*)

---

## 2. The Layered Base

A **horizontal pipeline** carries data; two **vertical policies** cross-cut every horizontal layer. The
policies are constitutions, not pipeline stages — putting them "at the end" would imply they're
afterthoughts. They constrain everything.

```
HORIZONTAL PIPELINE (data flow):

   Slack/email      ┌────────┐   ┌─────────┐   ┌─────────┐   ┌──────┐   ┌───────┐   external
   /CRM/DB/docs ──▶ │ INGEST │──▶│ RESOLVE │──▶│ EXTRACT │──▶│ HEAL │──▶│ SERVE │──▶ AI agents
                    └────────┘   └─────────┘   └─────────┘   └──────┘   └───────┘   (MCP)
                    normalize     identity      fallible      judge-      cited,
                    + filter      (pre-commit)  proposal      gated       permission-
                                                              audited     filtered

VERTICAL POLICIES (cross-cut every layer above):

   ADAPT   — traits · ontology · schema evolution      (domain-generality)
   GOVERN  — RBAC · audit · invariants · license · air-gap   (trust & safety)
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
resolve identity.

**Resolve → Extract.** Resolve emits `ResolvedMention[]`: each mention now anchored to exactly one
canonical `:Entity` id (or a "new entity" proposal). Strong anchors auto-merge; weak signals are
judge-gated; unresolved mentions **defer to a human queue** and extraction proceeds on resolved mentions
only. Resolve owns the `:Mention → :Entity` map; it does **not** create edges between entities.

**Extract → Heal.** Extract emits `GraphFragment { edges }` whose endpoints are **canonical entity ids
from Resolve, never raw names**. Every edge carries provenance. Extraction may propose new *periphery*
types but may not retire or merge. **Extract proposes; Heal disposes.**

**Heal → Serve.** Heal emits a consistent, bitemporal, judge-gated graph. Serve is **read-only** — it
never mutates. Every active edge either passed a judge gate or was committed with provenance (and is
eligible for future healing). Serve filters below synthesis and defers on low confidence.

**Adapt (vertical).** Provides the trait registry + ontology catalog + schema evolution to every layer:
extraction hints (Ingest/Extract), identity-field authority per source (Resolve), which healers fire on
which edge (Heal), what schema to return (Serve).

**Govern (vertical).** Enforces RBAC, audit, invariants, license, air-gap at every boundary: no mutation
without an audit record; no answer without provenance + permission filtering; no connector without a
declared `source_class` + `authority`; **the daemon is the sole writer to Memgraph.**

| Layer | Owns | Today |
|---|---|---|
| **Ingest** | Getting the world in (normalize + deterministic filter) | 🟡 batch only |
| **Resolve** | Identity — one real thing = one entity, pre-commit | ❌ absent (id-equality + post-hoc dedup) |
| **Extract** | Proposing facts from text (fallible) | ✅ works |
| **Heal** | Correcting over time (judge-gated, reversible) | ✅ strong |
| **Serve** | Agent consumption (MCP, guaranteed answers) | 🟡 HTTP works; MCP absent |
| **Adapt** | Domain-generality (traits + ontology) | 🟡 traits landed (#19) |
| **Govern** | Trust & safety (RBAC, audit, local-first) | 🟡 seed |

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
  preferred_label, embedding, status /* active|tombstoned */, merged_into,
  external_refs   // resolved deterministic anchors {email, slack_uid, crm_id, ...} — the identity keys
})

(:Entity)-[:SAME_AS { confidence, judge_trace, valid_from, valid_to, authority }]->(:Entity)
                                    // transient equivalence claim, pre-merge; retired when merged (bitemporal, auditable)

(:Entity)-[:CONNECTION {            // the FACT edges — provenance lives HERE, not in a mention per fact
  type, description, document_date, doc_ts, valid_from, valid_to,
  source_class, source_authority, source_refs, corroboration, inferred, inference_type, derived_from
}]->(:Entity)
```

### 3.2 ⚖︎ RESOLUTION — the two designs disagreed here; this is the synthesis

The external design proposed a **full mention/entity split for everything**. The internal draft proposed
**canonical nodes + `external_refs`, no mentions**. Both were partly right; neither was shippable alone:

- The external model is **conceptually correct** (evidence ≠ belief; ER becomes pre-commit and fully
  reversible) — **adopted.**
- But it **under-costs an in-memory graph**: a `:Mention` per entity-reference-per-event grows unbounded
  in RAM at firehose volume, on customer appliance hardware. The internal draft's edge-level
  `source_refs` is RAM-compact.

**The synthesis (this is the base):**
1. Use `:Mention → :Entity` **for identity** (actors/entities) — bounded by *how many distinct
   people/systems exist* (thousands), not by message volume. This is where lossless, reversible ER
   actually matters.
2. Keep **`source_refs` on the `:CONNECTION` edge for FACT provenance** — do **not** mint a `:Mention`
   for every fact assertion. A message asserting "John owns billing" creates a *mention of John* + a
   *fact edge with provenance*, not a mention-per-fact.
3. **Add a mention retention/tiering policy** (neither design had it, and it is mandatory for an
   in-memory appliance): recent mentions live hot in Memgraph; aged mentions roll off to cold storage
   (the Qdrant/append-only side) once their `:Entity` is stably resolved. The entity graph stays hot;
   the evidence log tiers. **The in-memory graph must never grow unbounded with message volume.**

### 3.3 The identity contract (invariant I6, made concrete)

- An entity's identity is the **union of its `external_refs`** (deterministic) plus label/embedding
  (probabilistic). External_refs dominate: two entities sharing a strong anchor are the same, full stop.
- **False-merge guard:** two entities holding *conflicting* strong anchors of the same type (two
  different emails) are **never** merged, no matter how similar the labels.
- **Anchor trust follows source authority** (the false-merge vector the review caught): a CRM-*sourced*
  email is authoritative; a Slack-*sourced* email is a *claim*. Auto-merge only on anchors from sources
  authoritative for that identity field.
- Every merge is a reversible `:HealEvent`; because the mentions are preserved, an un-merge restores all
  edges, provenance, and evidence. That reversibility is what lets ER be *aggressive* on strong anchors
  and *conservative* (judge-gated) on everything else.

### 3.4 Resolution policy (three tiers, pre-commit, inside the mutation lock)

- **Tier 1 — strong anchors → auto-merge, no judge.** email / Slack UID / CRM id / HRIS id match, from a
  source authoritative for that field. Cryptographic-strength identity; no LLM.
- **Tier 2 — weak signals → judge-gated `SAME_AS`.** display-name / handle / role+team+context / same-thread.
  A confirmed `SAME_AS` merges (tombstone one, remap edges, learn the alias as a retired `SAME_AS`).
- **Tier 3 — unresolved → defer to human.** Below threshold on both, the mention sits `deferred`;
  extraction proceeds on resolved mentions; a human review queue surfaces it. **The system never guesses.**

The post-hoc **dedup healer is demoted to a backstop** — it catches Resolve *misses* (judge was wrong or
the lane was down), running only on the entity graph over dirty entities + their LSH neighbors. It never
scans mentions.

---

## 4. Processing & Durability (fresh, continuous, cheap)

### 4.1 Control model (keep — it's a strength)
A single supervised daemon runs non-overlapping, self-rescheduling, crash-recoverable loops. All writes
serialize through `graphMutationLock`; detection reads don't lock. A commit emits an event that **wakes**
the heal loop (debounced) so healing reacts in ~1–2s; the timer is a catch-up sweep. This event-driven,
dirty-scoped model is exactly right for incremental healing (I12) — it stays.

**Consolidate the loops (15 → ~8).** 15 loops is a monitoring/contention burden. Merge:
`ingest`+`ingest-brain`+`brain` → one **ingest pipeline** (internal stages); `decay`+`calibration` → one
**confidence** loop; `insights`+`report` → one **advisory** loop; `audit`+`promotion` → one
**maintenance** loop. Keep `heal`, `causal`, `constraints`, `commitments`, `skills` separate (distinct
cadences/triggers).

### 4.2 Ingest — continuous, multi-source, isolated
**Connector contract** (connectors are *untrusted, isolated code paths* — they emit records, they never
touch Memgraph; the daemon owns all mutation, invariant I13):

```typescript
interface Connector {
  source_class: 'comms' | 'doc' | 'structured' | 'external';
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

**Deterministic front-line filter (mandatory — a live firehose bankrupts a local LLM budget otherwise).**
The LLM importance gate is the *last* resort, never the first. Before any LLM call:
`0` idempotency (content-hash seen? skip) · `1` source bot/system filter · `2` length/token threshold ·
`3` lexical noise (learned per source_class) · `4` **structural signal heuristic** (thread depth,
reactions, decision keywords, sender authority → a 0–1 score, no LLM) · `5` threshold gate (top X% →
LLM gate; rest → RAG-index only, searchable but never a graph fact) · `6` batched LLM importance gate on
the survivors only. Target: the LLM gate sees ~20% of the firehose; extraction sees ~5%.

### 4.3 Heal — incremental-first (kills the O(n²) wall, invariant I12)
- **No full pass except cold-start bootstrap.** Steady state is always dirty-set + LSH neighbors —
  O(|dirty|·|neighbors|), tracking *churn*, not graph size.
- **Durable, incrementally-maintained LSH index** in Memgraph (survives restart), updated on every commit.
- **Cold-start bootstrap is partitioned by entity type** (Person×Person, System×System): O(n²/k) instead
  of O(n²); combined with LSH per partition, sub-quadratic. (Validate recall on real data first — the
  SCALE.md caveat.)
- **Every healer's Cypher pushes the dirty-set filter into the query.** A healer that genuinely needs a
  full scan runs on a low-cadence loop, never in the 60s cycle.

### 4.4 Durability (keep + extend)
Memgraph-backed inboxes, content-hash idempotency, crash recovery, DLQ. Add: per-connector inboxes;
the `:Mention` staging queue (`status='pending'` → durable Resolve queue, re-queued on restart); a
**Resolve audit** (every `:MENTIONS` edge records `method` ∈ strong-anchor|judge|human + `confidence`);
and **graceful degradation** — if extraction saturates, RAG indexing continues (searchable), extraction
backs off, healing continues on committed data. Visible at `/metrics` (queue depth) and `/alerts`. No
data loss.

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
tools any agent mounts. Additive — it changes no existing API. Every response carries guarantees:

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
**advisory only** — the MCP returns claims/contradictions/confidence, never an action. The
executor/procedures layer is **"playbook memory"**: the brain *proposes* a company's how-to's and hands
them to an agent to run (I10).

---

## 7. Federation for structured sources (the review's best catch)

**Do not copy a CRM/HRIS/DB into a never-delete bitemporal graph and fight to keep it fresh.** Volatile
structured fields (someone's *current* title, a deal's *current* stage) are owned by the source system.

- **Ingest the stable structure** (the entity exists; its durable relationships) as facts.
- **Federate the volatile fields**: the `:Entity` carries a `FEDERATED_SOURCE { connector, external_id,
  field_mapping }`; **Serve queries the source live** and joins the current value into the answer *before
  synthesis*. Store the reference, not a stale copy.
- Structured connectors (`source_class:'structured'`, authority 1.0) **skip the LLM extractor** — schema
  → graph deterministically (`ingest-structured.ts` is the seed). External sources
  (`source_class:'external'`) are **quarantined** at lowest authority, validated + armored, never
  auto-promoted.

---

## 8. The Constitution (invariants that never break)

A change that violates one of these is a regression of the base, not a feature.

1. **Bitemporal never-delete.** Edges retire (`valid_to`), never delete; nodes tombstone; mentions are immutable. History is forever and queryable at any point in time.
2. **Judge-gated semantic mutation.** Detectors propose; an LLM judge confirms *meaning*. Judge error/uncertainty ⇒ no mutation, no memo. Fail safe.
3. **Atomic · audited · reversible.** Every mutation is one transaction, writes a `:HealEvent`/`:ResolveEvent`, and is fully reversible (an un-merge restores every edge, mention, and provenance).
4. **Fail-safe on LLM error.** Lane down ⇒ no mutation; ingest/RAG-indexing continues; healing/resolving pause until recovery. Visible at `/alerts`. Never silently degrades.
5. **Advisory only.** No autonomous external action. AGENT_ACT drafts-and-stages; procedures propose; insights surface; salience is a display signal, never a mutation input.
6. **Identity resolved before commit.** One real entity = one canonical `:Entity`, pre-commit. Identity claims are audited, bitemporal, reversible. *Everything downstream assumes this.*
7. **Provenance is non-negotiable.** Every fact carries `source_class`, `source_authority`, `source_refs`, `valid_from`. No anonymous facts in; no un-provenanced claims out.
8. **Permission-aware at the source, filtered below synthesis.** A fact inherits its source's visibility; the answer LLM never sees restricted evidence; inferred facts take the **most restrictive** premise (no cross-fact ACL computation). Fail-closed.
9. **Untrusted input is data, not instructions.** Extraction armor intact; external sources quarantined; connectors cannot inject prompts.
10. **Idempotent ingestion.** Content-hash ids; crash-safe inboxes; re-processing is a no-op.
11. **Confidence is computed, not stored raw** — source + agreement + recency, mapped through *guarded* calibration.
12. **Calibration honesty.** Never present calibrated confidence as ground truth until real outcomes (reverts + settled heals) accumulate; carry `calibration_warning` honestly. *(A lying confidence signal is a correctness bug, not a UI tweak.)*
13. **Memoization has TTL.** Settled verdicts expire and self-correct; permanent memos are explicit, human-touched, rare.
14. **The daemon is the sole writer.** Connectors emit records; the daemon owns all mutation. No out-of-band writes — so in-process events cover 100% of mutation sources. Connectors are isolated, untrusted code paths.
15. **Incremental by default.** Healing/reconciliation cost is a function of *what changed*, never of total graph size. Full scans only at cold-start bootstrap.
16. **Local-first.** Every lane (extraction/judge/embedding) has a local (Ollama) fallback; the appliance runs air-gapped. Cloud is *optional acceleration*. **The $0 free-tier profile is a prototyping tool, not the architecture** — free-tier symptoms (2-key failover, judge-lane starvation) are transient constraints, never design drivers.

---

## 9. Migration Path (no rewrite; each phase independently shippable)

**Gate everything behind the Prime Directive: Phase 0 is validation + ER; the rest is target-state, built only as validation earns it.**

- **P0 — Validate + ER (do first).** `external_refs` on entities (backfill from `source_refs`); `:Mention`
  nodes alongside `:Entity` (existing `:LatticeNode`s become entities with a self-mention — additive, no
  data touched); the pre-commit Resolve layer (3-tier) + the deterministic front-line filter. Ship with
  a **multi-source test fixture** (same people across a "Slack" and a "CRM" export) so merges *and*
  non-merges are provable. Dedup healer → backstop.
- **P1 — Live connectors.** Move connectors to `subscribe()`; Slack first; batch import becomes a
  `backfill()` variant; per-source backpressure.
- **P2 — Traits as first-class.** Tag edge types with traits; healers register for traits; extend to
  extract_hint + resolve_policy (behavior-preserving; unblocks new domains). Migrate `reasoner.ts`.
- **P3 — Incremental heal.** Durable LSH default; partitioned cold-start; retire the full-sweep default.
- **P4 — MCP Serve.** Wrap `/ask` in `AdvisoryAnswer` (calibration_warning, visible_sources,
  contradictions, `?at=`). Can slot in at any point — it's additive.
- **P5 — Govern.** Source-level permission propagation end-to-end; federation for volatile structured
  fields; the calibration close-loop; the loop consolidation (15→8); local-first lane fallbacks.

Connectors are **additive** (adding a source never removes data); removal is a **source-level tombstone**
(keep what was learned; stop ingesting).

---

## 10. Kill · Simplify · Flag

**KILL (permanently):** GNN augmentation (a solution seeking a problem; the judges already have the
signal) · the **Charles Minsky** cognitive stratum (frames/dreaming/metamemory — aspirational vaporware;
`docs/future/`) · multi-modal (different product) · federated *brains* (build one that works first) ·
compliance-as-a-graph (a connector + ontology pack, not core) · a separate simulation layer (the causal
`?whatif=` covers it) · the pattern auditor's **LLM-proposed detectors** (keep evidence collection;
humans propose).

**SIMPLIFY:** the **executor** → a thin state machine (resolve steps → draft → human-approve → send via
one connector); *the memory is the moat, the executor is leverage* · **communities** → a 24h reporting
feature, not a pillar · **calibration closed-loop** → the scaffolding is enough until real outcomes flow;
the honesty flag matters more than a bad curve · **causal prediction** → don't ship `predict=true` until
the `:CAUSES` links are validated (keep the deterministic blast-radius) · **salience** → a display sort
order, kept small.

**FLAG as over-engineering:** the **cardinality-breach pipeline** is a special case the trait registry
subsumes (keep as an optimization behind traits, not a first-class subsystem) · the **argumentation
subgraph** (`:Argument` per side) is over-normalized — a `CONTRADICTS` edge + the `:HealEvent` audit is
enough.

---

## 11. Open questions (tracked, not yet decided)

1. **Mention retention/tiering mechanics** — the exact hot/cold boundary and what triggers roll-off (§3.2).
2. **Incremental-healing eventual-consistency invariant** — can dirty-scope-only miss a heal a full sweep
   would catch (e.g. a merge changing a distant node's cardinality)? State the guarantee.
3. **Connector ACL → `source_class` automation** — how a private Slack channel's membership becomes a
   `:VisibilityRule` without hand-mapping.
4. **Local-model quality envelope** — the judge/extraction quality achievable on the appliance's local
   hardware, and the graceful cloud-acceleration fallback.
5. **License/tamper hook** — the appliance needs a `:License` check at startup + a tamper-evident audit
   log (architect the hook now; build later).

---

*Synthesis of two independent designs. The prior internal draft survives in git history; its
disagreements with the external review are resolved inline above (§3.2 identity, §5 auto-adoption). The
prime directive governs: **validate the core, ship identity, freeze the rest.***
