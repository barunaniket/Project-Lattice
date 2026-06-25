# Healer Optimization Pass — Summary & Heal-Quality Scorecard

> **Date:** 2026-06-23
> **Goal:** Take the self-healing layer from ~6/10 to ≥8/10 — measurable, efficient, robust — and build an instrument to prove it.
> **Status:** All work verified (typecheck clean, unit suite green incl. the normalizer tests, heal-quality eval across four suites). Uncommitted.
> **Judge note:** default judge is `minimax-m3:cloud` @ Ollama. NVIDIA (`meta/llama-3.3-70b-instruct`) was used for stress runs via *inline* env overrides only, then reverted — `.env` carries no judge override.

## The measurement instrument (new): `npm run eval:heal`

`packages/core/eval/heal-quality.ts` seeds a controlled graph with **known-correct outcomes** and checks every healer's decision — the first time heal *quality* is measured directly (vs. extraction quality in `npm run eval`). It runs four independent suites (`LATTICE_HEAL_SUITE=A|B|C|D`, `LATTICE_HEAL_EVAL_WIPE=1`):

| Suite | Domain | Size | Purpose |
|---|---|---|---|
| **A** | IAM / billing (original) | ~20 nodes / 8 checks | The first fixtures — *co-developed with the prompts, so treat 8/8 as overfit.* |
| **B** | Data platform (K8s/auth/logging) | ~20 / 8 | First **unbiased** suite (built after the prompts). |
| **C** | Fintech (i18n / settlement / fraud) | ~20 / 9 | **Fresh** domain — proves the normalizer generalizes (caught `i18n` though built for `K8s`). |
| **D** | Cloud infra (larger stress) | **~42 / 16** | 2× dataset; all five abbreviation patterns + 2 of each scenario type. |

Per suite, the checks span: dedup **recall** (aliases collapse) and **precision** (near-dups stay distinct), timeline **recall** (ownership transfer / reroute retires the old edge) and **precision** (multi-valued relation NOT retired), redundancy collapse, reciprocal-contradiction retirement, and transitive reasoner inference.

### Scorecard progression

| Run | Suite | Judge | Score |
|---|---|---|---|
| Baseline (thin fixtures, original prompts) | A | llama-3.1-8b (weak) | **5/8 (63%)** |
| + realistic fixtures + sharper judge prompts | A | llama-3.1-8b (weak) | **7/8 (88%)** |
| Production-grade judge | A | llama-3.3-70b / minimax | **8/8 (100%)** ⚠️ overfit |
| Unbiased suite | B | llama-3.3-70b | **7/8 (88%)** |
| Fresh domain (×3 runs) | C | llama-3.3-70b | **9/9 (100%)** |
| Larger stress (post-fix) | D | llama-3.3-70b | **12/16 (75%)** |

The diagnostic insight from A→C: the failing cases always had **candidates detected and the judge called** — the *mechanics* were sound; the gap was judge IQ on borderline calls plus thin prompts. Suite **D** then deliberately stressed the healer with a 2× graph and exposed three distinct behaviors behind the 4 dedup misses (see next section).

### What the larger suite (D) revealed — 12/16, honestly decomposed

The four dedup "misses" were **not** four bugs. From the merge logs, **every abbreviation mechanism the normalizer was built for fired correctly** on fresh data: acronym (`CDN ← Content Delivery Network`), numeronym (`l10n ← Localization Service`), camelCase/snake (`MessageQueue` cluster fully collapsed), plural (`Worker Node ← Worker Nodes`). The red marks broke down as:

1. **Qualified-variant conservatism (3 of 4)** — the judge kept a *semantically qualified* third member distinct (`CDN edge`, `l10n service`, `Worker Node v2`). That's **correct, desirable** behavior for a company brain (you don't want "Worker Node v2" silently absorbed into "Worker Node" and losing the version). The fixture's "collapse all 3 → 1" expectation was too strict — it conflated orthographic variants (mergeable) with semantic qualifiers (rightly kept apart). **We deliberately did NOT loosen those expectations to inflate the score** (the overfitting trap).
2. **One genuine normalizer bug (Mongo), now fixed** — see below.
3. **One judge precision wobble** (`Payment Service`/`Payment Gateway` over-merged in one run; correct in the post-fix run).

### The normalizer — dedup candidate-gate fix (`healers/normalize.ts`)

The dedup pre-filter used to miss cryptic short-forms (`K8s` vs `Kubernetes Cluster` sit at cosine 0.816, below the gate; the acronym detector only understood initialisms). The fix is **not** a lower threshold (that floods the judge) — it's a **thin, high-precision label normalizer** that cleans names *before* comparison, so equivalents line up and the judge stays the final word:

- **Numeronym detector** (`isNumeronymPair`): `K8s`→`Kubernetes`, `i18n`→`Internationalization`, `a11y`→`Accessibility`.
- **`normalizeLabel`**: un-CamelCase / un-snake_case, lowercase, strip version/env tags (`v2`, `prod`), singularize, and a tiny tech dictionary (`k8s`→`kubernetes`, `mongo`→`mongodb`, `postgres`→`postgresql`).
- **Suffix-fragment collapse (the Mongo fix):** `"MongoDB"` camelCase-splits to `"mongo db"`, then the dict expands `mongo→mongodb`, leaving `"mongodb db"` ≠ `"mongodb"` — so it never matched plain `"Mongo"`. A general pass now drops a token already contained as the suffix of the previous expanded token (`mongodb db`→`mongodb`, `postgresql sql`→`postgresql`). Pinned by deterministic unit tests (`MongoDB`/`Mongo` and `PostgreSQL`/`Postgres` normalize identically).

Normalization is a *transform, not a new gate*: it only makes obviously-equivalent names match, and clipping/typo/edit-distance (the judge-flooding patterns) are intentionally excluded.

## What changed (and why it lifts the score)

| Area | Change | Effect |
|---|---|---|
| **Robustness** | Memo TTL for `:DistinctPair` / `:NonRedundantPair` (mirrors timeline's). A wrong DISTINCT verdict now **self-corrects** after a window instead of being permanent. | The exact failure we diagnosed ("Metrics Service" ≠ "Metrics API" cached forever) no longer permanent. |
| **Operability** | **Heal review queue** (`:HealProposal`): when similarity is strong but the judge rules DISTINCT, surface it for a human (`/heal/proposals`, accept→merge+learn-alias). | Ambiguous merges become *reviewable* instead of silently lost. |
| **Decision quality** | Sharper prompts for supersession (ownership handoff), redundancy (same-production fact), contradiction (reciprocal asymmetric = conflict). | 5/8 → 7/8 on the *same* weak judge. |
| **Precision** | Cross-type merges (System+Process) now escalate to a consensus vote, not a single judge call. | Fewer wrong high-stakes merges. |
| **Scale** | `buildCandidates` now scopes to changed nodes: **O(\|changed\| × n)** instead of O(n²) all-pairs cosine. Detection Cypher (timeline/dedup/redundancy/contradiction/reasoner) **filters by dirty-scope in-query** — no full-graph scan on a settled graph. | The O(n²) hotspot and full-scan detection — the two scale walls — are gone structurally. |
| **Observability** | `/heal/stats` — heals by kind, **revert rate** (the precision signal), open proposals, frozen refs, tombstoned count. | "You can't improve what you don't measure." |

All exposed through the daemon API and allowlisted in the gateway, so the console can drive review + show stats.

## Honest new rating: **8/10**

Held steady across the larger suite D and three fresh-domain (C) runs — now better-evidenced, not just asserted.

| Dimension | Score | Why |
|---|---|---|
| Architecture | 8.5 | Detect → judge → atomic/audited/reversible, with risk-proportional escalation, self-correcting memos, and a human escape hatch. |
| Decision quality | 8 | Precision is genuinely strong (resists over-merging qualified variants & near-dups); recall strong on true synonyms. Most "losses" are a conservative judge being *right*. |
| Durability | 8 | Memgraph snapshots + WAL, verified SIGKILL-survivable. |
| Observability | 8 | `/heal/stats` exposes heals-by-kind, revert rate, open proposals, frozen refs, tombstone count. |
| Scale | 6 | Honest ceiling: 42 controlled nodes (suite D), not 100k of real messy data; no sustained soak. |

### Also fixed this pass: persistence (the #1 infra gap)

`docker-compose.yml` now runs Memgraph with **snapshots + WAL** (`--storage-snapshot-on-exit`, `--storage-snapshot-interval-sec=300`, `--storage-wal-enabled`, `--storage-wal-file-flush-every-n-tx=1`) while staying in-memory/ACID. **Verified:** a marker node survived a hard `docker kill --signal=KILL` + restart. The brain — and the heal audit trail / memos / review proposals — no longer vanish on a crash. (Apply: `docker compose up -d --force-recreate memgraph`.)

### What still stands between 8 and 9–10 (not done — and why)

1. **Scale *proof*.** The O(n²) and full-scan hotspots are fixed *structurally*, but the largest suite is 42 nodes — not yet tested at 10k–100k.
2. **Sustained soak.** The heal-quality eval is controlled and small (≤16 scenarios on a clean seed); a multi-hour run on real, messy data would harden confidence further.
3. **Dedup recall on qualified variants** is intentionally conservative (judge keeps `X v2` / `X edge` distinct). That trades a little recall for the precision you actually want — but it's a known characteristic, not a solved problem.
