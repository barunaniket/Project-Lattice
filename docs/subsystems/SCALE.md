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
| `seed` | Writes N synthetic nodes + a dependency chain into Memgraph | $0 | `LATTICE_SCALE_MODE=seed LATTICE_SCALE_N=10000 npm run scale` |
| `dbscan` | Seeds N, then times the real DB node-load + full candidate pass | $0 | `LATTICE_SCALE_MODE=dbscan LATTICE_SCALE_N=10000 npm run scale` |
| fake-judge | A free, instant, no-mutation judge stub so the *full heal loop* can run at scale | $0 | `npm run scale:judge`, then set `LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1` |

Knobs: `LATTICE_SCALE_SIZES` (micro sizes), `LATTICE_SCALE_DIM` (embedding dim, default 256), `LATTICE_SCALE_N`.

---

## Finding #1 — dedup `buildCandidates` is O(n²) (two hotspots)  — 🟡 hotspot #1 fixed (exact); hotspot #2 (sub-quadratic) is a deliberate next step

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
2. **Hotspot #1 — O(n²) all-pairs cosine → sub-quadratic blocking.** ⬜ **NEXT — carries a real recall
   tradeoff, so it is its own decision.** A first attempt at structural bucketing (compare only
   lexically/structurally-linked pairs) **was reverted**: a unit test (`unit.test.ts`,
   "pairs same-type nodes above threshold") proved it silently dropped **pure-cosine** pairs — two nodes
   with near-identical embeddings but *no* shared token/acronym/numeronym (e.g. synonyms). Making the
   cosine pass sub-quadratic requires an **ANN/LSH index over embeddings**, which is *probabilistic*
   (≈98–99% recall on the marginal 0.86–0.90 band, not exact). That is an acceptable engineering tradeoff
   for scale, but it changes dedup's recall semantics and so must be an explicit, opted-in decision — not
   folded silently into a perf fix. The `dedup-blocking.test.ts` superset assertion is the tripwire that
   will catch any recall loss when blocking lands.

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
- **Sargable status filter** — `coalesce(n.status,'active')='active'` defeats the `:LatticeNode(status)`
  index on hot reads (`graph-view.ts`, `impact.ts`).
- **Memory** at 10⁴–10⁵ nodes with 1024-dim embeddings stored as list properties.
- **Sustained soak** — hours/days of the full loop (with the fake judge) to catch leaks/drift.
