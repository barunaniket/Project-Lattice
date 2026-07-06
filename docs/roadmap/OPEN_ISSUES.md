# Open Issues, Risks & the Real-Data Validation Playbook

> **Audience:** a software developer or an AI coding agent picking up this codebase to move it from
> "advanced prototype" toward "a company brain you could actually deploy."
> **Purpose:** turn the honest gaps into *actionable* work. Every entry says what's wrong, why it
> matters, **where in the code it lives**, how to reproduce/measure it, a concrete fix or mitigation,
> and a clear **acceptance criterion** so you know when it's done.
> **Status date:** 2026-07-06 (first real-data run recorded — see [REALDATA_VALIDATION.md](REALDATA_VALIDATION.md)). Keep this current — when you close an issue, mark it and move it to §6.

---

## 0. Read this first — the one thing that actually matters

Everything below is real engineering, but do not lose the plot: **the system has now had its first real-data
run** — 15 real oss-security threads, on which it held up (effectively 10/11 answers, zero hallucinations; see
[REALDATA_VALIDATION.md](REALDATA_VALIDATION.md)) — **but it has never been run on real _company_ data, nor at
volume.** Everything else is built, typechecked, unit- and integration-tested on curated and synthetic datasets
with a live LLM judge. A passing small run is not the same as working at scale.

Three questions decide whether Project Lattice is a company brain or a very good demo, and **all three
are currently unanswered**:

1. **Accuracy** — does extraction produce *correct* facts from real, messy chatter (typos, sarcasm,
   half-sentences, threads, quoted replies), or does it hallucinate/miss?
2. **Convergence** — over weeks of continuous ingest + self-healing, does the graph *converge toward
   truth*, or does it *drift* into a mess of duplicates, wrong retirements, and bad inferences?
3. **Throughput & cost** — can the rate-limited LLM lanes *keep up with* a real company's message
   volume, and does the API bill *close*? (See [I-1](#i-1-llm-throughputcost-ceiling--possibly-a-design-level-constraint) — this may be a design-level constraint, not a tuning problem.)

**If you do one thing, do §1 (the validation run).** No feature in the roadmap closes this gap; only a
real corpus does. An agent told to "improve Lattice" should default to §1 before building anything new.

**Priority legend:** 🔴 critical (blocks "is this real?") · 🟠 high (blocks deployment) · 🟡 medium
(quality/scale) · ⚪ low (polish). **Confidence legend:** how sure we are the issue is real —
*measured* / *observed* / *suspected*.

---

## 1. 🔴 The real-data validation run (the critical path)

> **Status (2026-07-05): first run DONE** — see [REALDATA_VALIDATION.md](REALDATA_VALIDATION.md). It validated the
> core spine (ingest → extract → RAG → heal → answer) on a small *real, off-domain* corpus: effectively 10/11
> answers, zero hallucinations, converging heals. **Still open:** real *company* data, *volume*, and the untested
> feature layers (executor, causal, communities, temporal — see the report's coverage map).

**Goal:** the smallest honest experiment that answers the three questions in §0, *within* the LLM
rate-limit reality (see [I-1](#i-1-llm-throughputcost-ceiling--possibly-a-design-level-constraint)).

### 1.1 The constraint that shapes everything

- **Extraction lane:** NVIDIA, ~40 RPM per key, 2 keys ≈ **~80 RPM ceiling**. Paced at ~75 RPM by
  `LATTICE_EXTRACTION_MIN_INTERVAL_MS` (800 ms) in `throttle.ts`.
- **Judge lane:** `minimax-m3:cloud` via Ollama — **and there may be no Ollama/cloud credits available.**
  The judge gates *every* heal (dedup, timeline, contradiction, reasoner). No judge → healers fail safe
  → **the brain ingests but stops self-healing.** So a validation run must decide, up front, how the
  judge lane is powered (see 1.2).
- **Embedding lane:** provider-pluggable; cheap relative to extraction.

**Implication:** you cannot just point Lattice at a company Slack and let it rip — you'd 429 instantly
and heal nothing. The validation run must be *scoped* and the *judge lane must be solved*.

### 1.2 Solve the judge lane before you start (pick one)

| Option | How | Trade-off |
|---|---|---|
| **Local Ollama judge** *(recommended)* | Pull a small instruct model locally (`ollama pull …`), set `LATTICE_JUDGE_BASE_URL=http://localhost:11434/v1`, `LATTICE_JUDGE_MODEL=<model>`. Free, unlimited, on your GPU/CPU. | Judge quality depends on the local model; verify on the heal eval (`npm run eval:heal`) first. |
| **Judge on the NVIDIA lane** | Point the judge at NVIDIA too. | **Shares the 80 RPM budget with extraction** — they starve each other. Only viable at tiny volume. Bad long-term. |
| **Heal-lite** | Run ingestion only; leave healers effectively off (they'll fail-safe with no judge). | You can measure *extraction* accuracy but **not convergence** (§0 Q2). Half an answer. |

> **This choice is itself a finding.** If there is no free local judge good enough and no budget for a
> cloud judge, that is a material constraint on the whole product, and it belongs in [I-5](#i-5-100-rented-cognition--no-local-fallback-no-graceful-degradation).

### 1.3 Pick a small real corpus

- **~200–500 real messages** from *one* real Slack channel (export it, `npm run connect:slack -- <dir>`),
  **or** ~50–100 real documents from one team folder (`npm run connect:notion -- <dir>` or
  `npm run backfill -- <path>`), **or** a real `.mbox` (`npm run connect:email -- <file>`).
- Choose a corpus where **you know the ground truth** — a domain you personally understand, so you can
  score accuracy by hand. This is the whole point; don't pick data you can't grade.

### 1.4 Run it

```bash
npm run reset                       # clean slate
docker compose up -d                # Memgraph + Qdrant (persistent volumes)
# start with importance gating ON so extraction volume is bounded (see I-1):
#   LATTICE_IMPORTANCE_MODE=hybrid  (default) — only fact-bearing messages hit the extractor
npm run daemon                      # ingest + heal + serve
npm run connect:slack -- ./real-export   # feed the real corpus
# let it run: bootstrap ingest, then several days of continuous operation so healing has time to act
```

Take a **baseline graph snapshot** right after ingestion settles, and another after a week:

```bash
npm run backup -- backups/day0.json
# …a week later…
npm run backup -- backups/day7.json
```

### 1.5 Measure (use the instrumentation that already exists)

| Question | How to measure | Where |
|---|---|---|
| **Throughput keeping up?** | Watch queue depth over time — is `ingest`/`brain` `pending` growing unbounded or draining? Watch 429 counts + per-lane latency/wait. | `GET /metrics` → `loops`, `lanes`; `GET /alerts` |
| **Cost?** | Set `LATTICE_COST_PER_MTOK_EXTRACTION/_JUDGE/_EMBEDDING` to your real provider rates, then read the projected `$/day`. | `GET /metrics` → `costs`; `GET /alerts` (cost-burn alert) |
| **Extraction accuracy** | **Hand-score 30–50 extracted facts**: correct / wrong-relation / hallucinated / missed. Compute precision + a rough recall against messages you know contain facts. | the graph (`GET /graph`, Memgraph Lab :3000); `npm run eval` for the labeled-set baseline |
| **Answer accuracy** | Write **20 questions you know the true answer to**, ask via `/ask`, score correct / wrong / "don't know". Wrong-but-confident is the worst outcome — track it separately. | `GET /ask?q=…&explain=true` |
| **Healing quality / convergence** | Diff `day0.json` vs `day7.json`: did dedup merge real duplicates (good) or distinct entities (bad)? Did timeline retire genuinely superseded facts? Track the **revert rate + its trend**. | `GET /learning`; `GET /report/knowledge`; `git diff` the two backup JSONs |
| **Drift / self-inflicted noise** | Count active vs tombstoned nodes, inferred-edge count, open contradictions over time. Rising noise with no new input = drift. | `GET /graph` counts; `GET /contradictions` |

### 1.6 Go / no-go acceptance criteria (set your own bars, but write them down first)

- **Extraction precision ≥ ~0.8** on the hand-scored sample (wrong facts poison everything downstream).
- **`/ask` gives no confidently-wrong answers** on the 20-question set (a few honest "don't know"s are fine).
- **Revert rate is flat or improving** across the week (healing is helping, not hurting).
- **Queues drain** — the brain keeps up with the corpus's ingest rate (no unbounded backlog).
- **Projected `$/day` is within a plausible budget** at the corpus's message rate, extrapolated to a
  real company's rate.

**If it passes:** you have earned the right to build more features, and you have real demo material.
**If it fails:** the failure mode *is the roadmap* — and it's far cheaper to learn it now than after
another 20 features. Record what broke here and open a targeted issue below.

---

## 2. The issue register

Each issue is written so an agent can pick up exactly one and execute it end-to-end.

### I-1: LLM throughput/cost ceiling — possibly a design-level constraint
- **Priority:** 🔴 critical · **Confidence:** **measured** — oss-security real-data run (2026-07-05): extraction held (2-key failover, ~0 sustained 429s), but the single-key **judge lane ran ~50–58 % rate-limited** under load and the NVIDIA account **globally throttled after ~20 min** of sustained use (even `/ask` alone 429'd once saturated). See [REALDATA_VALIDATION.md](REALDATA_VALIDATION.md). Volume math still not closed.
- **Symptom:** the whole design assumes continuous LLM extraction + judging over a stream. A real company
  emits thousands of messages/day. At ~80 RPM extraction (and a judge lane that may be unfunded), the
  brain can fall permanently behind the firehose, and the API bill may be untenable.
- **Where:** `throttle.ts` (per-lane spacing), `extractor.ts` (`streamAndExtractGraph`, `extractionSamples`),
  `llm.ts` (judge calls), `rag/importance.ts` (the importance gate — the main volume lever),
  `ingest.ts` (`drainBrainBatchOnce` — same-day batching, one call per batch).
- **Why it matters:** if the lanes can't keep up or can't be afforded, no amount of features helps — it's
  the viability question for the current architecture.
- **Reproduce/measure:** §1.5 (throughput + cost rows). Also `npm run scale` (`LATTICE_SCALE_MODE=cycle`)
  measures graph-algorithm cost per heal cycle *without* LLM spend, isolating the non-LLM part.
- **Mitigations / levers to test (cheapest first):**
  1. **Selective ingestion.** Tighten the importance gate so only genuinely fact-bearing messages reach
     the extractor (`LATTICE_IMPORTANCE_MODE`, `LATTICE_IMPORTANCE_MIN_CHARS`). Most chat is not facts.
  2. **Batching.** Raise `LATTICE_DAILY_BATCH_SIZE` / `LATTICE_DAILY_BATCH_MAX_WAIT_MS` so more same-day
     messages are extracted per call (already implemented; tune it).
  3. **Cheaper extraction.** Test a smaller/faster extraction model; measure accuracy trade-off via `npm run eval`.
  4. **Reduce judge load.** `extractionSamples=1`, dedup/timeline per-cycle budgets, memoized verdicts
     (already present). Consider a cheaper local judge (§1.2).
  5. **Backpressure honesty.** Confirm the DLQ + backoff degrade gracefully (they do) rather than lose data.
- **Acceptance:** at your target corpus rate, queues drain and projected `$/day` fits budget — *documented
  with numbers*, not asserted. If no configuration achieves this, escalate: it's an architecture decision
  (e.g., federation, sampling, or a fundamentally cheaper extraction path), not a knob.

### I-2: Extraction accuracy on messy real text — unproven
- **Priority:** 🔴 critical · **Confidence:** suspected (only ever tested on curated/synthetic text)
- **Symptom:** the extractor is prompt-engineered and voted (self-consistency) but has never faced real
  Slack/email noise. Real text has threads, quoted replies, sarcasm, ambiguity, and typos that curated
  datasets don't.
- **Where:** `extractor.ts` (`buildSystemPrompt`, `mergeByVote`, `sanitizeFragment`), `rag/importance.ts`
  (what even gets extracted), `entity-linking.ts` (which existing entities are offered for reuse).
- **Why it matters:** wrong facts poison retrieval, answers, healing, and every derived layer. Precision
  here is the single biggest quality lever.
- **Reproduce/measure:** §1.5 (extraction accuracy row); `npm run eval` (`packages/core/eval/score.ts`)
  for precision/recall + entity-join on the labeled set — then build a *real-text* labeled set.
- **Fix path:** hand-score a real sample → categorize failures (missed / wrong-relation / hallucinated /
  bad-entity-merge) → target the dominant category (prompt tuning, importance gate, alias table, or an
  entity-linking recall fix). Re-score. Guard regressions with an expanded eval set.
- **Acceptance:** precision ≥ your §1.6 bar on a *real-text* sample, with a labeled real-text eval set
  committed so it can't silently regress.

### I-3: Healing convergence vs. drift over time — unproven
- **Priority:** 🟠 high · **Confidence:** suspected (healers verified per-scenario, never over weeks of real churn)
- **Symptom:** the self-healing loop is judged per-scenario on fresh datasets, but "does it make the graph
  *better* over weeks of continuous, contradictory real input?" has never been observed. A bad judge
  verdict that survives compounds.
- **Where:** `healers/index.ts` (`runAllHealers` order), `healers/{timeline,dedup,redundancy,integrity,contradiction}.ts`,
  `healers/reasoner.ts` (derived edges — the riskiest), `heal-audit.ts` (revert), `calibration.ts`,
  `healers/heal-damper.ts` (oscillation).
- **Why it matters:** self-healing is *the* differentiator. If it drifts, the thesis fails.
- **Reproduce/measure:** §1.5 (healing + drift rows) over a multi-day run; `npm run eval:heal`
  (suites A–D, see `docs/subsystems/HEALER_IMPROVEMENTS.md`); watch the revert-rate trend (`GET /learning`)
  and the calibration curve (`GET /calibration`).
- **Fix path:** if reverts rise, find the healer responsible (the `:HealEvent` audit + `/explain/:id`
  make this traceable), tighten its judge prompt or memoization, and add the failing case to the heal eval.
- **Acceptance:** over a multi-day real run, revert rate is flat/declining and a human audit of a sample of
  heals agrees with the machine ≥ your bar.

### I-4: Scale at volume (10⁴–10⁶ nodes) — measured synthetically, never run for real
- **Priority:** 🟠 high · **Confidence:** measured (algorithms), unproven (real ingestion)
- **Symptom:** the free scale harness stresses the graph *algorithms* to 100k synthetic nodes, but no real
  ingestion has produced a large graph, and memory/soak at volume are untested.
- **Where:** `packages/core/eval/scale-harness.ts` (`npm run scale`, modes `micro|ann|seed|dbscan|cycle`),
  `healers/dedup.ts` (`buildCandidates`, the O(n²) wall), `embedding-codec.ts` (packed embeddings),
  `graph-view.ts` (now bounded), `docs/subsystems/SCALE.md`.
- **Why it matters:** a company brain is 10⁴–10⁶+ nodes; a 60s heal cycle that becomes a 60-*minute* cycle
  is a failure.
- **Reproduce/measure:** `LATTICE_SCALE_MODE=cycle LATTICE_SCALE_N=100000 npm run scale` (per-healer
  timings, no LLM spend); `dbscan` mode for the dedup wall; watch process memory.
- **Fix path (already partly done):** ✅ per-node normalization precompute, ✅ packed Float32 embeddings,
  ✅ bounded `/graph`. **Open:** sub-quadratic dedup blocking (ANN/LSH is opt-in `LATTICE_DEDUP_ANN`, with
  a recall trade-off — make it default only after measuring recall on real data); the sustained soak (I-7).
- **Acceptance:** a full heal cycle stays sub-minute at the target node count, memory is bounded, and a
  multi-hour soak shows no leak/growth.

### I-5: 100% rented cognition — no local fallback, no graceful degradation
- **Priority:** 🟠 high · **Confidence:** observed
- **Symptom:** all intelligence is rented (extraction/judge/embedding). When a lane is down, the fail-safe
  is "do nothing" — the brain quietly stops healing/reasoning. There is no local-model fallback and no
  degradation strategy beyond skipping. Now *visible* (lane outages fire `/alerts`) but not *mitigated*.
- **Where:** `llm.ts`, `extractor.ts` (lanes + failover), `llm-telemetry.ts` (`laneAlerts`), `throttle.ts`.
- **Why it matters:** on-prem/regulated deployments (the stated commercial model) require local models;
  and the judge-lane funding question (§1.2) is a live blocker.
- **Fix path:** a configured local-model fallback per lane (extraction + judge + embedding can each point
  at a local Ollama); a "degraded mode" that prioritizes ingestion over healing when a lane is throttled;
  document the all-local profile end-to-end and verify heal quality on it (`npm run eval:heal`).
- **Acceptance:** the full pipeline runs on local models only (no external API), with heal quality within
  a documented delta of the cloud-judge baseline.

### I-6: Dedup candidate generation is O(n²)
- **Priority:** 🟡 medium · **Confidence:** measured (~18h for a full pass @100k)
- **Symptom:** `buildCandidates` is all-pairs cosine. The steady-state incremental path is dirty-scoped,
  but a full/bootstrap pass at volume is quadratic.
- **Where:** `healers/dedup.ts` (`buildCandidates`), `healers/dedup-ann.ts` (opt-in LSH blocking),
  `healers/dedup-index.ts`, `docs/subsystems/SCALE.md` (Finding #1).
- **Fix path:** sub-quadratic blocking (LSH/ANN) is implemented behind `LATTICE_DEDUP_ANN` (default off,
  because it carries a recall trade-off). Measure ANN recall vs exact on *real* embeddings
  (`LATTICE_SCALE_MODE=ann npm run scale`), then decide whether to default it on.
- **Acceptance:** a full dedup pass at the target node count completes in minutes with a measured,
  acceptable recall loss (or a documented decision to keep it exact + incremental-only).

### I-7: No sustained soak
- **Priority:** 🟡 medium · **Confidence:** suspected (leaks/drift only appear over hours-days)
- **Symptom:** the longest continuous run is short. Memory leaks, cache unbounded growth, oscillation, and
  slow drift only surface over time.
- **Where:** the whole daemon; `scale-harness.ts` `cycle` mode can drive many cycles with a fake/local judge.
- **Fix path:** run the daemon (or the harness `cycle` mode) for hours-to-days against synthetic churn with
  a local/fake judge (free); watch `/metrics` memory, `dedupCache` size, `entityLinking` directory size,
  loop durations, and the revert trend for creep.
- **Acceptance:** a multi-hour soak with stable memory, stable cycle time, and no unbounded cache growth.

### I-8: Permissions v1 is coarse (documented limits)
- **Priority:** 🟡 medium · **Confidence:** known-by-design
- **Symptom:** access-control v1 filters retrieval evidence below synthesis and default-denies routes, but
  entity **labels** in `/graph` are not per-fact filtered, and aggregate endpoints (`/impact`,
  `/expertise`, `/report`) are **coarse role-gated**, not Cypher-filtered per fact. Global/community mode
  is gated to the max rule role. No SSO/DLP/multi-tenancy.
- **Where:** `access.ts`, `access-routes.ts`, `rag/retrieve.ts` (the below-synthesis filter),
  `graph-view.ts` (labels), the aggregate endpoints in `packages/api/src/server.ts`.
- **Why it matters:** enterprise sales blocker beyond v1; and a label leak is still a leak.
- **Fix path:** push source-class predicates into the aggregate Cypher; decide a policy for labels in the
  canvas; then SSO + DLP + multi-tenancy as separate larger efforts.
- **Acceptance:** aggregates return only fact-visible data for the principal; a documented label policy.

### I-9: No live connectors (import/file-first only)
- **Priority:** 🟡 medium · **Confidence:** known-by-design
- **Symptom:** Slack/Notion/email are *export/file* imports; there is no live OAuth/IMAP sync, so the brain
  only sees a company's history until someone re-imports.
- **Where:** `packages/api/src/connectors/{slack,notion,email}/`, `connectors/types.ts` (the clean adapter
  contract — adding a source should be config, not an engineering project).
- **Fix path:** implement one live connector (a polling IMAP mailbox or a Slack Events subscription) behind
  the existing `Connector` contract + `:SourceHealth`; the two genuinely-new adapter *classes* (structured
  = map-schema-not-LLM, external = quarantine) are noted in `ROADMAP.md` T1.
- **Acceptance:** one source syncs continuously (not a one-shot import) with health surfaced at `/sources`.

### I-10: Agent runtime + SQL judge polish
- **Priority:** ⚪ low · **Confidence:** measured (mostly mitigated)
- **Symptom:** historically the agent runtime was single-key/no-retry (now has 2-key 429 failover) and the
  SQL safety judge over-rejected plain aggregates (now has an `isObviouslySafeAggregate` allowlist). Recheck
  under real load.
- **Where:** `packages/agents/src/runtime/llm.ts`, `packages/agents/src/sql/sql-judge.ts`.
- **Acceptance:** agents survive provider contention; the SQL judge false-reject rate on plain aggregates is ~0.

---

## 3. What an AI agent should do next (default ordering)

1. **Run §1 (the validation run).** If you can only do one thing, do this. It converts unknowns into facts.
2. From §1's results, open/instantiate the *specific* failure as a targeted issue (usually I-1, I-2, or I-3).
3. Only then consider I-4 → I-7 (scale/soak) and I-8 → I-9 (deployment blockers).
4. Do **not** build net-new features on the pre-§1 (unvalidated) core unless explicitly told to — the
   critical path is proof, not more surface.

---

## 4. Instrumentation you already have (use it, don't rebuild it)

- **`GET /metrics`** — per-loop heartbeats (`loops`), per-lane LLM telemetry (`lanes`: latency/wait/429s),
  token/cost estimates (`costs`), dedup cache (`dedupCache`), entity-linking directory (`entityLinking`),
  per-healer cycle timings (`healMs`).
- **`GET /alerts`** — lane outages, stalled loops, revert-rate spike, cost burn (one call: "what's wrong now").
- **`GET /learning`** — revert rate + week-over-week trend; alias/keyword/pattern learning stats.
- **`GET /calibration`** · **`/decay`** — empirical confidence curve; per-type fact lifespans.
- **`GET /report/knowledge`** — deterministic weekly digest (gaps/risks/disagreements/stale/violations).
- **`GET /explain/:id`** · the `:HealEvent` audit — trace *why* any heal happened (essential for I-3).
- **`npm run eval`** — extraction precision/recall + entity-join on a labeled set.
- **`npm run eval:heal`** — heal-quality suites A–D (`docs/subsystems/HEALER_IMPROVEMENTS.md`).
- **`npm run scale`** (`micro|ann|seed|dbscan|cycle`) — graph-algorithm cost at volume, **no LLM spend**.
- **`npm run backup` / `restore`** — snapshot the whole graph for before/after drift diffs.

## 5. Guardrails — invariants you must not break while doing this work

These are the reasons the system is trustworthy; violating one to "go faster" defeats the point.

- **Never mutate the graph on a heuristic alone.** A detector proposes; a judge confirms; on judge error,
  **fail safe** (no mutation, no memo). (`healers/*`, `heal-context.ts`.)
- **Every mutation is atomic, audited (`:HealEvent`), and reversible.** All writes go through
  `graphMutationLock`. (`lock.ts`, `heal-audit.ts`.)
- **Propose, a human approves** — for anything that changes behavior or auto-acts (new detectors,
  thresholds, aliases, ontology types, procedures, sends). Draft-and-stage, never auto-send irreversibly.
- **The system PROPOSES; it does not silently act.** Salience/insights/constraints/commitments are
  advisory; they never mutate the world graph on their own.
- **Untrusted input is data, not instructions.** Keep the extraction armor (`armorUntrustedText`) intact.
- **Access filtering happens BELOW answer synthesis.** Never post-filter generated prose. (`rag/retrieve.ts`.)
- **Memgraph gotchas** (from `CLAUDE.md`): `LIMIT`/`range()` bounds must be integer *literals* (the driver
  sends floats); a NULL inside a carried map silently empties a downstream `OPTIONAL MATCH`.

## 6. Closed / superseded issues

_(Move entries here as you resolve them, with the commit/branch that closed them.)_

- ✅ **Persistence ("skull made of RAM")** — Memgraph snapshots + WAL (per-tx flush), SIGKILL-verified;
  plus `npm run backup/restore`.
- ✅ **Per-lane throttle** — three independent chains; extraction bounded ~75 RPM (`throttle.ts`).
- ✅ **Cost tracking + alerting** — `GET /metrics.costs`, `GET /alerts` (was the observability gap).
- ✅ **Unbounded `/graph` full-scan** — capped freshest-first with totals (`graph-view.ts`).
- ✅ **Embedding memory/marshaling** — packed Float32 storage (`embedding-codec.ts`).
- ✅ **Extraction reference-list ceiling** — retrieval-based entity linking (`entity-linking.ts`).
- ✅ **CI** — typecheck + unit + gated integration against a Memgraph service container.

---

## 7. Correctness-hardening audit (2026-07-05, branch `feat/engine-hardening`)

A four-lane adversarial audit (self-healing invariants · retrieval/grounding · durability/concurrency ·
LLM/extraction robustness) against the running engine. The durable-inbox core, lock discipline,
throttle, scheduler, atomicity+audit, no-hard-delete, embedding codec, and LIMIT handling all verified
**solid**. The real defects below were **fixed and unit-tested** (full suite green); the deferred ones
are left as tracked work.

### 7.1 Fixed in this pass

| Sev | What was wrong | Where | Fix |
|---|---|---|---|
| 🔴 | **Access control failed OPEN on a cold-start cache error** — a thrown first `:VisibilityRule` load installed an empty map = every class world-visible; Qdrant passages could leak to an under-privileged viewer. | `access.ts` | `ruleCacheLoadFailed` flag → `minRoleForClass`/`maxConfiguredRole` deny all but `admin` until a real load succeeds (fail **closed**). |
| 🟠 | **Whole-batch loss on a truncated/empty extraction** — `parseFragment` had no try/catch; one malformed/`{}`/truncated response threw, DLQ-ing the batch + re-running the most expensive LLM call. | `extractor.ts` | lenient schema (`nodes`/`edges` default `[]`) + try/catch → empty fragment (batch preserved), logged. |
| 🟠 | **Extraction lane ignored `LATTICE_LLM_TIMEOUT_MS`** — a stalled stream/create could hang the 24×7 ingest loop for minutes. | `extractor.ts`, `throttle.ts` | client `timeout`+`maxRetries:0`; `withTimeout` around the create; per-chunk stream inactivity guard. |
| 🟠 | **NULL-in-map silently dropped all graph edges** — `graphContextMultiHop` left `id`/`type`/`label` un-coalesced in a collected map carried through a downstream `OPTIONAL MATCH`. | `rag/retrieve.ts` | coalesce those fields (the documented Memgraph quirk). |
| 🟠 | **Batch finalize rolled back committed docs** — a per-doc chunk-link/mark-done failure failed the *whole* committed batch (cost amplification + spurious DLQ of healthy docs). | `ingest.ts` | split into commit-phase + independent per-doc finalize; only the failing doc resets. |
| 🟠 | **Permanent heal suppression** — contradiction/reasoner/causal memos were read with **no TTL** (the `created_at` was written but never used), so one COEXIST/REJECT/COINCIDENT verdict froze a pair forever. | `contradiction.ts`, `reasoner.ts`, `causal.ts` | added the `WHERE coalesce(p.created_at,0) > $cutoff` TTL the other healers already have (+ new `reasonerMemoTtlMs`/`causalMemoTtlMs`). |
| 🟡 | **Fail-unsafe verdict parsing** — `parseVerdict` read `"NO MATCH"`/`"not a match"` as MATCH=true (a wrong merge/retire). | `llm.ts` | `classifyDecision`: word-boundary keyword match + negator detection; ambiguous → fail safe. |
| 🟡 | **Memoized an UNPARSEABLE verdict** — every healer memoized a negative even when the judge fail-safed to `confidence:0`, settling a pair on a non-answer. | all 6 healers | only memoize when `trace.confidence > 0`. |
| 🟡 | **Dedup revert left orphaned survivor edges** — `revertDedup` never deleted the merge's remapped (`consolidated_by_event`) edges, so the undo wasn't a clean inverse. | `heal-audit.ts` | delete stamped edges first, then restore the duplicate. |
| 🟡 | **Cardinality retire could write a corrupt `valid_to`** (`""` → bad_window flap, or `Infinity` → "retired" edge that stays active + falsely-resolved breach). | `healers/timeline.ts` | guard the retirement date; fall back to today when `valid_from` is empty/`Infinity`. |
| 🟡 | **Belief revision starved by idle cadence** — `reviseBeliefs` sat inside the throttled reasoner healer, so on a settled graph the derived layer only reconciled every ~3rd cycle. | `healers/index.ts` | run `reviseBeliefs` unconditionally every cycle (like breach resolution). |
| 🟡 | **Global-mode answer confidence could go negative** — `aggregateConfidence` had no lower clamp (Qdrant cosine can be < 0). | `answer.ts` | clamp to `[0,1]`. |
| ⚪ | **`bad_window` repair resurrected a retired edge** — set `valid_to = Infinity` (active-forever) with no judge. | `healers/integrity.ts` | repair to `valid_to = valid_from` (closed/retired — fail-safe direction). |
| ⚪ | **Embedding decode could silently drop a valid vector** — `Float32Array` view over a possibly-unaligned pooled `Buffer` (sub-1024-dim configs). | `embedding-codec.ts` | copy into a fresh aligned buffer before the view. |
| ⚪ | **Scheduler loop could die silently** if `nextDelay()` ever threw (reschedule sat outside a guard). | `scheduler.ts` | wrap the reschedule; fall back to a 60s interval. |
| ⚪ | **`/ask` hallucinated ungrounded proper nouns** ("Sam Torres"). | `answer.ts`, `answer-grounding.ts` | hardened prompt + free deterministic grounding guard (dampens confidence, surfaces the terms). |

### 7.2 Deferred (tracked)

- 🟡 **Batch head-of-line blocking** (`ingest.ts` `claimBrainBatch`) — the flush keys off the *single oldest*
  `ready_brain` doc's date-group, so a newer already-full group waits behind an older partial one (up to
  `dailyBatchMaxWaitMs`). Latency only (no loss). *Fix:* pick the flushable group (aged **or** full), not
  strictly the oldest doc's group. *Accept:* a full date-group flushes immediately regardless of an older partial one.
- ⚪ **Future-dated facts in the current view** (`rag/retrieve.ts`, also `graph-view.ts`, `sensemaking.ts`) —
  when `$at IS NULL` there's no `valid_from <= today` bound, so a future-dated active edge reads as current.
  Uncommon (needs a future `document_date`). *Fix:* add `valid_from <= today` to the current-view edge match.
- ⚪ **Poison `waiting` procedure run** (`skills/executor.ts` `resumeDueRuns`) — a run whose `driveFrom` always
  throws is re-selected every commitments tick forever (log-spam/wasted-work; fail-safe otherwise). *Fix:* attempt cap → `failed`.
- ⚪ **Memo/dirty writes bypass `graphMutationLock`** (`dedup.ts` memo writes, `heal-scope.ts` dirty flags) —
  safe today (single-threaded heal loop) but the invariant is stated absolutely; a latent fragility, not a live bug.
