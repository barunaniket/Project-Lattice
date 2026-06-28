# Scale — findings, harness, and fixes

> **What this is:** the scale-proofing workstream. The [core infrastructure assessment](../architecture/CORE_INFRASTRUCTURE_ASSESSMENT.md)
> names **scale** the single biggest unproven risk (scored 5/10 — largest real run ~75 nodes; a company
> brain is 10⁴–10⁶). This doc is where we turn *"zero evidence it holds at volume"* into measured numbers,
> identify the hotspots, and record the fixes. Findings accumulate here over time.

## The scale harness (`packages/core/eval/scale-harness.ts`)

The key idea that makes scale-testing **free**: the heal loop's LLM cost is **budget-capped per cycle**
(`dedupBudgetPerCycle`, etc.), so it does *not* grow with graph size. What grows is the **graph
algorithms** — candidate generation and full-graph scans. Those need no paid API to stress, so the harness
uses **synthetic deterministic embeddings** (no embedding API) and **direct Cypher seeding** (no
extraction). The only LLM in a heal cycle — the judge — is replaced by a free local stub for full-loop
runs.

| Mode | What it measures | Cost | Run |
|---|---|---|---|
| `micro` (default) | `buildCandidates` timing in-memory across sizes | $0, no DB | `npm run scale` |
| `ann` | Opt-in LSH full pass vs exact: **recall (the tradeoff) + speedup** across sizes | $0, no DB | `LATTICE_SCALE_MODE=ann npm run scale` |
| `seed` | Writes N synthetic nodes + a dependency chain into Memgraph | $0 | `LATTICE_SCALE_MODE=seed LATTICE_SCALE_N=10000 npm run scale` |
| `dbscan` | Seeds N, then times the real DB node-load + full candidate pass | $0 | `LATTICE_SCALE_MODE=dbscan LATTICE_SCALE_N=10000 npm run scale` |
| fake-judge | A free, instant, no-mutation judge stub so the *full heal loop* can run at scale | $0 | `npm run scale:judge`, then set `LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1` |
| **soak** (`eval/soak.ts`) | **The sustained run** — seeds N, drives the *full heal loop* for many cycles, records a time-series of latency + memory (Node RSS/heap **and** Memgraph `SHOW STORAGE INFO`) → CSV + leak-slope summary | $0 | `npm run scale:judge`, then `LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1 npm run soak` |

Knobs: `LATTICE_SCALE_SIZES` (micro sizes), `LATTICE_SCALE_DIM` / `LATTICE_SOAK_DIM` (embedding dim, default 256), `LATTICE_SCALE_N`. Soak: `LATTICE_SOAK_N` (10k/50k/100k), `LATTICE_SOAK_CYCLES`, `LATTICE_SOAK_DIRTY_PER_CYCLE` (ingest churn after the bootstrap pass), `LATTICE_SOAK_SKIP_SEED` (run non-destructively against an existing graph), `LATTICE_SOAK_REPORT`. A **$0 guard rail** refuses to run against a non-local (paid) judge unless `LATTICE_SOAK_ALLOW_REMOTE_JUDGE=1`. Shared synthetic seeding lives in `eval/synthetic.ts`. Cycle 1 is the **bulk-bootstrap full pass** (the O(n²) wall); cycles 2..M re-dirty a small sample → steady-state cycle time + the memory slope (leak detector).

> **What the soak proves that `micro`/`dbscan` can't:** the extrapolated "~18h→~2–4h @100k" is one full pass; the soak turns it into a *measured* curve **over time** and catches leaks (climbing Node RSS = growing memo maps / controller state) and Memgraph storage growth (the 1024-dim embedding cost) that a single-shot bench never sees.

---

## Fixes shipped (2026-06-28) — foundation-hardening pass

| Fix | What | Where |
|---|---|---|
| **Embed-before-lock** | The embedding network call ran **inside** `graphMutationLock`, blocking every healer for its latency. Now a pre-lock `precomputeFragmentEmbeddings()` does the embed **outside** the lock and hands a `label→vector` cache to `reconcileAndCommitGraph`; the locked commit only hits the network for cache *misses* (a rare label-flip race) — **backward-compatible** (no cache ⇒ identical to before) and **race-safe** (a cached hit is always correct; a miss is resolved in-lock, never written stale). | `database.ts`, hot callers `ingest.ts` / `brain-drain.ts` |
| **Process memory at `/metrics`** | `memory: { rssMb, heapUsedMb, heapTotalMb, externalMb }` so the soak + an ops dashboard can watch growth over HTTP. | `api/src/server.ts` |
| **Dependency resilience** | Agent runtime `complete()` had **zero** retry (hard-failed on one 429) → now retry + 2-key NVIDIA failover mirroring the extractor. Judge-lane outage was **silent** (healers fail safe ⇒ brain quietly stops healing) → lane telemetry now tracks `lastOkAt` + `consecutiveFailures`, and `laneAlerts()` surfaces an outage at `/health` + `/metrics`. SQL safety judge hard-rejected/false-rejected plain `COUNT/SUM` aggregates → a static allowlist lets obviously-safe read-only aggregates skip the judge (works even when the judge is down). | `agents/runtime/llm.ts`, `llm-telemetry.ts`, `api/server.ts`, `agents/sql/sql-judge.ts` |
| **Sub-quadratic dedup (ANN/LSH)** | The O(n²) full-pass wall (Finding #1, hotspot #1) — **opt-in** LSH + lexical blocking, default OFF. ~71× @4k at 100% recall on realistic dups; ≥90% LSH recall on pure-cosine pairs (guarded). Exact path unchanged as the default. | `healers/dedup-ann.ts`, `healers/dedup.ts`, `eval/scale-harness.ts` (`ann` mode) |
| **Dedup `seen` Set was O(n²) MEMORY** *(soak finding)* | The exact full pass added every one of the ~n²/2 pairs to a `seen` dedup Set — but the `i<j` loop visits each pair exactly once, so it was pure waste: **~2 GB at 10k, OOM at 100k**. `seen` is now used ONLY by the incremental/scoped path (where a pair can be reached from both ends). Identical candidate output (tripwire + recall tests green); memory is now O(candidates). Measured: **cycle-1 @10k dropped 2 GB → 220 MB.** | `healers/dedup.ts` |

### Measured baseline — first sustained soak (`npm run soak`, N=10k, dim=256, 25 cycles, 2026-06-28)

The first real volume run on the synthetic harness + fake judge ($0). Cycle 1 is the bulk-bootstrap full
pass; cycles 2–25 re-dirty 100 nodes each (steady-state incremental).

| Metric | Measured | Read |
|---|---|---|
| Bootstrap (cycle 1, full O(n²) pass) | **102.3 s** | The wall, now a number not an extrapolation (≈4× at production dim 1024 ⇒ ~7 min one-time). |
| Steady-state cycle | **median 29.2 s** (27–33 s) | ⚠️ The surprise: far more than a 100-node dirty scope should cost — see finding below. |
| Node RSS over 25 cycles | 218 → 84 MB (slope **−5 MB/cycle**) | ✅ No leak — RSS settles after GC, doesn't climb. |
| Memgraph tracked mem | 361 → 341 MB (flat) | ✅ No storage growth/leak across cycles. |

**New finding (the next hotspot): steady-state ~29 s/cycle is dominated by per-cycle work that does NOT
shrink with the dirty set.** Incremental dedup IS scoped (29 s ≪ the 102 s full pass), so the residual
cost is the **unscoped full-graph work every cycle**: integrity's full structural scan (`integrity.ts`,
no scope), the reasoner's belief-revision full active-edge scan (`reasoner.ts:243–250`), and each healer
re-loading the full active node set (with embeddings) from Memgraph per cycle. At 100k this ~29 s becomes
minutes/cycle — and the heal loop runs every 60 s, so this is the **highest-value steady-state target**
(the bootstrap is one-time; this is forever). This quantifies the "full-graph Cypher scans" backlog item.

---

## Finding #1 — dedup `buildCandidates` is O(n²) (two hotspots)  — ✅ both addressed: precompute (exact, default) + sub-quadratic ANN/LSH (opt-in)

**Where:** `packages/core/src/healers/dedup.ts` → `buildCandidates(nodes, scope)`.
**When `scope` is null/empty** (a *full* pass — no incremental dirty-set), it compares **every pair** of
nodes, and for each pair it also runs `normalizeLabel` on both labels. So a full pass is **O(n²)** in two
independent ways:

1. **All-pairs cosine** — `n*(n-1)/2` cosine similarities.
2. **Per-pair label normalization** — `normalizeLabel` (regex-heavy) runs ~`2 * n²/2` times, even though a
   node's normalized form never changes. The *same* label is re-normalized thousands of times.

### Measured (micro mode, dim=256, deterministic synthetic nodes)

| nodes | pairs | time | candidates | scaling |
|---|---|---|---|---|
| 500 | 124,750 | 1.81s | 24 | — |
| 1,000 | 499,500 | 6.64s | 49 | 3.7× for 2× nodes |
| 2,000 | 1,999,000 | 26.57s | 99 | 4.0× for 2× nodes |
| 4,000 | 7,998,000 | 110.59s | 199 | 4.2× for 2× nodes |

**Textbook O(n²)** — ~4× the time for every 2× the nodes. Extrapolated to 100k nodes, a single full
candidate pass is **~66,000s ≈ ~18 hours**.

> **Caveats on the number:** measured at embedding `dim=256`; production dim is **1024**, so per-pair
> cosine is ~4× heavier (the `normalizeLabel` cost is dim-independent). The `@100k` figure is an
> *extrapolation* of one full pass, not a measured run (running it to completion would take ~a day — which
> is the point). The shape (quadratic) is what matters and it is unambiguous.

### In plain terms

Finding duplicates works like a party where **everyone shakes hands with everyone** to check "are we
secretly the same thing?" — and the brain *re-ironed each person's name-tag before every single handshake*.
Double the guests → ~4× the handshakes (that's the O(n²)). At 100k guests, one full round was ~18 hours.

**The fix we shipped:** iron each name-tag **once at the door**, not before every handshake. Same guests,
same twins found, far less work — **~5–9× faster, identical results, all tests green.** The 100k round
dropped to ~2–4 hours.

**What we deliberately did *not* ship:** a trick where guests only shake hands with people who *look*
similar. It's much faster, but our tests caught that it would miss twins who look different but are the
same (nicknames/synonyms). Doing that safely needs a smarter "who-might-match" index (ANN/LSH) that is
~99% accurate, not perfect — a real correctness tradeoff, so it's an explicit decision for later, not a
silent change.

### Why it matters (and why it isn't on fire *yet*)

- **Steady state is fine:** incremental healing scopes candidate-gen to the **dirty set** (`O(|dirty|×n)`),
  so on a settled graph only a handful of nodes are compared each cycle. Day-to-day, this wall is not hit.
- **The trigger is the bulk bootstrap:** the first time a company's *entire history* is ingested, a large
  fraction of the graph is dirty at once → effectively a full pass → the O(n²) wall. This is exactly the
  "warm-up" path in the commercial model (the 3–5 day bootstrap), so it's a real, not theoretical, risk.

### The fix — in two parts, deliberately separated by risk

The two hotspots have very different risk profiles, so they are handled separately:

1. **Hotspot #2 — per-pair `normalizeLabel` → precompute once per node.** ✅ **DONE (exact, zero recall
   change).** Each node's normalized form + structural keys are computed once (`prep`, O(n)) instead of
   inside the pair loop. Produces the **identical** candidate set; guarded by `test/dedup-blocking.test.ts`
   (reconstructs the old per-pair logic and asserts new ⊇ old) — runs free in the suite.
2. **Hotspot #1 — O(n²) all-pairs cosine → sub-quadratic blocking.** ✅ **SHIPPED, OPT-IN
   (`LATTICE_DEDUP_ANN=1`, default OFF).** `healers/dedup-ann.ts` generates candidate pairs from the
   **union** of (a) EXACT lexical buckets — acronym↔initials, numeronym sig↔full-word sig, normalized-form
   equality, shared non-generic tokens (a hash join that reproduces the structural "flagged" matches with
   **no** recall loss), and (b) APPROXIMATE **random-hyperplane LSH** sign-buckets over the embeddings
   (the cosine side). Each generated pair is still confirmed by the **exact** `consider()` (real cosine +
   structural flags), so a generated pair is judged identically to the exact path. The earlier reverted
   attempt failed because pure structural bucketing dropped pure-cosine synonym pairs; LSH is precisely the
   fix for those. **Default stays exact** — ANN is an opted-in decision because LSH is probabilistic
   (≈98–99% recall on the marginal band). Guarded two ways, both free: the exact path keeps the
   `dedup-blocking.test.ts` superset tripwire green, and `dedup-ann.test.ts` asserts LSH recovers
   high-cosine, lexically-distinct pairs at ≥90% recall (deterministic). Measure recall-vs-speedup any time
   with `LATTICE_SCALE_MODE=ann npm run scale`.

   **Measured (`ann` mode, dim=256, default L=8/K=16):** identical 100% recall on the realistic dup shape
   (lexical blocking catches those exactly) with speedup that **grows with n** — ~4.6× @1k → ~5.8× @2k →
   **~71× @4k** (exact 29.7s → ANN 0.42s) — the sub-quadratic signature. Tune `LATTICE_DEDUP_ANN_TABLES`
   (recall↑) / `LATTICE_DEDUP_ANN_BITS` (selectivity↑) / `LATTICE_DEDUP_ANN_MAX_BUCKET` (anti-blowup).
   Only the *full* (bulk-bootstrap) pass uses it; the incremental dirty-set path is already sub-quadratic.

### After-fix results (hotspot #2 — precompute, exact)

Same sizes, same machine, **identical candidate output** (24 / 49 / 99 / 199):

| nodes | before | after (precompute) | speedup |
|---|---|---|---|
| 500 | 1.81s | 0.20s | ~9× |
| 1,000 | 6.64s | 0.83s | ~8× |
| 2,000 | 26.57s | 5.28s | ~5× |
| 4,000 | 110.59s | 25.19s | ~4.4× |

**Projected full pass @100k: ~18h → ~2–4h.** A real constant-factor win (and it stacks with the
incremental dirty-set scope, which is the steady-state path) — but the curve is **still O(n²)**. Truly
flattening it is hotspot #1 (the ANN/LSH step above).

---

## Backlog — other suspected scale hotspots (not yet measured)

From the assessment + code audit, to be quantified with the harness next:

- **Full-graph Cypher scans** in the reasoner and several detectors (the assessment notes these scan
  everything, not just the dirty set).
- ✅ **Sargable status filter — VERIFIED CLOSED (2026-06-28).** Audited every `coalesce(...status...)` in
  `packages/`: the production hot reads are already sargable (healers use indexed `n.status='active'`;
  `db.ts` backfills a non-null status on schema init — see `db.ts:76-77`). The remaining matches are
  **not** index-defeating WHERE filters: `graph-view.ts:97` is a `RETURN` projection, `integration.test.ts`
  is a test projection, and `impact.ts:109` filters a `:Procedure` node (different label). The one
  WHERE-side `coalesce` on `:LatticeNode` lived only in the offline accuracy eval (`eval/score.ts:171`,
  not a daemon path) and was rewritten to `WHERE n.status='active'`. No hot-read regression remains.
- **Memory** at 10⁴–10⁵ nodes with 1024-dim embeddings stored as list properties.
- **Sustained soak** — hours/days of the full loop (with the fake judge) to catch leaks/drift.
