# Project Lattice — Roadmap

The path from a self-healing GraphRAG prototype to a deployable **company brain**. This roadmap was
re-derived from a full architecture + product audit (Part 1: what pushes the *architecture* from
"smart self-healing graph" to a *reasoning system*; Part 2: the *product* features a company brain
actually requires to be bought and operated).

> **Status banner — verified against the code 2026-06-23.** The original self-improvement roadmap
> (learn-from-reverts, alias learning, self-growing keywords, pattern auditor, SQL hardening, agent
> memory, brain-efficiency, skills MVP) has **largely shipped** — it's collapsed into
> [§0 Foundation (shipped)](#0-foundation--what-already-shipped) so the record isn't lost. The body
> below is the **new** roadmap. Every heading is tagged ✅ shipped / 🟡 partial / ⬜ open, verified
> against the code, not against intent.
>
> The arc in one line: **we have a self-healing graph (≈8.5). The four Tier-1 items turn it into a
> reasoning system (≈9.0); the Tier-2 items make it adaptable and governable (≈9.5); the product
> tier makes it something a company can actually deploy.**
>
> **Update (Tier 1 shipped):** all four Tier-1 capabilities — **causal (§1.1), temporal (§1.2),
> uncertainty/calibration (§1.3), explainability (§1.4)** — are now implemented (new modules
> `temporal.ts`, `calibration.ts`, `impact.ts`, `healers/causal.ts`; new endpoints `/explain/:id`,
> `/timeline`, `/decay`, `/calibration`, `/impact`; `?at=` point-in-time on `/ask` `/query` `/graph`).
> This puts the architecture at ≈9.0.
>
> **Honesty caveat (read [TIER1_REASONING.md](../subsystems/TIER1_REASONING.md)):** "shipped" means *built, typechecked,
> unit-tested, and DB-test-written* — NOT yet validated on the live stack at volume. Explainability,
> point-in-time/narrative, and impact/blast-radius **work today**. Calibration, causal prediction, and
> decay-informed confidence are **correct scaffolding whose value is latent** until enough real outcomes
> accumulate. `INTERVENTION` extraction quality and **causal-judge precision are unproven** and must be
> validated on real data (the "go all-out" checklist) before trusting the causal layer. Tier 2 and the
> product tier remain.

## Guiding principle (non-negotiable, unchanged)
**The system PROPOSES, a human APPROVES** — for anything that changes behavior or mutates the graph
(new detector patterns, threshold changes, aliases, keywords, schema/ontology changes, derived
beliefs). A self-healing system *mutates the data*, so a bad auto-learned rule could quietly corrupt
the graph. Every new capability below flows through the same **atomic / audited / reversible**
discipline as the healers themselves: detectors produce *candidates*, a judge confirms semantics, and
on judge error we **fail safe** (no mutation, no memo).

---

## Quick wins — the easy parts (start here)

Low / low-med effort items collected from across this roadmap (and three things the live runs just
surfaced). High value-to-effort; good for knocking out before the big rocks. Each links to its full
entry below.

| Quick win | Effort | Why it's worth it | Where |
|---|---|---|---|
| **Sargable status filter** | trivial | `coalesce(n.status,'active')='active'` defeats the `:LatticeNode(status)` index on the hottest reads. Rewrite to `WHERE n.status='active'`. | `graph-view.ts`, `impact.ts` |
| **Embed-before-lock** *(live-run finding)* | low | The Mistral embed network call runs **inside `graphMutationLock`**, blocking all healers for its latency. Compute vectors before taking the lock. | `database.ts reconcileAndCommitGraph` (lock at `ingest.ts:314`, `brain-drain.ts:39`) |
| **Agent 2-key failover + retry** *(live-run finding)* | low | Agents use a single NVIDIA key with no retry → hard-fail on 429. Give the runtime the probe-and-route / 2-key awareness the extractor already has. (Worked as an external wrapper in the Skyhaul run.) | `agents/.../runtime/llm.ts` |
| **Loosen the SQL safety judge** *(live-run finding)* | low | The layer-3 judge false-rejected a plain `SELECT COUNT(*)` **twice** across runs. Sharpen the prompt or add a cheap static allowlist for COUNT/SUM-style read-only aggregates. | `agents/.../sql/sql-judge.ts` |
| ~~**Multi-hop round-trip collapse**~~ | low-med | ✅ shipped — ONE round trip via Memgraph `*BFS` expansion (shortest-hop semantics, closest-first cap, induced edges in the same statement). | `rag/retrieve.ts` |
| ~~**D5 — Contradiction awareness**~~ | low | ✅ shipped with §2.2 — `GET /contradictions`, link-and-flag healer, `:Argument` sides. | [§D5](#d5-contradiction-awareness-not-just-resolution--shipped-api-surface), §2.2 |
| ~~**D6 — Knowledge-gap reports**~~ | low | ✅ shipped — deterministic weekly digest (`:KnowledgeReport`, `GET /report/knowledge`). | [§D6](#d6-knowledge-gap-detection--shipped-weekly-digest) |
| ~~**D7 — Self-improvement visibility**~~ | low | ✅ shipped — `GET /learning` (aliases/keywords/patterns + revert-rate trend). | [§D7](#d7-self-improvement-visibility--shipped-api-surface) |
| **Per-lane telemetry** *(prereq for efficiency work)* | low | Add per-lane LLM counters (calls / latency / 429s / cost) to `/metrics`. You can't optimize the throttle/judge spend without it. Feeds [§T5](#t5-administration--operations-dashboard--partial-health--metrics--config-console-). | `api/.../server.ts`, `throttle.ts`, `llm.ts` |

> The genuinely *hard* but high-impact items remain separate: ~~per-lane throttle~~ (✅ shipped — the
> throughput ceiling is lifted), **permissions** (high, sales blocker), and **the executable-procedures
> executor** (high, the moat). Those last two are not quick wins — see the priority matrix.

---

## 0. Foundation — what already shipped

These were the prior roadmap's line items. They are **done and verified in code** — they are now the
substrate everything below builds on. Kept here as a one-line ledger, not as open work.

| Capability | Status | Where |
|---|---|---|
| Learn-from-reverts correction loop | ✅ | `:RevertLesson`, `heal-audit.ts`, judge prompts in `llm.ts` |
| Heal → extraction **alias learning** | ✅ | `alias.ts`, `healers/dedup.ts` |
| Self-growing **importance keywords** | ✅ | `rag/learned-keywords.ts`, `rag/importance.ts` |
| Daily **pattern auditor** (proposes new detectors) | ✅ | `healers/auditor.ts` |
| **Contradiction + reasoner** healers (beyond original plan) | ✅ | `healers/contradiction.ts`, `healers/reasoner.ts` |
| **Smart heal loop** — incremental dirty-set + adaptive budget/cadence + oscillation damper | ✅ | `healers/heal-scope.ts`, `heal-damper.ts`, `heal-stats.ts` |
| SQL agent hardening — read-only + regex guard + **pre-exec judge** | ✅ | `agents/.../sql/sql-guard.ts`, `sql-judge.ts` |
| **Agent memory** — episodic write + semantic recall + promotion pipeline | ✅ (steps 1–2) | `agent-memory-store.ts`, `agent-promotion.ts` |
| Brain-efficiency — batched UNWIND commit, status indexes, `/graph` TTL cache, near-dup normalizer, memo TTLs | ✅ (#2/#3/#4/#7/#8) | `database.ts`, `db.ts`, `graph-view.ts`, `healers/normalize.ts` |
| **Skills layer MVP** — `:Procedure` model, chat mining, how-to resolution | ✅ (MVP) | `skills/procedure.ts`, `mine.ts`, `howto.ts` |
| Per-fact **provenance + confidence** (source_class/authority/ref, best-source-wins, corroboration) | ✅ | `provenance.ts`, `confidence.ts` |
| **Slack** comms connector | ✅ | `api/.../connectors/slack`, `npm run connect:slack` |
| **Control console** — gateway BFF, sealed daemon, hot-reload config, bootstrap runner | ✅ | `packages/gateway`, `packages/console`, `bootstrap.ts` |

### Carry-over open items from the foundation (still worth doing)
- ✅ **Per-lane throttle** *(shipped — was the verified bottleneck that froze the live soak twice)*.
  `throttle.ts` now keeps **three independent promise chains**, one per lane (extraction / embedding /
  judge), each with its own spacing (`LATTICE_EXTRACTION_MIN_INTERVAL_MS` default 800ms ≈ 75 RPM —
  NVIDIA-safe; judge/embedding default to the global 350ms). A free judge or embedding call no longer
  queues behind the rate-limited extraction lane; extraction is bounded architecturally instead of by
  manual pacing. Per-lane spacing + measured latency/wait/429s surface at `GET /metrics` (`lanes`).
  Built on the per-lane telemetry below. *Effort: med · Impact: HIGH.*
- ✅ **429 backoff on failed brain batches** *(already done)* — `markBrainTaskFailureOrRetry`
  (`rag/brain-queue.ts`) sets `next_attempt_at = now + ingestBackoffBaseMs * 2^attempts` and the claim
  query filters `coalesce(t.next_attempt_at,0) <= $now`, so a failing task backs off exponentially.
- 🟡 **Scale proof — STARTED** *(the #1 unproven risk; see [../subsystems/SCALE.md](../subsystems/SCALE.md))*.
  A **free scale harness** (`npm run scale`) now measures the graph algorithms at volume with synthetic
  data + a fake-judge stub — **no LLM credits, no dataset, no rate limits** (the heal loop's LLM cost is
  budget-capped, so scale = graph-algorithm cost). First finding: dedup `buildCandidates` is **O(n²)**
  (~18h for a full pass @100k). **Hotspot #2 fixed (exact):** per-node forms are precomputed once instead
  of re-normalizing per pair → **~5–9× faster, identical candidates, all tests green** (~18h → ~2–4h
  @100k), guarded by `test/dedup-blocking.test.ts`. **Hotspot #1 (sub-quadratic blocking via ANN/LSH)** is
  the deliberate next step — it carries a recall tradeoff, so it's an explicit decision, not a silent perf
  change. Backlog: full-graph scans, the sargable filter (below), memory, sustained soak.
- ⬜ **Sargable rewrite** — a couple of `coalesce(n.status,'active')='active'` filters defeat the status
  index; rewrite to `WHERE n.status='active'`. *(Now tracked as a measured scale item in SCALE.md.)*
- ✅ **Multi-hop retrieval round-trips** *(shipped)* — `graphContextMultiHop` is now ONE Cypher round trip
  (Memgraph `*BFS` expansion + induced edges in the same statement; was ~4 sequential calls per `/ask`).
  Uncovered a Memgraph gotcha along the way (null-in-carried-map silently empties a downstream
  `OPTIONAL MATCH`) — recorded in CLAUDE.md.
- ⬜ **Agent-memory steps 3–4** — action-boundary fields (`safe_to_act_when`/`expires_at`/`avoid`) on
  promoted memories; commitments via the `Scheduler` for timed follow-ups.

---

# Part 1 — Architecture: 8.5 → 9.5

The current 8.5 rests on self-healing with judge gates, bitemporal edges, atomic/audited/reversible
mutations, confidence-aware execution, and self-improvement loops. The items below are what the next
tier requires. **All build *on top of* the existing architecture — none replace it.**

## Tier 1 — turns the graph into a reasoning system (target ≈9.0)

### 1.1 Causal reasoning — not just correlational inference  — ✅ SHIPPED
> **Shipped:** an `INTERVENTION` edge type (`extractor.ts`) captures deliberate changes (who/why/expected
> outcome in the description). A new judge-gated **causal healer** (`healers/causal.ts` + `judgeCausalLink`)
> derives a causal subgraph: it links an intervention/retirement on X to a later change in a downstream
> dependent Y (within `causalWindowDays`), confirmed by a judge, written as a lowest-authority
> `(:LatticeNode)-[:CAUSES]->(:LatticeNode)` edge — atomic, audited (`kind:'causal'`), reversible. The
> `:CAUSES` subgraph *is* the observed-outcome dataset. **Impact/blast-radius + prediction + read-only
> what-if** live in `impact.ts` (`/impact?entity=…[&predict=true][&whatif=remove]`). Causal links are
> surfaced in `/graph` (`causalEdges`). Runs on its own `causal` daemon loop.

**Was:** the reasoner did transitive/deductive inference ("A owns B, B depends on C → A indirectly
depends on C") — `healers/reasoner.ts`. The timeline healer recorded *what* changed
(`Priya → owns → Billing` retired for `Sam → owns → Billing`) but couldn't answer *why* it changed or
*what downstream effects* it has.

**Target:** answer "if we change X, what happens to Y?" and "why did Z change?" (Pearl's hierarchy:
observation → intervention → counterfactual; the system today lives entirely at observation).

**Implementation path:**
- Add an **`INTERVENTION` edge type** to `ALLOWED_EDGE_TYPES` (`extractor.ts`) that records *deliberate*
  changes (distinct from observed supersessions): who made the change, why (captured from source text),
  expected outcome.
- Build a **causal subgraph** layer: when an intervention node is created, trace downstream effects
  through the graph over time and record observed outcomes — turning the heal audit trail into a
  causal dataset.
- Use it for prediction: "the last time we changed system ownership, these 3 things broke; we're
  changing billing ownership now — here's what's at risk."

**Why it gates 9.0:** without it the brain is a very smart reference librarian; with it the brain
becomes an advisor that projects forward — the "executable skills file" intent. **Powers product
feature [D4 Impact analysis](#d4-impact-analysis--change-intelligence--open).**

### 1.2 Temporal reasoning beyond supersession  — ✅ SHIPPED
> **Shipped:** **point-in-time queries** — an `at=YYYY-MM-DD` param on `/ask`, `/query`, `/graph` filters
> edges to those valid at that instant (`valid_from ≤ t < valid_to`, string-compare; `retrieve.ts`,
> `graph-view.ts`, `answer.ts`). A **temporal narrative reconstructor** (`temporal.ts reconstructTimeline`,
> `/timeline?entity=…`) returns the chronological asserted→retired story (optionally LLM-narrated).
> **Knowledge-decay statistics** (`runDecayStats` → `:DecayStat`, `decay` daemon loop, `/decay`) measure
> median fact lifespan per (edge-type, source-class) and feed a **per-type recency half-life** into
> confidence (`confidence.ts` via `decayHalflifeFor`). Decay stats also power
> [D1 proactive staleness](#d1-proactive-knowledge-staleness-detection--open).

| Capability | Status |
|---|---|
| "What's currently true?" | ✅ `valid_to="Infinity"` |
| "What was true on March 15?" | ✅ `?at=` point-in-time |
| "How did ownership of billing change?" (narrative) | ✅ `/timeline?entity=` |
| "How long does this kind of knowledge last here?" | ✅ `:DecayStat` / `/decay` |
| "What will likely change next?" | 🟡 via the causal-prediction layer (§1.1 `/impact?predict=true`) |

### 1.3 Uncertainty quantification — calibrated, not ad-hoc  — ✅ SHIPPED
> **Shipped:** confidence is now **decomposed** (`computeConfidenceBreakdown` → `{source, agreement,
> recency, raw, calibrated}`, `confidence.ts`) and surfaced on graph/retrieval edges. A **closed-loop
> calibration curve** (`calibration.ts` → `:CalibrationBin`, `calibration` daemon loop) learns the
> observed correctness rate per confidence bucket from **ground-truth signals** (a reverted heal = wrong;
> a heal that survives `calibrationSettleDays` = right), and `calibratedConfidence(raw)` maps raw scores
> onto it — **guarded** (min samples per bin, bounded ±`calibrationMaxShift`, identity fallback) so it
> only touches *derived* confidence + the act-vs-defer gate, never graph mutations. A **conformal
> act-vs-defer gate** (`conformalThresholdFor`) makes the skills layer (`skills/howto.ts`) defer
> low-confidence procedures to a human instead of acting. Surfaced at `/calibration`.

### 1.4 Explainability traces — not just audit logs  — ✅ SHIPPED
> **Shipped:** every judge now returns a `JudgeVerdict {verdict, confidence, reasoning, alternatives}`
> (`llm.ts`, robust JSON parse with fail-safe fallback). `confirmedJudge` carries the trace through the
> majority vote; `recordHeal` persists it as `reasoning_json` on the `:HealEvent` (all five mutating
> healers pass it). `GET /explain/:healEventId` returns the full argument trace (verdict/confidence/
> reasoning/alternatives + before/after); `GET /ask?…&explain=true` returns a reasoning chain with each
> inferred/retired fact's heal reasoning (`answer.ts`, looked up via `getHealsForEdge`). The judge's
> self-reported confidence also feeds the calibration loop (§1.3).

## Tier 2 — adaptable, nuanced, governable (target ≈9.5)

### 2.1 Ontology learning / schema evolution  — ⬜ OPEN
**Current:** `ALLOWED_NODE_TYPES` (Policy/Condition/Action/Person/System/Process) and
`ALLOWED_EDGE_TYPES` (HAS_RULE/TRIGGERS/RESPONSIBLE_FOR/DEPENDS_ON/OVERRIDES/IS_SUBCOMPONENT_OF) are
**fixed enums** in `extractor.ts` (closed-world). New kinds of knowledge get forced into a wrong type
or dropped.

**Implementation path:**
- Let the **pattern auditor** (`healers/auditor.ts`, already built) also propose new node/edge types —
  not just new detector patterns.
- Add an **`:OntologyProposal` review queue** alongside the existing proposal queue.
- Keep a *core* ontology (fixed, high-confidence) plus a *periphery* ontology (proposed, provisional,
  flagged). Human-approved before promotion — same propose/approve discipline.

### 2.2 Argumentation frameworks for legitimate conflicts  — ✅ SHIPPED
> **Shipped:** a confirmed conflict is now **link-and-flag by default** (`contradictions.ts` +
> `healers/contradiction.ts`): when the two sides have similar authority (gap <
> `LATTICE_CONTRADICTION_RETIRE_GAP`, default 0.2), the healer keeps BOTH facts and writes an open
> **`:Contradiction`** record with one **`:Argument {position, reasoning, authority}`** per side plus a
> derived `CONTRADICTS` marker edge (visible on the canvas) — audited as a `contradiction_link`
> `:HealEvent`, reversible. A clear authority winner still retires the weaker side (best-source-wins,
> unchanged). `CONTRADICTS` is also an **extractor edge type** now, so explicitly-stated disagreements
> ("Eng wants REST, Platform insists on gRPC") are captured at ingest and materialized into records by a
> judge-free sweep. Resolution: `POST /contradictions/resolve` (`a`/`b` retires the loser — audited;
> `coexist` memoizes as `:CoexistEdgePair`), and records **auto-resolve as `superseded`** when a later
> change settles the conflict. Surfaced at `GET /contradictions` and as a `contradictions` count on
> `/graph` (D5).

**Was:** the contradiction healer (`healers/contradiction.ts`) **resolved** by retiring the
lower-authority/older fact. Many real "conflicts" are *legitimate disagreements* (Eng says REST,
Platform says gRPC) — retiring one loses information.

### 2.3 GNN augmentation — structural anomaly detection  — ⬜ OPEN
**Current:** healers use heuristic detectors + LLM judges. Embeddings are used only for the dedup
cosine pre-filter, never for structural inference. Neither heuristics nor text-only LLMs see *topology*.

**Implementation path:**
- Train a lightweight GNN on graph structure → per-node/edge **anomaly score** ("this edge looks
  structurally unusual vs. similar edges").
- Feed the score as an *additional signal* to detectors, never as a replacement for the judge.
- Use GNN link prediction to *suggest* candidate edges for the reasoner ("topology suggests X likely
  depends on Y, but no edge exists — worth checking?"). *Effort: high · Impact: medium.*

### 2.4 Event-driven architecture — replace polling  — ⬜ OPEN
**Current:** `Scheduler` (`scheduler.ts`) runs all loops on fixed cadences (60s heal, daily audit,
etc.) — the daemon starts ~8 non-overlapping polling loops (`daemon.ts`). The brain is always up to
60s stale.

**Implementation path:**
- Use Memgraph triggers/streams (or a sidecar) to emit events on graph mutation.
- Heal triggers fire on relevant mutations (new `owns` edge → immediately check timeline conflicts),
  not on a timer.
- Keep the timer as a **catch-up sweep** for anything the event path missed. Makes the brain feel
  instantaneous.

### 2.5 Formal integrity constraints (SHACL-like)  — ⬜ OPEN
**Current:** `healers/integrity.ts` checks three **hardcoded** repair kinds (dangling edges, self-loops,
bad validity windows) in baked-in Cypher.

**Implementation path:**
- A lightweight constraint language (SHACL-for-property-graphs): "every `owns` edge must have exactly
  one active edge per system," "every customer-facing `System` must have an owner and an on-call."
- Store constraints as **`:IntegrityConstraint {rule, severity, created_by}`** nodes; the integrity
  healer checks all active constraints, not just the hardcoded three. Companies define business rules.

## Architecture score trajectory

| Dimension | Current | After Tier 1 | After Tier 2 |
|---|---|---|---|
| Self-healing | 9 | 9 | 9 |
| Causal reasoning | 3 | 8 | 9 |
| Temporal reasoning | 5 | 8.5 | 9 |
| Uncertainty quantification | 5 | 8.5 | 9 |
| Explainability | 4 | 8 | 9 |
| Schema evolution | 3 | 3 | 8 |
| Conflict resolution | 5 | 5 | 8.5 |
| GNN augmentation | 2 | 2 | 7.5 |
| Event-driven | 4 | 4 | 8 |
| Formal constraints | 3 | 3 | 7.5 |
| **Weighted average** | **8.5** | **~9.0** | **~9.5** |

---

# Part 2 — Product: from prototype to deployable company brain

Three tiers: **table stakes** (no sale without them), **differentiators** (what makes this a *brain*,
not smart search), and **future-proofing** (12–24 months out). Many differentiators are internal
architecture we already have that simply needs to be **exposed as a product feature**.

## Table stakes — non-negotiable for any customer

### T1. Source connectors  — 🟡 PARTIAL (Slack ✅; file agents ✅; live SaaS connectors ⬜)
The #1 gap between "impressive prototype" and "deployable product." **Architectural principle is
already right: one graph, `source_class` as provenance, never partitions** — the cross-source links are
the value.

| Priority | Source | Status |
|---|---|---|
| P0 | **Slack** / Teams | Slack ✅ (`npm run connect:slack`); Teams ⬜ |
| P0 | **Confluence / Notion / SharePoint** (official knowledge) | ⬜ (bulk path exists, no connector) |
| P0 | **Gmail / Outlook** | ⬜ (an email *agent* parses files; no live mailbox connector) |
| P1 | **Jira / Linear / ServiceNow** | ⬜ |
| P1 | **GitHub / GitLab** (PRs, commits, reviews) | ⬜ |
| P2 | **Salesforce / HubSpot**, **Drive / OneDrive** | ⬜ (maps to the structured adapter) |
| P3 | **HRIS** (Workday), **Calendar**, **live DBs** | ⬜ (federation > copying) |

**Don't build all of these.** Build **3** (Slack + one wiki + one email) and make the **connector API
clean enough that adding a source is configuration, not an engineering project** (`api/.../connectors/types.ts`).

**The two genuinely new adapter *classes* (from the source-class model):**
- ⬜ **Structured (class 2)** must NOT go through the LLM extractor — map schema → graph
  deterministically; for volatile fields (deal stage, inventory) prefer **federation over copying**
  (query the source live). New `adapters/structured.ts`.
- ⬜ **External (class 4)** is the prompt-injection front door — lowest authority, **quarantine +
  validation**, never auto-promoted. New `adapters/external.ts`. (External *insights* already use the
  defensive low-trust framing in `insights/external.ts` — generalize it.)

### T2. Permissions & access control  — ⬜ OPEN  *(hard blocker for enterprise sales)*
No security team approves a system where any employee queries any fact from any source. Today
provenance tracks source authority for *conflict resolution only* — there is **no access control**.

Requirements: per-source visibility · **per-fact visibility inheritance** (a fact from #engineering
inherits that channel's visibility) · RBAC (admin/editor/viewer) · DLP (never surface PII/financial/HR
data to unauthorized users, even if the LLM generates it) · query audit log (who saw what, when) ·
SOC2 / HIPAA / GDPR / PCI-DSS.

**The hard architectural problem:** when the brain *derives* a fact from sources with different
visibility, what's the derived fact's visibility? This needs a formal information-flow policy that
interacts with the provenance model.

### T3. Natural language query interface  — 🟡 PARTIAL (API ✅; UI ⬜)
The graph canvas (`packages/frontend`) is a developer tool. `/ask` and `/query` exist
(`answer.ts`, `api/.../server.ts`) but there's **no employee-facing search/ask UI**.

Needs: a simple query box · multi-turn conversation · faceted results (source/date/team/confidence) ·
**clickable citations** back to the original Slack message / wiki page · confidence display · entity
disambiguation · "I don't know, but here's what's related." *(Glean's query UX is the bar to match.)*

### T4. Onboarding & time-to-value  — 🟡 PARTIAL (bootstrap runner ✅; guided wizard ⬜)
The console has a password-gated bootstrap job runner with live progress (`packages/console`,
`bootstrap.ts`). Still needed: a **guided setup wizard** (connect a source → wait 10 min → ask your
first question), incremental trust (one source first), pre-built quick-win queries, automatic source
discovery.

### T5. Administration & operations dashboard  — 🟡 PARTIAL (`/health` + `/metrics` + config console ✅)
Today: `/health` (heartbeat/staleness), `/metrics` (per-loop counters), and a config/bootstrap console.
Still needed: **source health** (is Slack still syncing? last pull?) · ingestion metrics
(processed/failure rate) · graph health (heal/revert rate, stale-fact count) · model performance (eval
accuracy, judge agreement, per-lane latency) · **cost tracking** (tokens, $/day) · user analytics ·
**alerting** ("extraction 429'd for 10 min", "revert rate spiked to 15%").

### T6. Security hardening  — 🟡 PARTIAL (defensive framing + sealed daemon ✅; comprehensive ⬜)
Have: external-data defensive prompt framing (`insights/external.ts`), sealed daemon behind the gateway
BFF. Need: **comprehensive prompt-injection defense** (generalize the quarantine pattern to every
external/user-submitted source) · data-exfiltration prevention · encryption at rest + in transit ·
on-prem / local-model network isolation · dependency + container scanning · **secrets management**
(Vault, not `.env`, in production).

## Differentiators — what makes this a *brain*, not smart search

### D1. Proactive knowledge staleness detection  — ✅ SHIPPED
> **Shipped:** a `stale_fact` insights detector (`insights/detectors.ts detectStaleFacts`) flags active
> facts that have outlived **staleFactor× the measured median lifespan** for their (edge-type,
> source-class) — powered by the §1.2 `:DecayStat` layer ("Sam has owned billing 87 days; the comms
> median is 42 — re-confirm?"). Purely statistical, proposes *re-confirmation* (never retirement);
> flows into `/insights` and the D6 digest. Knobs: `LATTICE_STALE_FACTOR` (2), `LATTICE_STALE_MAX_PER_SWEEP` (10).

Not "self-heal when a contradiction appears" but "flag knowledge that's *probably* stale before anyone
notices." **This is [§1.2 temporal reasoning + knowledge-decay](#12-temporal-reasoning-beyond-supersession--partial)
exposed as a feature.** Glean/Copilot don't do this.

### D2. Organizational intelligence — the "meta" layer  — 🟡 PARTIAL
The brain should know *about its own knowledge*. Today `insights/detectors.ts` has **SPOF**
(`risk_spof`), **unowned systems** (`risk_unowned`), **ownership conflict**, and **trend-watch**.
Still open: expertise finding ("who knows most about the billing migration?") · knowledge silos ("Eng
knows X, CS doesn't") · decision bottlenecks · change velocity ("payment flow changed 4× in 30 days") ·
information-flow lag between teams. **This is Blomfield's "living map of how a company works."**

### D3. Executable procedures with live resolution  — 🟢 EXECUTOR v1+v2 SHIPPED — *the moat*
The single most differentiated feature. `:Procedure` nodes with trigger/steps/escalation exist;
mining-from-chat + human confirmation + freshness (`last_confirmed`) work (`skills/procedure.ts`,
`mine.ts`, `howto.ts`). **The executor is now built (v1):** a procedure is *run* step-by-step with each
step resolved against the live graph at execution time.

> **Shipped (v1, the safe half — verified live, 16/16 acceptance checks):**
> - **Structured steps** — `:Step` nodes (`:HAS_STEP`) carry a mode + an optional gate condition + safe,
>   whitelisted **resolve specs** (`skills/steps.ts`). A spec is *never* raw Cypher: the edge type rides
>   as a bound param (`r.type=$edgeType`, validated against `ALLOWED_EDGE_TYPES`), labels/types are bound
>   too — no injection surface.
> - **The runner** (`skills/executor.ts`) — a state machine over four modes: **INFORM** (tell + auto-advance),
>   **HUMAN_ACT** (pause for a real-world action), **AGENT_ACT** (**draft-and-stage** for human approval —
>   v1 NEVER auto-sends anything irreversible), **VERIFY** (re-query the graph to confirm a human action).
>   Each step **re-resolves against the live graph** → the same untouched procedure resolves to the *current*
>   owner; retire the owner and re-run → it resolves to the new one (the moat, proven).
> - **Crash-safe state** — every transition persists to a durable `:ProcedureExecution` node (the
>   `:BrainTask` pattern); `recoverProcedureRuns()` resumes in-flight runs on restart. The finished node
>   *is* the audit record (frozen resolution snapshot + full step history).
> - **Fail-safe + confidence-gated** — a missing or ambiguous resolution **defers to a human** (never guesses);
>   a low-confidence procedure is deferred via the same conformal gate as `answerHowTo`.
> - **API** — `POST /procedures/run`, `/procedures/run/advance`, `/procedures/run/abort`, `GET /procedures/runs`,
>   `GET /procedures/run/:id`; run counts at `/metrics`.
>
> **Shipped (v2 — the real send behind approval, verified live 22/22):** an **outbound connector** layer
> (`skills/outbound.ts`) — the brain's *hands*, distinct from the inbound ingestion connectors. On approval
> of a staged AGENT_ACT, the executor actually **sends** via `dispatchAction` — **dry-run by default** (records
> a `:SentAction`, hits no network), **idempotent** (a stable `runId:step` id is never sent twice, even across
> a crash/retry), and **audited**. A real **Slack outbound connector** (`api/connectors/slack/outbound.ts`)
> registers itself only when `SLACK_BOT_TOKEN`/`SLACK_WEBHOOK_URL` is set, so testing never spams a workspace;
> a send failure pauses the run for a human (never silently proceeds).
>
> **Still open (v3):** the miner emitting structured `:Step` nodes (today authored); more outbound connectors
> (email/Jira); timed sleeps / webhooks for multi-day waits.

Target: "How do I process a $15k refund?" → an **interactive procedure** where each step resolves live
(*which* account system, the *current* threshold, *who* the account manager is *right now*), drafts the
approval via the agent layer, and sends it via the connector. **Because it resolves against the live
graph, it never goes stale even as underlying facts change.** Glean finds the SOP; Copilot summarizes
it; Lattice *executes* it. Productizing this is the highest-leverage single move.

### D4. Impact analysis / change intelligence  — ⬜ OPEN
"Sam just left — here are the 7 systems he owned, 3 procedures referencing him, 2 dependent teams." ·
"We're deprecating Legacy Auth — here are the 12 dependents and 4 procedures that reference it."
**This is [§1.1 causal](#11-causal-reasoning--not-just-correlational-inference--open) +
[§1.2 temporal](#12-temporal-reasoning-beyond-supersession--partial) applied to change management.**

### D5. Contradiction awareness (not just resolution)  — ✅ SHIPPED (API surface)
> **Shipped with §2.2:** `GET /contradictions[?status=open|resolved|all]` returns every disagreement
> with both sides' arguments (position/reasoning/authority/date per side) — "show me where the company
> disagrees with itself." `POST /contradictions/resolve {id, resolution:'a'|'b'|'coexist'}` settles one;
> `/graph` carries an open-`contradictions` count for the canvas. Remaining polish: a dedicated
> frontend panel (records render today via the CONTRADICTS edges + count).

Surfacing *unresolved* conflicts is as valuable as resolving them: "Eng says REST, Platform says gRPC —
here's each side." · "Wiki says refunds >$10k need VP approval; last week's Slack thread says the
threshold dropped to $5k — which is current?" **This is
[§2.2 argumentation](#22-argumentation-frameworks-for-legitimate-conflicts--shipped) productized.**

### D6. Knowledge gap detection  — ✅ SHIPPED (weekly digest)
> **Shipped:** a **deterministic weekly knowledge report** (`insights/report.ts`, `:KnowledgeReport`,
> `report` daemon loop — daily tick, generates when the newest is older than
> `LATTICE_REPORT_PERIOD_DAYS`=7). One markdown digest bundling: unowned systems (the gaps), SPOF +
> ownership-conflict risks, **open disagreements (D5)** with both sides + the resolve call, probably-stale
> facts (D1), and the learning-loop stats (D7). **No LLM — every line grounded in a detector or store
> count, so it can never hallucinate.** `GET /report/knowledge` (+ `/refresh`, `/history`). Remaining
> polish: delivery to team leads via the outbound layer (dry-run Slack send exists; not yet wired).

Not "what do we know?" but "what *should* we know that we don't?": "the new Payment Gateway has no
owner, no on-call, no runbook."

### D7. Self-improvement visibility  — ✅ SHIPPED (API surface)
> **Shipped:** `GET /learning` (`learning-stats.ts`) — one read-only snapshot of every learning loop:
> aliases learned (total + this week), keywords tracked/promoted, revert lessons, auditor patterns by
> review status, and the **heal revert rate with a week-over-week trend** ("8% → 3%, improving").
> Also folded into the D6 weekly digest ("what the brain learned"). Remaining polish: a console/frontend
> panel over the endpoint.

The learn-from-reverts / alias / keyword / auditor loops were internal-only. Now visible: "this week
the brain learned 12 aliases, promoted 3 keywords, revert rate dropped 8%→3%." Builds trust by showing
the system is improving and *how*.

## Future-proofing — 12–24 months

- ⬜ **F1. Multi-modal knowledge** — extract facts from architecture diagrams, screenshots, meeting
  audio/video, spreadsheets-with-formulas, not just text. *Very high effort.*
- ⬜ **F2. Federated brains** — query across subsidiary/partner graphs with access control (share
  *some* knowledge, not all). Depends on T2 permissions.
- ⬜ **F3. Compliance as a graph** — model SOC2/HIPAA/GDPR/PCI-DSS requirements as nodes linked to
  actual practices ("SOC2 needs quarterly access review; last was 6 months ago — gap"). Turns
  compliance from a spreadsheet into a live query. *High enterprise value.*
- ⬜ **F4. Simulation / "what-if"** — on the causal layer: "simulate replacing billing with Stripe —
  what's the blast radius?" The "digital twin for organizational knowledge."
- ⬜ **F5. Autonomous maintenance agents** — agents that message owners ("you own billing — still
  correct?"), watch chat for untracked systems, and re-extract updated wiki pages. (The auditor is a
  partial seed.)

---

## Priority matrix

| Feature | Tier | Effort | Impact | Status |
|---|---|---|---|---|
| Per-lane throttle (carry-over) | foundation | med | HIGH | ✅ |
| Slack/Teams connector | table stakes | med | critical | 🟡 (Slack ✅) |
| Wiki connector (Confluence/Notion) | table stakes | med | critical | ⬜ |
| Email connector (live mailbox) | table stakes | med | critical | ⬜ |
| Permissions / access control | table stakes | high | critical (sales blocker) | ⬜ |
| Natural-language query UI | table stakes | med | high | 🟡 (API only) |
| Admin dashboard | table stakes | med | high | 🟡 |
| Security hardening | table stakes | med | critical | 🟡 |
| Onboarding wizard | table stakes | low-med | high | 🟡 |
| **Executable procedures (executor)** | **differentiator** | high | **very high** | 🟢 **v1+v2 shipped (live resolution + send-behind-approval, dry-run default)** |
| Organizational intelligence | differentiator | med | very high | 🟡 |
| Proactive staleness detection | differentiator | med | high | ✅ |
| Impact analysis | differentiator | med | high | ⬜ |
| Contradiction awareness | differentiator | low | high | ✅ (API; frontend panel open) |
| Knowledge gap detection | differentiator | low | high | ✅ (weekly digest) |
| Self-improvement visibility | differentiator | low | med | ✅ (API) |
| Causal reasoning | architecture T1 | high | very high | ✅ |
| Temporal reasoning | architecture T1 | med | high | ✅ |
| Uncertainty quantification | architecture T1 | med | high | ✅ |
| Explainability traces | architecture T1 | low-med | high | ✅ |
| Ontology learning | architecture T2 | med | medium | ⬜ |
| Argumentation frameworks | architecture T2 | med | medium | ✅ |
| GNN augmentation | architecture T2 | high | medium | ⬜ |
| Event-driven architecture | architecture T2 | med | medium | ⬜ |
| Formal constraints | architecture T2 | med | medium | ⬜ |
| Multi-modal / federation / compliance / simulation / maintenance agents | future | high–very high | high | ⬜ |

---

## The bottom line

- **Architecture 9.0 — reached.** **Causal + temporal + uncertainty + explainability** (Tier 1) are
  shipped (§1.1–§1.4): the self-healing graph is now a *reasoning system* that projects forward (causal
  impact/what-if), reasons about time (point-in-time, narrative, decay), calibrates its confidence
  (closed-loop calibration + conformal gate), and explains itself (judge argument traces + `/explain`).
- **To reach 9.5:** add **ontology learning, argumentation, GNN, event-driven, formal constraints**
  (Tier 2) — force-multipliers that make the system adaptable, nuanced, structurally aware, responsive,
  and governable.
- **To make it a product:** **3 connectors (Slack + wiki + email), permissions, a query UI, an admin
  dashboard.** Unglamorous, but the line between "YC demo" and "a company uses this."
- **Highest-leverage single move — now largely done:** **D3 — executable procedures with live graph
  resolution.** The executor **v1 (the safe half) is shipped and verified live** (live step-by-step
  resolution, four execution modes, crash-safe durable runs, audit trail, fail-safe defer). What remains
  is the **v2 last mile** — a real connector *send* behind human approval (v1 drafts-and-stages), the
  miner emitting structured steps, and multi-day timed waits. The "executable skills file" — the moat
  nobody else has — is now real, not stubbed.
