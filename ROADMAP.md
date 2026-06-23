# Project Lattice — Self-Improvement Roadmap

Work planned for the next few days. The theme: **the system already emits signals about its own
performance (heal audits, reverts, judge verdicts, borderline gate calls) — self-improvement means
closing those loops instead of throwing the signal away.**

> **Status banner — verified against the code 2026-06-23.** Much of this roadmap has shipped. Each
> section heading below is tagged ✅ shipped / 🟡 partial / ⬜ open. Quick map:
>
> **✅ shipped (verified in code):** #1 learn-from-reverts (`:RevertLesson`, `heal-audit.ts`) · #2
> alias→extraction (`alias.ts`) · #4 self-growing keywords (`rag/learned-keywords.ts`) · #5 daily
> pattern auditor (`healers/auditor.ts`) · SQL pre-execution verification, "layer 3" (`sql/sql-judge.ts`) ·
> skills-layer **MVP** (`skills/procedure|mine|howto`) · agent-memory **step 1** episodic write+recall
> **and step 2** promotion pipeline (`agent-promotion.ts`) · brain-efficiency **#2** batched UNWIND
> commit (`database.ts`), **#3** status indexes (`db.ts`), **#4** `/graph` TTL cache (`graph-view.ts`),
> **#7** dedup near-dup/normalizer (`healers/normalize.ts`, generalized), **#8** CoexistPair/DistinctPair/
> NonRedundant memo TTL. Also shipped beyond the original plan: **contradiction + reasoner healers**
> (`healers/contradiction.ts`, `reasoner.ts`) and a **Slack comms connector** (`npm run connect:slack`).
>
> **🟡 partial:** authority-weighted conflict resolution — the supersession judge now weighs
> `olderAuthority`/`newerAuthority` on a tie (`llm.ts`), but not yet across every healer · #3's
> *sargable* rewrite — indexes exist, but a couple `coalesce(n.status,'active')` filters still defeat
> them.
>
> **⬜ open:** source connector adapters — **structured (class 2)** and **external (class 4)** (no
> `adapters/` yet) · agent-memory **steps 3–4** (action-boundary fields, scheduler commitments) ·
> brain-efficiency **#1 per-lane throttle** (still a single global `throttleChain` — this is the exact
> bottleneck the live soak hit), **#5** multi-hop round-trip collapse, **#6** backoff on failed brain
> batches (no `next_attempt_at` on `:BrainTask`).
>
> Treat the per-item text below as *design rationale*; the heading tags are the source of truth.

## Guiding principle (non-negotiable)
**The system PROPOSES, a human APPROVES** — for anything that changes behavior (new detector
patterns, threshold changes, new aliases, new keywords). A self-healing system *mutates the data*, so
a bad auto-learned rule could quietly corrupt the graph. Every improvement flows through the same
**atomic / audited / reversible** discipline as the healers themselves.

---

## 1. Learn from reverts — the correction loop  *(highest leverage)*  — ✅ SHIPPED
**Signal:** every heal is audited (`:HealEvent`) and reversible (`revertHeal`). A human **revert** is
the system admitting "I got this one wrong."

**Feed it back:**
- Permanently memo the reverted pair as "do not touch" (so the mistake never repeats), **and**
- Collect reverted cases as **few-shot "past mistakes to avoid"** injected into the judge prompts
  (`judgeDuplicate` / `judgeSupersession` / `judgeRedundantRelation`).

**Improves:** the judge stops repeating its own errors.
**Touches:** `heal-audit.ts` (capture revert reason), `llm.ts` (judge prompts), a small revert-feedback
store (`:RevertLesson` nodes).

---

## 2. Heal → extraction feedback — alias learning  *(makes less mess at the source)*  — ✅ SHIPPED
**Signal:** every confirmed **dedup merge** teaches a canonical alias (e.g. `IDP → identity_platform`,
`Auth Gw → auth_gateway`).

**Feed it back:** maintain a learned **alias table** and inject it into the **extraction** prompt, so
future extractions reuse the canonical ID from the start.

**Improves:** fewer duplicates *created* → less healing needed → the graph gets cleaner at the source,
not just patched after.
**Touches:** `healers/dedup.ts` (record alias on merge), `extractor.ts` (inject aliases into the entity
reference list), an alias store (`:EntityAlias` nodes).

---

## 4. Self-growing importance keywords — cheaper gate over time  — ✅ SHIPPED
**Signal:** the hybrid importance gate escalates "borderline, no-keyword" messages to the LLM. When the
LLM returns *important*, the message contained a durable-fact signal our keyword list missed.

**Feed it back:** mine the new signal word(s) from those messages and add them to the keyword list
(after a frequency threshold + review).

**Improves:** the cheap heuristic gets smarter; the expensive LLM gate is called **less** over time.
**Touches:** `rag/importance.ts` (mine + persist learned keywords), a learned-keyword store.

---

## 5. Daily pattern auditor — the checklist grows itself  *(detector coverage expands over time)*  — ✅ SHIPPED
**Problem it solves:** the healer's ceiling is its **fixed detector set** (timeline / dedup / redundancy
/ integrity). A genuinely *new kind* of inconsistency is invisible because no detector flags it as a
candidate — exactly like ownership-transfer was, until we added that shape by hand.

**Mechanism:** once per day, an LLM **samples the graph** looking for *uncategorized* weirdness —
contradictions, impossible relationships, structural anomalies that match none of the existing
detectors — and **proposes new detector patterns** (described as Cypher shape + rationale) into a
review queue.

**Improves:** the "checklist" of mess-types the healer can catch **grows itself** instead of waiting for
us to discover gaps manually.
**Human-in-the-loop:** proposals are reviewed and, if good, codified into a real detector in
`healers/`. Never auto-added (a bad auto-detector could mass-mutate the graph).
**Touches:** new `healers/auditor.ts`, a daily-cadence daemon loop (`LATTICE_AUDIT_INTERVAL_MS` ~24h),
a `:ProposedPattern` review queue surfaced in `/metrics` or the frontend.

---

## Suggested build order  — ✅ ALL FOUR SHIPPED
1. **#1 (learn from reverts)** + **#2 (alias → extraction)** — together they form a true closed loop:
   the healer fixes messes *and* teaches the extractor to stop making them. Highest impact, mostly
   reuses existing infra.
2. **#4 (self-growing keywords)** — small, self-contained efficiency win.
3. **#5 (daily pattern auditor)** — the biggest new capability; grows the detector checklist over time.

---

## Knowledge Sources & Ingestion Adapters  — 🟡 PARTIAL (docs+comms paths + Slack connector shipped; structured & external adapters open)

**Principle: separate the *ingestion*, not the *storage*.** Four source classes each need different
processing — but they feed **ONE unified graph + RAG store**, never four silos. The whole value of a
brain is the **cross-source links** (a Slack decision → the SOP it outdates → the CRM account it
affects). Siloing the classes destroys exactly those links. So: **one graph; `source_class` is
provenance metadata on every node/edge/chunk, not a partition.**

### The four adapters
| Class | Extraction method | Velocity | Authority | Lifecycle | Maps to today |
|---|---|---|---|---|---|
| **1. Docs/wikis** (SOPs, handbooks) | LLM extract + chunk | low / high-signal | **high** (official) | versioned (v2 supersedes v1) | **bulk path** ✅ |
| **2. Structured** (DB, sheets, CRM) | **schema-map, NOT LLM** | sync/poll | **highest** (system of record) | live/current | **new** |
| **3. Comms** (Slack/Teams/Gmail/tickets) | LLM extract, batched | high / noisy | **low** (informal) | immutable events | **daily path** ✅ |
| **4. External** (news, APIs, web) | fetch → filter → extract | streaming | **lowest** (unverified) | ephemeral | **new** |

Classes **1 and 3 already exist** (bulk backfill = docs, daily stream = comms). The two genuinely new
adapters are **2 (structured)** and **4 (external)**.

> ✅ **Shipped:** per-fact provenance (`source_class` / `source_authority` / `source_ref`) on every
> node/edge/chunk, with **best-source-wins** on conflict, plus **corroboration + confidence scoring**.
> Both existing paths are tagged (docs=bulk, comms=daily). Since then a **Slack comms connector** also
> shipped (`npm run connect:slack`), and the supersession judge now **weighs source authority on a tie**
> (🟡 partial — see build order #1). Remaining below: the two new adapters (structured / external) and
> extending authority-weighting across all healers.

### Two non-obvious design calls
- **Structured (2) must NOT go through the LLM extractor.** It is already structured — map schema →
  graph deterministically (field → edge type); running it through an LLM only adds hallucination risk
  to clean data. For *volatile* fields (deal stage, inventory), prefer **federation over copying**:
  the brain holds stable relationships, and queries the source **live** for changing values to avoid
  sync/staleness. **New:** `adapters/structured.ts` (schema-map) + optional live-federation resolver.
- **External (4) is the prompt-injection front door.** Untrusted web/news text flowing into the LLM
  extractor can carry "ignore previous instructions" attacks. Needs **trust quarantine** — lowest
  authority, extra validation, never auto-promoted to a confident fact. **New:** `adapters/external.ts`
  with a quarantine/validation stage. (Ties to the security item in the production-hardening list.)

### Build order (remaining)
1. 🟡 **PARTIAL — Authority-weighted conflict resolution.** The supersession judge now weighs
   `olderAuthority`/`newerAuthority` to favor the higher-trust source on a tie (`llm.ts`). Remaining:
   extend authority-weighting consistently across the other healers (dedup/redundancy/contradiction).
2. ⬜ **OPEN — Structured adapter** (schema-map; federation for volatile fields) — no `adapters/` yet.
3. ⬜ **OPEN — External adapter** (fetch + quarantine + prompt-injection defense) — no `adapters/` yet.

---

## SQL agent — query-safety hardening (defense in depth)  — ✅ SHIPPED (layer 3: static + judge, `sql/sql-judge.ts`)

The SQL agent queries **real business databases**, so a generated query is the riskiest moment. We
already have two layers; add a third **verification pass on the SQL *before* it runs**.

**Layers (existing → planned):**
1. ✅ **Read-only connection** — the engine itself rejects writes (SQLite `readonly`; Postgres
   `BEGIN TRANSACTION READ ONLY`). The hard backstop.
2. ✅ **Regex guard** (`sql-guard.ts`) — single statement only, SELECT/CTE only, no write/DDL
   keywords, enforced row LIMIT.
3. ✅ **Pre-execution verification** *(shipped — `sql/sql-judge.ts`)* — after the LLM writes the query, check it before running:
   - **Static first (cheap):** prefer a real **SQL parser/AST** over regex (regex misses comment
     tricks, stacked statements, quoted keywords). Allowlist statement type; block `;`/comments/
     multiple statements; optionally an allowlist of tables/columns the agent may touch.
   - **Judge if needed (semantic):** for anything the static check can't settle, an LLM **judge**
     inspects the query for *dangerous-but-read-only* intent the regex can't see — e.g. scraping a
     PII/`salaries` table, resource-exhausting cross joins, or attempts to circumvent scope. Verdict
     SAFE/UNSAFE; **fail safe** (reject → don't run → ask to rephrase), and on judge error → reject.
   - Run the judge on its **own lane** (like the healer judge), not the extraction lane, so it never
     competes for the 40 RPM.

**Why both:** static parsing is cheap and catches *syntactic* bypass; the judge catches *semantic*
risk (a perfectly valid SELECT that exfiltrates sensitive data). The read-only connection still
backstops everything. **Touches:** new `sql/sql-judge.ts` (+ a SQL parser dep), wired into
`sql-agent.ts` between generation and `runReadOnly`.

---

## Agent memory — the missing tier (episodic + procedural)  — 🟡 PARTIAL (steps 1–2 shipped: episodic write+recall + promotion pipeline; steps 3–4 open)

**The gap in one line:** the brain has excellent memory *about the world* (the self-healing graph), but
**zero memory about itself**. The agents (PDF/DOCX/XLSX/PPTX/email/SQL) are stateless one-shots — they
forget everything the moment they finish, so they're "first-day-forever" and never get better at their
own work. This is the half of memory an *intelligence layer* (automation, multi-step flows) actually
depends on.

### The decision: build it NATIVE on the graph, do NOT bolt on a file-based memory
We evaluated the OpenClaw memory model (Markdown `MEMORY.md` + daily notes + a "dreaming" consolidation
pass). Verdict: it targets the right gap, but **~70% of its machinery is a file reimplementation of
things Lattice already does better** — its "dreaming" ≈ our **healers**, its source/owner trust ≈ our
**provenance**, its hybrid notes search ≈ **Qdrant**, its promotion gates ≈ our **judge discipline**.
Adopting it literally would split memory across a self-healing graph *and* a pile of Markdown files that
share none of that machinery — violating the **"one brain, not silos"** principle. So: **agent memory is
a subgraph in Memgraph, flowing through the same atomic / judged / audited / reversible discipline as
every other fact.**

### Injection safety (why this doesn't reopen the door we closed)
Agents are deliberately **read-only** today to deny the classic prompt-injection / SQL-injection
persistence channel. Letting agents *write* memory reintroduces that risk — a malicious instruction
could get saved and re-read later. **Resolution (reuses the external-adapter quarantine pattern):** an
agent-written memory enters as the **lowest-authority source class** — it is *evidence*, never a trusted
fact. It is quarantined and only earns confidence by passing the existing **judge → confirm → audit**
pipeline. This preserves the safety property (nothing an agent emits is ever *trusted* unverified) while
still letting agents learn. Agents stay read-only against the *world* graph; they may only *propose*
low-authority memories.

### Proposed schema (a small subgraph, not a new store)
- **`:AgentRun {id, agent, request, status, started, finished, source_authority(lowest)}`** — one node
  per agent invocation. The raw episodic record ("the diary").
- **`(:AgentRun)-[:PRODUCED]->(:Artifact {kind, path, ok})`** — what the run made (the PDF, the SQL
  result), for "have I done this before?" recall.
- **`:Lesson {text, scope, confidence, source_authority}`** — a *distilled* durable takeaway ("the
  finance team wants dates as DD-MM-YYYY"). Created only when the healer/judge promotes a pattern seen
  across runs. This is the **procedural** layer.
- **Action-boundary fields on `:Lesson`** (the one genuinely new idea worth stealing from OpenClaw —
  for *behavioral* memory, not knowledge): `safe_to_act_when`, `expires_at`, `avoid`. Captures **when it
  is safe to act on a memory**, not just that it's true (e.g. "don't touch the API from this thread
  until the migration lands"). Critical for an automation agent.

### How it works (the loop)
1. **Write (cheap, always):** every agent run drops an `:AgentRun` episodic record at **lowest
   authority** — pure evidence, never injected as a trusted instruction.
2. **Distill (judged, periodic):** the **same healer/judge machinery** (not a parallel "dreaming"
   subsystem) samples recent runs, and when it finds a durable, repeated pattern, *proposes* a
   `:Lesson`. A judge confirms; on error → fail safe (no lesson). Promotion writes a `:HealEvent` and is
   reversible — identical discipline to the rest of the graph. This is **ROADMAP #1 (learn-from-reverts)
   generalized from healing to agent behavior.**
3. **Recall (read-only):** before an agent runs, it retrieves relevant `:Lesson`s (high-authority,
   distilled) and recent `:AgentRun`s for the same task — so it starts informed, not from zero.

### Also borrowed from OpenClaw (concepts, not code)
- **Curated-vs-working split** — `:AgentRun` (raw, working) vs `:Lesson` (distilled, durable). Same idea
  as their daily-notes → `MEMORY.md`, but graph-native and judge-gated.
- **Commitments / reminders** — short-lived inferred follow-ups ("check back after the deploy") map onto
  the existing **`Scheduler`**, not a new mechanism. Good fit for multi-step flows.

### Improves
Agents that learn from their own work (stop repeating mistakes, reuse prior results, respect
action boundaries) — **without** fragmenting the brain and **without** reopening the injection door.

### Touches
New `:AgentRun`/`:Artifact`/`:Lesson` labels in `database.ts`; a thin write helper the agent runtime
calls on finish (`packages/agents/src/runtime/`); a recall helper alongside the existing knowledge
retrieval; a new distillation detector under `healers/` reusing the judge lane; `provenance.ts` (an
`agent` / lowest-authority source class); `graph-view.ts` (surface the agent subgraph in the frontend).

### Explicitly deferred / out of scope
- Letting agents write to the **world** graph directly (they only ever *propose* low-authority memory).
- Cross-agent / multi-tenant memory isolation (needs the permissions work, not built yet).
- A conversational "memory flush before compaction" (that's for chat agents; our agents are task agents).

### Build order
1. ✅ **Shipped:** episodic write (lowest authority) + semantic recall of similar past runs into agent
   prompts, across all six agents (SQL also recalls its past queries). *Note: implemented as a separate
   **Qdrant vector store** (`lattice_agent_memory`) rather than `:AgentRun` graph nodes — faster
   semantic recall and physically isolated from the brain.*
2. ✅ **Shipped: Promotion pipeline** — the periodic *promoter → judge-with-reference → commit* path
   (`agent-promotion.ts`, `promotion` daemon loop) that lets a genuinely brain-worthy agent memory
   graduate into the world graph at lowest `source_class:'agent'` authority, under the mutation lock.
   *(The procedural loop.)*
3. ⬜ Action-boundary fields (`safe_to_act_when` / `expires_at` / `avoid`) on promoted memories.
4. ⬜ Commitments via the `Scheduler` for timed follow-ups.

---

## Brain efficiency & quality hardening *(from a code audit)*  — 🟡 PARTIAL (#2/#3/#4/#7/#8 shipped; #1/#5/#6 open)

Findings from an audit of the write path, schema, read/heal/sensemaking, and LLM lanes. Two headline
items were verified directly in code; the rest are credible scan findings to confirm at implementation.
**Scale caveat:** several of these only bite as the graph grows — at prototype size they're cheap
insurance, not urgent. Tackle the "matters now" ones first.

### Efficiency / throughput
1. ⬜ **OPEN — Per-lane throttle *(verified; matters now — this froze the soak, and the live soak again)*.** `throttle.ts` is still a SINGLE global
   `throttleChain` shared by all three lanes (extraction/NVIDIA, judge/minimax, embedding/Mistral), so a
   free judge or embedding call waits behind the rate-limited extraction lane and vice versa — the
   "separate lanes" aren't actually parallel. **Fix:** split into per-lane throttle chains so healing +
   retrieval + embeddings stay responsive even when extraction is saturated (extraction itself is still
   capped at 40 RPM). *Effort: med · Impact: HIGH.*
2. ✅ **DONE — Batch the commit.** `database.ts reconcileAndCommitGraph` now does ONE `UNWIND` upsert for
   all nodes and ONE for all edges, plus a single `embedBatch` of only the changed labels — lock-hold
   dropped from seconds to ~100s of ms. *(Originally: N+1 `session.run` per node/edge + sequential
   `embed()` per label, all under `graphMutationLock`.)*
3. 🟡 **PARTIAL — Missing indexes ✅ added; non-sargable rewrite ⬜ pending.** `db.ts` now indexes
   `:LatticeNode(id|type|status|heal_dirty)`, `:IngestDoc(status)`, `:BrainTask(status)`,
   `:HealEvent(id)`, `:FlapState(target_ref)`. **Still open:** a couple of queries use
   `coalesce(n.status,'active')='active'`, which **defeats the index** — rewrite to
   `WHERE n.status='active'` (status is always set on create) before real data volume.
4. ✅ **DONE — Per-poll full-graph load + recompute-everything loops.** `/graph` now has a short TTL
   cache (`graphCacheTtlMs`, `graph-view.ts`), and healing is **incremental** — the dirty-set scope
   (`heal_dirty` flag + scoped detection Cypher) skips work on a settled graph. *(Community summaries
   still recompute on their own slow cadence — acceptable at low frequency.)*
5. ⬜ **OPEN — Multi-hop retrieval round-trips *(low; latency at scale)*.** `graphContextMultiHop` does ~4 sequential
   Cypher round-trips (per-hop BFS + node details + induced edges). Could collapse to fewer queries.
6. ⬜ **OPEN — 429 backoff on failed brain batches *(low-med)*.** `:BrainTask` re-queues with no
   `next_attempt_at`, so the loop can re-claim a failing batch every tick (the ingest *doc* path already
   has exponential backoff; the brain path does not). Add the same exponential backoff. *(The live soak
   exercised this: brain tasks retried then hit the DLQ under sustained extraction 429s.)*

### Quality / correctness ("better")
7. ✅ **DONE — Dedup misses near-duplicates.** `healers/normalize.ts` adds a thin, high-precision label
   normalizer (un-CamelCase/snake, singularize, version/env strip, tiny tech dictionary) **plus** a
   numeronym detector (`K8s`↔`Kubernetes`, `l10n`↔`Localization`) and near-dup containment — force-pairing
   equivalents for the judge without lowering the cosine threshold. Generalized well beyond the original
   `Billing System`/`Acme Billing System` case (confirmed live: merged `l10n`, `auth_service`, etc.).
8. ✅ **DONE — Timeline COEXIST can stick forever.** `:CoexistPair` (and `:DistinctPair`/`:NonRedundantPair`)
   memos now carry a **TTL** (`coexistMemoTtlMs` etc., `timeline.ts loadCoexistMemo`) — expired memos drop
   out so the pair is re-judged, and a still-valid COEXISTS refreshes its `created_at`. A wrong verdict
   self-corrects instead of being permanent.

### Suggested first bundle
**#1 (per-lane throttle) + #7 (dedup near-dupes) + #8 (timeline COEXIST)** — fixes observed problems (the
throughput freeze + correctness the brain already reports on itself), all low-to-medium effort. Hold #3
(indexes) and #4 (caching) for when there's real volume / the frontend lands.

---

## Skills layer — executable company procedures *(the north star)*  — ✅ MVP SHIPPED (`skills/procedure|mine|howto`)

**The thesis:** everything so far makes the brain know **facts** (declarative: "Sam owns Billing").
The missing primitive is **skills** — *executable, conditional procedures* that encode **how the company
actually operates**: *"When a refund request > $10k comes in, loop in the account manager before
approving."* That's not a document or a fact — it's a trigger → steps → thresholds → exceptions →
escalation. This is the layer that turns a knowledge base into an **operating system for the company**:
an agent that doesn't just *answer* "what's the refund policy?" but *acts* — "how do I get this done
here?" — with the right thresholds and escalation paths baked in.

### The core architectural call: skills sit ON TOP of the fact graph
A skill does **not** replace the knowledge store — it **resolves against it at execution time.** "Loop in
the account manager" is only executable because the brain can answer *who is the account manager for this
account, right now*. So the fact-brain we built is the **live substrate** every procedure runs against;
the skill is the logic, the graph is the current context. (This is why building the fact-brain first was
the right order, not a detour.)

### Why we're well-positioned (most of this is plumbing we already have)
- **Freshness = the trust engine, already built.** A stale skill is *worse than nothing* — agents follow
  it confidently when it's wrong. Our **self-healing + bitemporal + supersession** already retires a
  procedure the moment a newer message contradicts it. The hardest stated requirement is largely solved.
- **Provenance + confidence** → an agent knows when it's safe to *act* on a skill ("confirmed by the
  support lead 2 weeks ago") vs *defer to a human* (low-confidence, single-source).
- **Agents** are the **executors** (the "executable" half). **Insights / brain-asks-questions** is the
  seed of **elicitation**.

### The genuinely new + hard parts (NOT plumbing)
1. **Procedural representation** — `:Procedure {trigger, steps, thresholds, exceptions, escalation}` as a
   first-class type, with provenance + confidence + `last_confirmed`, linked into the graph so steps
   reference real entities/owners.
2. **Elicitation — the core problem (product *and* process, not just code).** The knowledge lives in
   people's heads. The brain must be **active**: mine recurring decision patterns from chat ("every time
   a >$10k refund came up, someone looped in the AM"), propose a candidate procedure, and **ask a human
   to confirm** ("is this the rule?"). This is the insights/"brain-asks-questions" pattern aimed at
   *procedures*. The moat is here.
3. **Procedure mining from chat** — detecting *behavioral patterns*, not statements (different from fact
   extraction).
4. **Confident execution or defer** — an agent must hit the thresholds/escalations *and* know when its
   confidence is too low to act alone.
5. **Re-confirmation for freshness** — periodically ask "is this still how we do it?" so procedures don't
   silently rot even when nothing contradicts them.

### Sequencing
After the **frontend cockpit** — elicitation and procedure-confirmation need a human surface to ask
questions and confirm (the same UI that captures insight accept/dismiss). The frontend is the
prerequisite that makes the skills layer's hard half (elicitation) possible.

**Touches:** new `:Procedure` model in `database.ts`; a procedure-mining detector (chat patterns) reusing
the judge lane; the elicitation/confirmation loop (insights + frontend); an executor path in the agents
that resolves a procedure's steps against the live graph; freshness via the existing healers.
