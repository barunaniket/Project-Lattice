# Project Lattice — Self-Improvement Roadmap

Work planned for the next few days. The theme: **the system already emits signals about its own
performance (heal audits, reverts, judge verdicts, borderline gate calls) — self-improvement means
closing those loops instead of throwing the signal away.**

## Guiding principle (non-negotiable)
**The system PROPOSES, a human APPROVES** — for anything that changes behavior (new detector
patterns, threshold changes, new aliases, new keywords). A self-healing system *mutates the data*, so
a bad auto-learned rule could quietly corrupt the graph. Every improvement flows through the same
**atomic / audited / reversible** discipline as the healers themselves.

---

## 1. Learn from reverts — the correction loop  *(highest leverage)*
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

## 2. Heal → extraction feedback — alias learning  *(makes less mess at the source)*
**Signal:** every confirmed **dedup merge** teaches a canonical alias (e.g. `IDP → identity_platform`,
`Auth Gw → auth_gateway`).

**Feed it back:** maintain a learned **alias table** and inject it into the **extraction** prompt, so
future extractions reuse the canonical ID from the start.

**Improves:** fewer duplicates *created* → less healing needed → the graph gets cleaner at the source,
not just patched after.
**Touches:** `healers/dedup.ts` (record alias on merge), `extractor.ts` (inject aliases into the entity
reference list), an alias store (`:EntityAlias` nodes).

---

## 4. Self-growing importance keywords — cheaper gate over time
**Signal:** the hybrid importance gate escalates "borderline, no-keyword" messages to the LLM. When the
LLM returns *important*, the message contained a durable-fact signal our keyword list missed.

**Feed it back:** mine the new signal word(s) from those messages and add them to the keyword list
(after a frequency threshold + review).

**Improves:** the cheap heuristic gets smarter; the expensive LLM gate is called **less** over time.
**Touches:** `rag/importance.ts` (mine + persist learned keywords), a learned-keyword store.

---

## 5. Daily pattern auditor — the checklist grows itself  *(detector coverage expands over time)*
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

## Suggested build order
1. **#1 (learn from reverts)** + **#2 (alias → extraction)** — together they form a true closed loop:
   the healer fixes messes *and* teaches the extractor to stop making them. Highest impact, mostly
   reuses existing infra.
2. **#4 (self-growing keywords)** — small, self-contained efficiency win.
3. **#5 (daily pattern auditor)** — the biggest new capability; grows the detector checklist over time.

---

## Knowledge Sources & Ingestion Adapters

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

### Cross-cutting: add to provenance NOW (cheap early, painful to retrofit)
Add to every node/edge/chunk:
- **`source_class`** — `doc | structured | comms | external`.
- **`source_authority`** — a trust weight.
- **`source_ref`** — the specific origin (doc id / channel / CRM object / URL) for citations.

These power three things we need anyway: **conflict resolution** (the healer trusts the SOP over a
Slack guess), **citations** (trust = show the source's rank), and **permissions/retention** (which
travel *with* the source).
**Touches:** `database.ts` (commit), `extractor.ts` (carry through), `rag/vectorstore.ts` (chunk
payload), `healers/` (authority-weighted conflict resolution in timeline/dedup judges).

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

### Build order
1. Add `source_class` / `source_authority` / `source_ref` to provenance + tag the existing two paths
   (docs=bulk, comms=daily). *(Foundational — do first.)*
2. Authority-weighted conflict resolution in the healers (trust SOP > Slack on contradiction).
3. **Structured adapter** (schema-map; federation for volatile fields).
4. **External adapter** (fetch + quarantine + prompt-injection defense).

---

## SQL agent — query-safety hardening (defense in depth)

The SQL agent queries **real business databases**, so a generated query is the riskiest moment. We
already have two layers; add a third **verification pass on the SQL *before* it runs**.

**Layers (existing → planned):**
1. ✅ **Read-only connection** — the engine itself rejects writes (SQLite `readonly`; Postgres
   `BEGIN TRANSACTION READ ONLY`). The hard backstop.
2. ✅ **Regex guard** (`sql-guard.ts`) — single statement only, SELECT/CTE only, no write/DDL
   keywords, enforced row LIMIT.
3. ⬜ **Pre-execution verification** — after the LLM writes the query, check it before running:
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

## Agent memory — the missing tier (episodic + procedural)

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
1. `:AgentRun` episodic write (lowest authority) + recall of recent same-task runs. *(Cheap, immediate
   value: "have I done this before?")*
2. `:Lesson` distillation via the healer/judge lane + recall into agent prompts. *(The procedural loop.)*
3. Action-boundary fields on `:Lesson` (`safe_to_act_when` / `expires_at` / `avoid`).
4. Commitments via the `Scheduler` for timed follow-ups.

---

## Also queued (from earlier discussion, not in this doc's scope)
- RAG **neighbor-expansion retrieval** ("search small, read big") so smaller chunks never return a
  severed fact — pairs with the `chunkChars=800` change already landed.
