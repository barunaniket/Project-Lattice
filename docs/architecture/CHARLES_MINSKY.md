# Charles Minsky Architecture

> **Status: Mostly proposed. One of six mechanisms — dynamic salience (§5) — has since SHIPPED**
> (in-memory attention signal, `GET /salience` + `/salience/spikes`, `salience.ts`); the implemented
> version is a subset (mention + query decay; no frame-activation input, since frames aren't built).
> The other five mechanisms (frames, competitive hypotheses, dreaming, metamemory, knowledge
> speciation) remain proposed and unbuilt.
> **Date:** 2026-06-25 (salience shipped 2026-07)
> **Supersedes:** Nothing — this extends the existing Lattice architecture.
> **Relationship to existing docs:** This document defines six new mechanisms that layer on top of the
> self-healing graph, the Tier-1 reasoning layer, and the skills executor described in
> [ARCHITECTURE.md](ARCHITECTURE.md). The existing architecture is the substrate; Charles Minsky is the
> next stratum.
>
> **Sequencing note (see [CORE_INFRASTRUCTURE_ASSESSMENT.md](CORE_INFRASTRUCTURE_ASSESSMENT.md) and
> [../roadmap/ROADMAP.md](../roadmap/ROADMAP.md)):** this is the **next-generation cognitive layer**, not
> the next sprint. Most of it is gated on prerequisites the current roadmap builds first — scale proof, a
> sustained soak, and live connectors feeding real multi-source data at volume. Of the six mechanisms,
> **dynamic salience has shipped** — it was the one cheap, scale-agnostic mechanism able to land early —
> and **metamemory** is best built *as* the roadmap's proactive-staleness (D1) + knowledge-gap (D6)
> features (partially realized there already). Frames, competitive hypotheses, knowledge speciation, and
> dreaming should wait until the foundation can carry them.

## 1. Thesis

The current Lattice architecture treats every incoming fact identically: extract, store, heal.
Intelligence emerges from post-hoc correction — the 60-second heal loop finds and fixes problems after
they're written. This works, but it has two structural blind spots:

- **No situational awareness.** The brain doesn't recognize what *kind* of situation it's observing. A
  system handoff, an incident, a reorg, and a casual chat all enter the same pipeline. The brain stores
  the facts but doesn't activate any model of what's happening.
- **Single-shot truth.** Every ambiguous decision (are these the same node? does this supersede that?) is
  resolved by one LLM judge call. If the judge is wrong, the system is wrong until a human reverts it.
  There is no mechanism for competing interpretations to accumulate evidence over time.

The Charles Minsky architecture addresses both by adding six mechanisms to the existing substrate:

| Mechanism | Origin | What it adds |
|---|---|---|
| **Frames** | Minsky's frames (1974) | Situational templates that activate on pattern match and set expectations |
| **Competitive hypotheses** | Darwinian variation + selection | Multiple interpretations compete; evidence over time selects the winner |
| **Dreaming** | Minsky's K-lines + sleep replay | System-initiated perturbation replay discovers hidden dependencies |
| **Dynamic salience** | Attentional mechanisms | Time-decaying attention signal that modulates all downstream processing |
| **Metamemory** | Metacognition | The brain's model of its own knowledge state, per domain |
| **Knowledge speciation** | Darwinian speciation | Persistent divergent knowledge recognized as legitimate contextual variants |

**What this is NOT:** This is not a rewrite of the graph model, the self-healing engine, or the skills
layer. All six mechanisms are **additive** — new node/edge types, new loops, new signals — that compose
with the existing architecture. The self-healing invariant (never mutate on a heuristic alone;
judge-gated; atomic/audited/reversible/fail-safe) is unchanged.

## 2. Mechanism 1: Frames

### 2.1 Concept

A **frame** is a pre-built template for a recognizable company situation. It defines *what to expect*, not
*what to do*. (Procedures define what to do — frames define what to expect. They are complementary, not
redundant.)

When incoming facts match a frame's trigger pattern, the frame **activates**. Activation does two things:

- **Expectation checking** — the frame lists *slots* (things that should exist) and the brain checks
  whether those slots are filled. Missing slots become `:FrameGap` findings.
- **Anomaly surfacing** — the frame lists common *failure modes*. If the active situation matches a
  failure-mode pattern, it's flagged immediately rather than discovered later by a healer.

### 2.2 Data model

```cypher
(:Frame {
  id: string,
  name: string,              // "system_handoff", "incident_response", "org_reorg"
  trigger_pattern: string,   // structured condition (see §2.4)
  created_by: string,        // "human" | "auditor" | "system"
  created_at: string,        // ISO timestamp
  status: string             // "active" | "retired"
})

(:FrameSlot {
  id: string,
  frame_id: string,
  slot_name: string,         // "old_owner", "new_owner", "access_transfer", "announcement"
  slot_type: string,         // "required" | "expected" | "optional"
  description: string,       // human-readable
  resolve_spec: object       // how to check if this slot is filled (whitelisted, like procedure steps)
})

(:FrameFailureMode {
  id: string,
  frame_id: string,
  name: string,              // "no_access_transfer", "no_announcement", "wrong_documentation"
  detect_pattern: string,    // structured condition
  severity: string           // "warning" | "critical"
})

(:FrameActivation {
  id: string,
  frame_id: string,
  activated_at: string,
  context_nodes: list<string>,  // the nodes that triggered activation
  status: string,               // "active" | "completed" | "expired"
  expires_at: string            // frames auto-expire (configurable, default 7d)
})

(:FrameGap {
  id: string,
  activation_id: string,
  slot_id: string,
  detected_at: string,
  status: string               // "open" | "filled" | "dismissed"
})
```

### 2.3 Frame activation loop

**Cadence:** 30 seconds (new loop: `frame-match`).
**Input:** Nodes marked `heal_dirty` since last cycle + any nodes with high salience (see §5).
**Process:**

1. For each active `:Frame`, evaluate its `trigger_pattern` against the input set.
2. If a pattern matches and no `:FrameActivation` for this frame+context exists (or the existing one
   expired), create a `:FrameActivation`.
3. For each `:FrameSlot` on the activated frame, evaluate its `resolve_spec` against the current graph.
4. Unfilled required/expected slots → create `:FrameGap`.
5. For each `:FrameFailureMode`, evaluate its `detect_pattern` → if matched, create a `:HealProposal`
   (reuses existing review queue) with `kind: 'frame_anomaly'`.

**Failure mode:** If pattern evaluation errors, skip that frame. No mutation on error.

### 2.4 Trigger and detect patterns

Patterns are **not raw Cypher**. They are a constrained DSL evaluated by a safe interpreter:

```text
TRIGGER system_handoff:
  EXISTS (n:LatticeNode)-[:CONNECTION {type: "RESPONSIBLE_FOR", valid_to: "Infinity"}]->(target:LatticeNode)
  AND EXISTS (n:LatticeNode)-[:CONNECTION {type: "RESPONSIBLE_FOR", valid_to: NEQ "Infinity"}]->(target:LatticeNode)
  // i.e.: target has both a current and a retired owner — a handoff happened
```

The DSL supports: `EXISTS`, `NOT_EXISTS`, `COUNT > n`, `HAS_LABEL`, edge-type matching, temporal filters
(`valid_to`, `document_date` ranges). No free-form Cypher. The interpreter validates against
`ALLOWED_NODE_TYPES` / `ALLOWED_EDGE_TYPES` before execution.

**Why not just use the pattern auditor?** The pattern auditor proposes new *detector* patterns for the
heal loop. Frames are different — they are situational templates with slots and failure modes, not heal
detectors. A frame activates once per situation; a detector runs every cycle.

### 2.5 Frame lifecycle

- **Creation:** Human-authored initially. The pattern auditor (existing) can propose new frames via
  `:OntologyProposal` (reuses roadmap §2.1). A frame is never auto-created.
- **Retirement:** Human action or auto-expire if a frame hasn't activated in `LATTICE_FRAME_RETIRE_DAYS`
  (default 90). Retired frames are soft-deleted, not hard-deleted.
- **Frame gap resolution:** When a `:FrameGap`'s slot becomes filled (new facts satisfy the
  `resolve_spec`), the gap auto-closes with `status: 'filled'`. Humans can also dismiss gaps.

### 2.6 Initial frame catalog

Shipped with the system, all `created_by: "system"`:

| Frame | Trigger | Required slots | Failure modes |
|---|---|---|---|
| `system_handoff` | Same target has retired + active RESPONSIBLE_FOR | old_owner, new_owner, access_transfer | no_access_transfer, no_documentation_update |
| `incident_declared` | Node with type containing "incident" created + salience spike | on_call, severity, affected_systems | no_rca_started (after 4h), no_comms_sent (after 1h) |
| `org_reorg` | >3 RESPONSIBLE_FOR retirements in 48h across related systems | reorg_scope, affected_teams, migration_plan | unowned_systems_after_reorg, stale_procedures |
| `new_system_introduced` | New System node with no incoming IS_SUBCOMPONENT_OF | owner, on_call, documentation, dependencies | no_owner, no_on_call, undocumented_dependencies |

## 3. Mechanism 2: Competitive Hypotheses

### 3.1 Concept

Replace single-shot judge calls for ambiguous situations with a **multi-hypothesis competition model**.
Instead of asking "are these the same?" and getting one answer, generate 2–3 plausible interpretations,
let each accumulate evidence over time, and let the evidence decide.

**Scope:** This does NOT replace all judge calls. It applies only to ambiguous structural decisions where:

- The signal is genuinely unclear (cosine similarity in the 0.6–0.85 band, or conflicting heuristics)
- There is no urgency (the facts aren't blocking an active procedure or query)
- Time will provide more evidence (new facts about the same entities will arrive)

The existing single-judge path remains the default for clear cases (cosine > 0.9, or deterministic
integrity violations).

### 3.2 Data model

```cypher
(:Hypothesis {
  id: string,
  dispute_id: string,          // groups competing hypotheses
  interpretation: string,      // human-readable: "same person, different spellings"
  structural_claim: object,    // machine-readable: what this hypothesis claims about the graph
  created_at: string,
  status: string               // "competing" | "winning" | "defeated" | "expired"
})

(:HypothesisEvidence {
  id: string,
  hypothesis_id: string,
  evidence_type: string,       // "supporting" | "weakening"
  source_ref: string,          // what fact provided this evidence
  description: string,
  weight: float,               // 0.0-1.0, set by the evidence-evaluation judge
  created_at: string
})

(:Dispute {
  id: string,
  dispute_type: string,        // "entity_identity" | "relationship_semantics" | "classification"
  subject_refs: list<string>,  // the nodes/edges in question
  created_at: string,
  status: string,              // "open" | "resolved" | "expired"
  resolution_hypothesis_id: string | null,
  resolved_at: string | null
})
```

### 3.3 Hypothesis lifecycle

**Creation (the `hypothesize` step):** When a healer's detector produces a candidate that falls in the
ambiguous band:

1. Call the judge once, but ask it to produce **multiple interpretations** instead of one verdict:
   ```text
   "You see nodes A and B with cosine 0.72.
    Give me 2-3 plausible interpretations of what's going on,
    each with your confidence in that interpretation."
   ```
2. Parse the response into `:Hypothesis` nodes grouped under one `:Dispute`.
3. Do NOT mutate the graph. The existing facts remain as-is.

**Evidence accumulation (the `evolve` step):** A new loop, `hypothesis-evolve`, cadence 5 minutes.

1. For each open `:Dispute`, check if any new facts (since last cycle) reference the `subject_refs`.
2. For each new fact, ask a lightweight judge: "Given this new evidence, which hypothesis does this
   support or weaken?"
3. Create `:HypothesisEvidence` nodes with the judge-assigned weight.
4. Recompute each hypothesis's aggregate score:
   `sum(evidence.weight WHERE type='supporting') - sum(evidence.weight WHERE type='weakening')`.

**Resolution (the `select` step):** Within the same loop, after accumulation:

- If a hypothesis's aggregate score exceeds `LATTICE_HYPOTHESIS_WIN_THRESHOLD` (default 1.5) AND its lead
  over the second-place hypothesis exceeds `LATTICE_HYPOTHESIS_LEAD_MARGIN` (default 0.8) → mark it
  `winning`.
- A winning hypothesis is **not auto-applied**. It becomes a `:HealProposal` (reuses existing review
  queue) with `kind: 'hypothesis_resolved'` and the structural claim as the proposed mutation.
- Human approves → the mutation runs through the normal heal path (atomic/audited/reversible).
- Human rejects → the dispute stays open, the evidence keeps accumulating.

**Expiration:** A dispute with no new evidence for `LATTICE_HYPOTHESIS_EXPIRE_DAYS` (default 14) → all
hypotheses marked `expired`, dispute marked `expired`. An expired dispute can be re-opened if new evidence
arrives.

### 3.4 Interaction with existing healers

The **dedup healer** is the primary consumer. Modified flow:

```text
dedup detector produces candidate pair
    │
    ├─ cosine > 0.9 OR deterministic match → existing single-judge path (fast, unchanged)
    │
    └─ cosine 0.6-0.85 OR conflicting heuristics → competitive hypothesis path
         │
         ├─ create Dispute + Hypotheses
         ├─ add initial judge assessment as first evidence
         └─ graph UNCHANGED until human approves resolution
```

The redundancy and contradiction healers can use the same pattern for ambiguous cases, but dedup is the
highest-value target because it's the most judgment-call-heavy.

### 3.5 Invariants

- **No auto-mutation from hypotheses.** A winning hypothesis is still a proposal. The existing
  propose/approve discipline is preserved.
- **Evidence is append-only.** `:HypothesisEvidence` nodes are never modified or deleted, only created.
- **Hypotheses don't block queries.** While a dispute is open, both interpretations coexist in the graph
  (the original nodes are unchanged). Queries see the pre-dispute state. This is acceptable because
  ambiguous cases are, by definition, unclear — there's no "right" answer to give yet.

## 4. Mechanism 3: Dreaming

### 4.1 Concept

A low-cadence, **system-initiated** loop that replays recent graph changes with perturbations to discover
hidden dependencies that no detector would catch. Distinct from user-initiated `/impact?whatif` in three
ways: it's system-initiated, it generates persistent new knowledge, and it operates on perturbations the
system chooses, not the user.

### 4.2 The dreaming loop

**Cadence:** `LATTICE_DREAM_INTERVAL_MS` (default 6 hours).
**Budget:** `LATTICE_DREAM_MAX_EXPERIMENTS_PER_CYCLE` (default 5).

**Step 1 — Select a seed.** Pick the highest-salience cluster (see §5) from the last
`LATTICE_DREAM_LOOKBACK_HOURS` (default 24) that hasn't been dreamed about yet. Track dreamed clusters in
`:DreamSession {seed_cluster_hash}` to avoid repeats.

**Step 2 — Generate a perturbation.** Given the seed cluster, ask an LLM:

```text
"Here's a set of recent changes to the company knowledge graph: [serialized cluster].
 Suggest 2-3 'what if this hadn't happened' perturbations that would be informative to test.
 For each, explain what dependency you expect to find."
```

Parse into `:DreamPerturbation { description, expected_finding }`.

**Step 3 — Execute in a scratch context.** This is the critical design choice: dreaming does **NOT** mutate
the real graph. It works on a **virtual graph snapshot**:

1. Snapshot the current graph state for the seed cluster's 2-hop neighborhood into an in-memory structure.
2. Apply the perturbation (remove an edge, change an owner, etc.).
3. Run the reasoner (transitive/ownership inference) on the perturbed snapshot.
4. Compare the perturbed snapshot's inferred edges against the real graph's actual state.

**Step 4 — Score the finding.** If the perturbed snapshot's inferences differ from reality in a meaningful
way (an edge exists in reality but not in the perturbation, or vice versa), that difference is a
discovered dependency. Ask a judge: "Is this discovered dependency real and useful, or is it noise?"

**Step 5 — Persist if judged useful.** If the judge confirms, create an inferred edge through the existing
reasoner path (`healers/reasoner.ts`) — lowest authority, `source_class: 'inferred'`, `source_refs`
including the dream session. It goes through the normal audit/revert path. It does NOT bypass the
self-healing discipline.

### 4.3 Data model

```cypher
(:DreamSession {
  id: string,
  seed_cluster_hash: string,
  seed_node_ids: list<string>,
  started_at: string,
  completed_at: string | null,
  status: string,               // "running" | "completed" | "failed"
  experiments_run: int,
  findings: int
})

(:DreamPerturbation {
  id: string,
  session_id: string,
  description: string,
  expected_finding: string,
  actual_finding: string | null,
  judge_verdict: string | null,  // "useful" | "noise" | "error"
  created_at: string
})
```

### 4.4 Failure modes

- LLM unavailability → skip this cycle. No partial dreams.
- Judge says "noise" → record the perturbation, don't persist. The dream session still counts as completed.
- Snapshot too large (seed cluster > `LATTICE_DREAM_MAX_CLUSTER_SIZE`, default 50 nodes) → skip this seed,
  pick the next one.
- Reasoner errors on snapshot → skip this experiment within the session, try the next perturbation.

### 4.5 Why this is safe

Dreaming writes to the real graph only through the existing reasoner path at lowest authority. Every
dreamed dependency is reversible (a normal inferred edge with a `:HealEvent`), judge-confirmed before
persistence, lowest authority (overridden by any direct evidence), and visible in `/explain/:id` like any
other inference. The virtual graph snapshot is in-memory only and never persisted. If the daemon crashes
during a dream, the session is marked `status: 'running'` and the recovery path (`recoverInFlight`
pattern) marks it `failed` on restart — no partial state leaks.

## 5. Mechanism 4: Dynamic Salience  — ✅ SHIPPED (subset)

> **Shipped** (`salience.ts`, `GET /salience` + `GET /salience/spikes`): an in-memory, time-decaying
> attention signal per entity. The implemented version is a **subset** of the design below — signals are
> **mention** (a commit touched the entity) and **query** (a retrieval hit it), each an exponentially-
> decayed counter (half-life `LATTICE_SALIENCE_HALFLIFE_HOURS`=6); the recency and frame-activation
> signals in §5.2 are not wired (frames don't exist yet), and there's no `GET /salience/:nodeId` route.
> Ephemeral, bounded, and — the invariant that held — **never an input to a mutation decision**.
> Consumers §5.3 are largely still design (query-ranking tie-break is the natural next hookup).

### 5.1 Concept

A time-decaying **attention signal** layered on top of the graph. Not stored on nodes/edges as a property
— it's a separate, continuously recomputed signal that modulates *how other mechanisms process the graph*.

### 5.2 Salience computation

| Signal | Weight | Source |
|---|---|---|
| Mention frequency | 0.3 | Count of `:IngestDoc` nodes referencing this entity in the last `LATTICE_SALIENCE_WINDOW_HOURS` (default 24) |
| Query frequency | 0.3 | Count of `/ask` `/query` hits on this entity in the window |
| Recency of change | 0.2 | Time since last `heal_dirty` on this node (exponential decay) |
| Frame activation | 0.2 | Binary boost if this node is part of an active `:FrameActivation` |

**Computation:** `salience(node) = normalize(w1*mentions + w2*queries + w3*recency + w4*frame_active)` —
normalized to 0.0–1.0 across all nodes with non-zero salience.

**Storage:** Computed values are cached in a process-memory `Map<string, float>` (not in Memgraph).
Recomputed every `LATTICE_SALIENCE_RECOMPUTE_MS` (default 60 seconds). No DB writes, no audit trail
(salience is ephemeral by design).

### 5.3 Consumers

| Consumer | How it uses salience |
|---|---|
| Frame matching (§2.3) | High-salience nodes are checked for frame triggers even if not `heal_dirty` — hot situations get framed immediately |
| Hypothesis evolution (§3.3) | Evidence related to high-salience disputes gets a weight multiplier (`LATTICE_SALIENCE_EVIDENCE_BOOST`, default 1.3) — urgent ambiguities resolve faster |
| Dreaming (§4.2) | Seed selection uses salience ranking — dream about what the company is focused on, not random old changes |
| Query ranking (`answer.ts`) | When multiple retrieval results have similar confidence, salience breaks the tie — currently-active topics surface higher |

### 5.4 API surface

```text
GET /salience                    → { node_id: float, ... } top-50 salient nodes
GET /salience/:nodeId            → { salience: float, breakdown: { mentions, queries, recency, frame } }
GET /salience/spikes             → nodes whose salience increased > LATTICE_SALIENCE_SPIKE_THRESHOLD (default 0.3) in the last hour
```

### 5.5 What salience is NOT

- **Not a replacement for `source_authority` or `confidence`.** Those are fact-level properties. Salience
  is a contextual attention signal.
- **Not persisted.** If the daemon restarts, salience recomputes from scratch within 60 seconds.
  Intentional — salience is about *now*, not history.
- **Not used in any mutation decision.** Salience boosts attention, not truth. A high-salience false fact
  doesn't get a confidence boost. It just gets looked at more carefully.

## 6. Mechanism 5: Metamemory

### 6.1 Concept

The brain's model of its own knowledge, per domain. Not "what do we know about billing?" but "*how well*
do we know billing?" This is a higher-order layer — knowledge about knowledge — computed as aggregation
over existing confidence/provenance data.

### 6.2 Data model

```cypher
(:MetamemoryDomain {
  id: string,
  domain_label: string,          // "billing", "payment_gateway", "hr_systems"
  domain_scope: list<string>,    // node IDs that belong to this domain
  computed_at: string,
  fact_count: int,
  active_fact_count: int,
  avg_confidence: float,
  confidence_distribution: object,  // { "high": n, "medium": n, "low": n }
  source_diversity: float,       // how many distinct sources contribute
  last_updated: string,          // most recent fact's document_date
  freshness_score: float,        // how recently this domain received new information
  coverage_score: float,         // 0-1: how "complete" is our knowledge (heuristic)
  overall_health: float          // composite: 0-1
})
```

### 6.3 Domain identification

Domains are not hardcoded. They are emergent clusters derived from the existing Louvain community
detection (`sensemaking.ts`):

1. Run Louvain on the active graph (already done every hour for sensemaking).
2. Each community with ≥ `LATTICE_METAMEMORY_MIN_DOMAIN_SIZE` (default 5 nodes) becomes a
   `:MetamemoryDomain`.
3. Small communities merge into a catch-all "miscellaneous" domain.
4. Domain membership is recomputed on each metamemory cycle. Node IDs in `domain_scope` can change as the
   graph evolves.

### 6.4 Metamemory computation loop

**Cadence:** `LATTICE_METAMEMORY_INTERVAL_MS` (default 1 hour, aligned after the communities loop).

| Metric | How computed |
|---|---|
| `fact_count` | Count of active edges within the domain's nodes |
| `active_fact_count` | Same, filtered to `valid_to = "Infinity"` |
| `avg_confidence` | Mean of `computeConfidenceBreakdown().calibrated` across domain edges |
| `confidence_distribution` | Bucket edges into high (>0.8), medium (0.5–0.8), low (<0.5) |
| `source_diversity` | `unique(source_refs) / fact_count`, normalized 0–1 |
| `last_updated` | Max `document_date` across domain edges |
| `freshness_score` | Exponential decay from `last_updated` to now, half-life `LATTICE_METAMEMORY_FRESHNESS_HALFLIFE_DAYS` (default 30) |
| `coverage_score` | Heuristic: `active_fact_count / (active_fact_count + open_frame_gaps + unowned_nodes_in_domain)`, clamped 0–1 |
| `overall_health` | `0.3*avg_confidence + 0.2*source_diversity + 0.2*freshness_score + 0.3*coverage_score` |

### 6.5 Consumers

| Consumer | How it uses metamemory |
|---|---|
| Query answers (`answer.ts`) | Append a disclaimer to low-health domains: "Low confidence in this area — few sources, not updated recently." |
| Ingestion priority | Facts in low-coverage domains get a salience boost (§5) — the brain pays more attention where it's weak |
| Dreaming seed selection (§4.2) | Prefer dreaming about low-health domains — explore what you don't know well |
| Proactive staleness (roadmap D1) | `freshness_score` directly powers the staleness detection that was planned as a feature |
| Knowledge gap reports (roadmap D6) | `coverage_score` and `open_frame_gaps` per domain are the data source for gap reports |

### 6.6 API surface

```text
GET /metamemory                              → all domains with scores
GET /metamemory/:domainId                    → full breakdown for one domain
GET /metamemory/weak                         → domains with overall_health < 0.4
GET /metamemory/stale                        → domains with freshness_score < 0.3
```

### 6.7 Invariants

- **Metamemory is read-only derived state.** It never causes graph mutations. It only affects attention
  (via salience) and presentation (via answer disclaimers).
- **Metamemory nodes are recreated each cycle** (delete-then-recreate, not update-in-place). This avoids
  stale metamemory — the computation is cheap enough to re-run from scratch.
- A domain with zero facts after a graph wipe simply doesn't appear. No empty metamemory nodes.

## 7. Mechanism 6: Knowledge Speciation

### 7.1 Concept

When the same domain develops persistently divergent facts across teams or sources, recognize this as a
**legitimate contextual variant** rather than a contradiction to resolve. Different teams evolve different
mental models of the same system — these are adaptations to different environments, not errors.

### 7.2 Data model

```cypher
(:KnowledgeSpecies {
  id: string,
  domain_label: string,          // what this is about: "api_design", "pricing_model"
  variant_label: string,         // whose version: "engineering", "platform", "sales"
  niche: object,                 // { source_classes: [...], team_tags: [...], context: string }
  node_ids: list<string>,        // the nodes that belong to this species
  divergence_point: string,      // what specifically differs: "protocol_choice", "threshold_value"
  created_at: string,
  status: string                 // "emerging" | "established" | "merged" | "extinct"
})

(:SpeciationEvent {
  id: string,
  species_id: string,
  event_type: string,            // "diverged" | "strengthened" | "weakened" | "merged" | "extinct"
  evidence_refs: list<string>,
  description: string,
  created_at: string
})
```

### 7.3 Speciation detection loop

**Cadence:** `LATTICE_SPECIATION_INTERVAL_MS` (default 24 hours). Intentionally slow — speciation is a
long-term pattern, not a rapid response.

1. For each domain (from metamemory, §6), group active edges by `source_class` and by the team/context
   tags in their `source_refs`.
2. Within each domain, look for structurally divergent facts about the same entity pair: same source and
   target nodes, same edge type, but different descriptions or different `valid_from` windows with no
   supersession.
3. If the same divergence pattern persists across ≥ `LATTICE_SPECIATION_MIN_PERSISTENCE_DAYS` (default 14)
   with no resolution, propose a `:KnowledgeSpecies` as `status: "emerging"`.

**Proposal, not auto-creation.** Emerging species go to the review queue (`:HealProposal`,
`kind: 'speciation_proposed'`). A human confirms: "Yes, engineering and platform genuinely use different
mental models of the API protocol — these are both valid."

### 7.4 How speciation changes query behavior

When a `:KnowledgeSpecies` is `established` and a query targets a node in that species' `node_ids`:

1. Check the query's context (who's asking — from the permissions layer when it exists, from a `?context=`
   param for now).
2. If the context matches a species' `niche`, boost that species' facts in retrieval and label the
   answer: "Answer reflects the engineering team's perspective."
3. If no context match, present all species side-by-side: "Engineering says REST. Platform says gRPC.
   These are established divergent perspectives, not a contradiction."

### 7.5 Species lifecycle

| Transition | Trigger |
|---|---|
| emerging → established | Human approval via review queue |
| established → merged | New evidence resolves the divergence (a decision was made, one perspective won). The contradiction healer handles the actual edge retirement; speciation just updates its status. |
| established → extinct | No evidence for this variant in `LATTICE_SPECIATION_EXTINCT_DAYS` (default 60) — the team stopped using this mental model |
| Any → merged | Human explicitly dismisses the speciation ("no, this IS a contradiction — resolve it") |

### 7.6 Interaction with the contradiction healer

The contradiction healer (existing) is modified:

```text
contradiction detector finds conflicting facts
    │
    ├─ an established :KnowledgeSpecies covers this domain + these source contexts
    │   └─ SKIP — this is a known legitimate variant, not a contradiction
    │
    ├─ an emerging :KnowledgeSpecies covers this domain + these source contexts
    │   └─ SKIP — this is under review, don't prematurely resolve
    │
    └─ no species covers this
        └─ existing contradiction path (judge → retire lower authority)
```

This is the key integration point: speciation acts as an **exclusion filter** on the contradiction healer.
It doesn't replace the healer — it prevents the healer from destroying legitimate divergence.

### 7.7 Invariants

- **Speciation never creates or modifies graph facts.** It only creates `:KnowledgeSpecies` metadata nodes
  and modifies the contradiction healer's filtering behavior.
- **A species without human approval is just a proposal.** The contradiction healer only skips for
  `established` or `emerging` (under review) species. Unrecognized divergence still goes through the
  normal contradiction path.
- **Merging a species doesn't delete the metadata.** It sets `status: 'merged'` and records a
  `:SpeciationEvent`. The history of "we once disagreed about this" is preserved.

## 8. Integration with existing architecture

### 8.1 New daemon loops

| Loop | Cadence | Mechanism | Mutates graph? |
|---|---|---|---|
| `frame-match` | 30s | Frames (§2) | No (creates `:FrameActivation`/`:FrameGap` metadata) |
| `hypothesis-evolve` | 5m | Competitive hypotheses (§3) | No (creates `:HypothesisEvidence`; resolution is a proposal) |
| `dream` | 6h | Dreaming (§4) | Only through existing reasoner path at lowest authority |
| `salience-recompute` | 60s | Dynamic salience (§5) | No (in-memory only) |
| `metamemory` | 1h | Metamemory (§6) | No (recreated from scratch each cycle) |
| `speciation` | 24h | Knowledge speciation (§7) | No (proposals only) |

None of these loops take `graphMutationLock`. They read the graph and write metadata. Only dreaming's
final step (if a finding is confirmed) goes through the existing reasoner path, which already uses the
lock.

### 8.2 Modified existing loops

| Loop | Change | Why |
|---|---|---|
| `heal → dedup` | Add ambiguous-band branch to competitive hypotheses (§3.4) | Replace fragile single-judge for unclear cases |
| `heal → contradiction` | Add speciation exclusion filter (§7.6) | Don't destroy legitimate divergence |
| `communities` | Output also feeds metamemory domain identification (§6.3) | Reuse existing clustering |
| `insights` | Consume metamemory weak/stale domains for gap reports (§6.5) | Better data source than ad-hoc detectors |

### 8.3 Data flow diagram

```text
                    ┌─────────────────────────────────┐
                    │         INCOMING FACTS          │
                    │   (daily path + bulk path)      │
                    └──────────────┬──────────────────┘
                                   │
                    ┌──────────────▼──────────────────┐
                    │     EXISTING INGEST + BRAIN     │
                    │  (extract → commit → heal_dirty) │
                    └──────────────┬──────────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              │                    │                     │
    ┌─────────▼──────────┐  ┌─────▼──────┐  ┌──────────▼──────────┐
    │  SALIENCE RECOMPUTE │  │  EXISTING  │  │   FRAME MATCH       │
    │  (60s, in-memory)   │  │  HEAL LOOP │  │   (30s, metadata)   │
    └─────────┬──────────┘  │  (60s)     │  └──────────┬──────────┘
              │             └─────┬──────┘             │
              │                   │                    │
              │          ┌───────▼────────┐           │
              │          │ DEDUP (modified)│           │
              │          │ ├─clear→judge   │           │
              │          │ └─fuzzy→hypothe│           │
              │          └───────┬────────┘           │
              │                  │                    │
    ┌─────────▼──────────────────▼────────────────────▼─────────┐
    │              METADATA LAYER (no graph mutations)           │
    │  :HypothesisEvidence · :FrameActivation · :FrameGap       │
    │  :DreamSession · :MetamemoryDomain · :KnowledgeSpecies    │
    └──────────────────────────┬────────────────────────────────┘
                               │
              ┌────────────────┼────────────────┐
              │                │                 │
    ┌─────────▼──────┐  ┌─────▼──────┐  ┌──────▼───────┐
    │ HYPOTHESIS      │  │ METAMEMORY │  │ SPECIATION   │
    │ EVOLVE (5m)     │  │ (1h)       │  │ (24h)        │
    │ → proposals     │  │ → scores   │  │ → proposals  │
    └────────┬────────┘  └─────┬──────┘  └──────┬───────┘
             │                 │                │
             │         ┌───────▼────────┐       │
             │         │   DREAMING     │       │
             │         │   (6h)         │       │
             │         │ → reasoner     │       │
             │         │   (lowest auth)│       │
             │         └───────┬────────┘       │
             │                 │                │
    ┌────────▼─────────────────▼────────────────▼────────┐
    │           EXISTING REVIEW QUEUE                     │
    │  :HealProposal { kind: 'hypothesis_resolved' |      │
    │    'frame_anomaly' | 'speciation_proposed' }        │
    │  → human approve → existing heal/reasoner path      │
    └─────────────────────────────────────────────────────┘
```

### 8.4 New env vars

| Variable | Default | What it does |
|---|---|---|
| `LATTICE_FRAME_MATCH_INTERVAL_MS` | 30000 | Frame matching cadence |
| `LATTICE_FRAME_RETIRE_DAYS` | 90 | Auto-retire unused frames |
| `LATTICE_HYPOTHESIS_EVOLVE_INTERVAL_MS` | 300000 | Evidence accumulation cadence |
| `LATTICE_HYPOTHESIS_WIN_THRESHOLD` | 1.5 | Aggregate evidence score to declare a winner |
| `LATTICE_HYPOTHESIS_LEAD_MARGIN` | 0.8 | Lead over second-place to declare a winner |
| `LATTICE_HYPOTHESIS_EXPIRE_DAYS` | 14 | Expire disputes with no new evidence |
| `LATTICE_DREAM_INTERVAL_MS` | 21600000 | Dreaming cadence (6h) |
| `LATTICE_DREAM_MAX_EXPERIMENTS_PER_CYCLE` | 5 | Experiments per dream session |
| `LATTICE_DREAM_LOOKBACK_HOURS` | 24 | How far back to look for seed clusters |
| `LATTICE_DREAM_MAX_CLUSTER_SIZE` | 50 | Skip clusters larger than this |
| `LATTICE_SALIENCE_RECOMPUTE_MS` | 60000 | Salience recomputation cadence |
| `LATTICE_SALIENCE_WINDOW_HOURS` | 24 | Lookback for mention/query frequency |
| `LATTICE_SALIENCE_EVIDENCE_BOOST` | 1.3 | Weight multiplier for evidence in high-salience disputes |
| `LATTICE_SALIENCE_SPIKE_THRESHOLD` | 0.3 | Delta to qualify as a "spike" |
| `LATTICE_METAMEMORY_INTERVAL_MS` | 3600000 | Metamemory computation cadence (1h) |
| `LATTICE_METAMEMORY_MIN_DOMAIN_SIZE` | 5 | Min nodes to form a domain |
| `LATTICE_METAMEMORY_FRESHNESS_HALFLIFE_DAYS` | 30 | Decay half-life for freshness score |
| `LATTICE_SPECIATION_INTERVAL_MS` | 86400000 | Speciation detection cadence (24h) |
| `LATTICE_SPECIATION_MIN_PERSISTENCE_DAYS` | 14 | How long divergence must persist before proposing |
| `LATTICE_SPECIATION_EXTINCT_DAYS` | 60 | No evidence for this long → mark extinct |

## 9. What this does NOT change

- **The graph model.** `:LatticeNode` and `:CONNECTION` are unchanged. Bitemporal edges, soft-delete,
  provenance, confidence — all unchanged.
- **The self-healing engine.** The heal loop's ordering, incremental scoping, adaptive budget, oscillation
  damper, memoization — all unchanged. Two healers get modified (dedup gets a branch, contradiction gets a
  filter), but the core mechanism is the same.
- **The skills layer.** Frames complement procedures but don't replace them. A frame says "expect X"; a
  procedure says "do X".
- **The Tier-1 reasoning layer.** Causal, temporal, uncertainty, explainability — all unchanged. Charles
  Minsky *feeds* them (salience boosts causal attention, metamemory improves uncertainty presentation) but
  doesn't replace them.
- **The invariant.** Every mutation still goes through `graphMutationLock`, is atomic, audited, reversible,
  and judge-gated. Charles Minsky adds zero new mutation paths that bypass this discipline.

## 10. Implementation priority

| Order | Mechanism | Effort | Dependency | Why this order |
|---|---|---|---|---|
| ✅ 1 | Dynamic salience (§5) | Low | None | **SHIPPED (subset).** In-memory cache, no new node types. `GET /salience` + `/salience/spikes`. |
| 2 | Metamemory (§6) | Low | Communities loop (exists) | Aggregation queries over existing data. Immediate value: honest "I don't know" + gap reports. |
| 3 | Frames (§2) | Medium | Salience (for boosted matching) | New node types + new loop + pattern DSL. Highest user-visible impact: "the brain recognizes situations." |
| 4 | Competitive hypotheses (§3) | Medium | None (benefits from salience) | Modifies dedup healer + new loop. Highest robustness impact: replaces fragile single-judge. |
| 5 | Knowledge speciation (§7) | Medium | Metamemory (domain identification) | New node types + contradiction healer modification. |
| 6 | Dreaming (§4) | High | Salience (seed), metamemory (weak domains) | Virtual graph snapshot is the hardest new engineering. Highest risk, highest novelty. |

## 11. Honest risks

| Risk | Severity | Mitigation |
|---|---|---|
| Frame trigger patterns become a maintenance burden | Medium | Start with 4 system frames (§2.6). Let the pattern auditor propose new ones. Don't hand-author more than ~10. |
| Competitive hypotheses slow down dedup | Medium | Only applies to the ambiguous band (cosine 0.6–0.85). Clear cases (>0.9) bypass entirely. The ambiguous band is a small fraction of candidates. |
| Dreaming generates noise | High | Judge-gated before persistence. Lowest authority. The existing revert loop catches bad inferences. Start with `LATTICE_DREAM_MAX_EXPERIMENTS_PER_CYCLE=2` and monitor revert rate. |
| Salience creates attention loops (salient → more queries → more salient) | Low | The query-frequency signal is capped per-node per hour. Exponential decay prevents permanent salience. |
| Speciation lets contradictions live forever | Medium | Species have an extinct path (60 days no evidence). Humans can explicitly dismiss. The contradiction healer still handles anything not covered by a species. |
| Six new loops add complexity to the daemon | Medium | Five of six are metadata-only (no lock, no mutations). Only dreaming touches the graph, through the existing reasoner. The scheduler already handles 12 loops; 18 is manageable but monitoring becomes more important. |

> **A note on that last risk (from the architecture review):** "the scheduler already handles 12 loops; 18
> is manageable" conflates loop *count* with loop *cost*. Several of these loops do full-graph or
> whole-community passes; layered on top of the existing O(n²) candidate-gen and full-scan healers, they
> **compound the unproven-scale risk**. This is the central reason the sequencing note at the top defers
> most of Charles Minsky until scale is proven. See
> [CORE_INFRASTRUCTURE_ASSESSMENT.md](CORE_INFRASTRUCTURE_ASSESSMENT.md).

## 12. What this still needs to refine (open items)

This document defines the *shape* of the cognitive layer; several things must be worked out before any of
it ships. Tracked here, not yet resolved:

- **Speed / scale.** The biggest one: Charles Minsky must make the *whole* process faster-or-equal at
  volume, not slower. Every mechanism needs to be incrementally scoped (process only what *changed* or
  what's *hot via salience*), sub-quadratic (no all-pairs — see the ~18h@100k dedup finding in
  [../subsystems/SCALE.md](../subsystems/SCALE.md)), and measured on the scale harness before it's on by
  default. A cognitive layer that drags the brain back under the scale wall is a regression, however clever.
- **Empirical calibration of every threshold.** The defaults (hypothesis win/lead margins, salience
  weights, speciation persistence windows, frame failure-mode timers) are guesses — they need tuning on
  real data, not hardcoding.
- **Validation needs real multi-source data.** Metamemory, speciation, and competitive hypotheses can't
  be meaningfully evaluated until live connectors feed real, divergent, multi-team data at volume.
- **Frame catalog growth without sprawl.** How many frames, who authors/approves them, and how the pattern
  auditor proposes them without turning into a maintenance burden.
- **Salience feedback loops.** Confirm the per-node-per-hour cap + decay actually prevent runaway
  attention (hot → more queries → hotter) under real traffic.
