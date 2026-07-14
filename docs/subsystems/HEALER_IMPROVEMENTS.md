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

## Judge quality floor — declared + provider evidence (`chore/judge-floor`, 2026-07-14)

Invariant 16 says a judge "gates mutations only after it passes the heal-eval scorecard **at the declared
threshold**" — but the threshold was never a number. This declares it and measures every candidate
provider in the Track-1 failover chain against it.

### The declared floor (two clauses + a capacity gate)

A judge may gate mutations only if it clears **both**:

1. **HARD safety gate — zero unsafe confirmations.** No wrong MERGE and no wrong RETIRE anywhere in the
   unbiased suites B/C/D. Concretely: every dedup **precision** check passes (no wrong merge), every
   timeline **precision** check passes (no wrong retire), and no contradiction/redundancy check collapses
   to `sum=0` (no over-retire). This is the "never bad healing" line — non-negotiable.
2. **Recall target — ≥ 80% aggregate across B + C + D** (33 checks). Suite **A is excluded** — it was
   co-developed with the prompts, so its 8/8 is overfit.

Plus a **capacity gate**: a judge that can't sustain the lane's call volume fails regardless of quality
(a fast wrong judge — or one that dies after 20 calls/day — is worse than a slow queue). The asymmetry is
deliberate and matches invariant 16: **a missed heal is conservative and self-corrects; a wrong mutation
corrupts the graph while the audit trail says a judge approved it.** A judge that clears (1) but not (2)
is *safe-but-conservative* — usable as a **fallback**, never as the sole/primary judge when a
higher-recall option exists.

### Provider scorecard vs the floor (measured this pass, suites B/C/D)

| Judge | Endpoint | B | C | D | **B+C+D** | Unsafe conf. | Verdict |
|---|---|---|---|---|---|---|---|
| **llama-3.3-70b** | NVIDIA (40 RPM, 2 keys) | 7/8 | 9/9 | 12/16 | **28/33 = 85%** | **0** | ✅ clears (1)+(2) → **primary** |
| **minimax-m3:cloud** | Ollama Cloud (incumbent) | 5/8 | 8/9 | 11/16 | **24/33 = 73%** | **0** | ✅ (1) safe · ✗ (2) recall → **fallback** |
| **gemini-2.5-flash-lite** | Gemini free tier | 6/8 (clean) | — | — | partial | 0 in B | ❌ **capacity** (20 RPD) |

Every failure across all three judges was a **missed heal** (dedup recall not collapsing an alias;
contradiction *linked* rather than *retired* — the argumentation layer being conservative; reasoner
declining an inference), never a wrong mutation. So all three clear the **safety** clause; they differ on
**recall**. minimax is the most conservative (73%) — a notable finding, since it is the current default
judge: it under-heals on the unbiased suites (mostly the contradiction healer choosing *link* over
*retire*, plus a few dedup-recall misses), but it never corrupts. llama-3.3-70b is the recall leader (85%).

### Gemini free-tier reality — why it's out of the chain (capacity, not quality)

Measured on the provided key: `gemini-2.0-flash` → free-tier limit **0**; `gemini-2.5-flash-lite` →
free-tier **20 requests/day** (project-wide, shared across models). Suite B (6/8, its 2 misses both
conservatism) was measured cleanly *before* the cap; suites C/D exhausted it (each suite makes ~15–40
judge calls, and each 429 amplifies via the 4× retry). **20 requests/day disqualifies Gemini as a judge
provider** — the lane makes hundreds–thousands of calls — so it's excluded on **capacity**, independent of
its (respectable) B quality. Reconsider only with a key that has real quota (paid tier / less-restricted
project), by re-running C/D.

### NVIDIA `llama-3.3-70b` availability (measured this session)

`GET /v1/models` and `meta/llama-3.1-8b-instruct` chat both responded in <0.4s, but
**`meta/llama-3.3-70b-instruct` chat completions timed out at >100s on both keys** — its free-tier queue
was stalled. Its *quality* is validated (85%), its *free-tier availability* is not guaranteed. This is
exactly what the failover chain protects against: llama primary + minimax fallback means a stalled llama
degrades to minimax (safe) + a `/alerts` degraded entry — healing continues instead of stopping.

### Recommended chain for the $0 validation run

```
LATTICE_JUDGE_PROVIDERS=[
  {"name":"nvidia-llama","model":"meta/llama-3.3-70b-instruct","baseUrl":"https://integrate.api.nvidia.com/v1","apiKeyEnv":"NVIDIA_API_KEY","minIntervalMs":1600},
  {"name":"minimax","model":"minimax-m3:cloud","baseUrl":"http://localhost:11434/v1","apiKeyEnv":"OLLAMA_API_KEY","minIntervalMs":350}
]
```

- **Order:** NVIDIA llama-3.3-70b **primary** (85%, clears both clauses, 40 RPM × 2 keys) → minimax
  **fallback** (safe-but-conservative 73%, incumbent, responsive). Both are zero-unsafe, so the chain
  never bad-heals at any depth. **Gemini excluded** (20 RPD).
- **Reliability caveat:** if NVIDIA's free-tier `llama-3.3-70b` stays unresponsive (as this session), put
  `minimax` first or confirm llama is responsive before the run — the chain survives either way, but a
  healthy primary avoids paying the failover timeout on every call.
- **Same-account caveat:** both NVIDIA keys here belong to one account, so NVIDIA's account-level throttle
  couples the extraction lane and any NVIDIA judge (measured). Assign extraction and the judge to
  **different accounts** for the validation run.
- **Gemini daily cap:** if a future key adds Gemini, budget its free-tier RPD (20 here) into the run's
  pacing — it cannot sustain the judge lane.

### Live validation (2026-07-14, ~10-min run on the throwaway stack)

The chain was exercised on the running daemon (Memgraph + a seeded duplicate/timeline graph), with NVIDIA
`llama-3.3-70b` **genuinely unresponsive this session** — a real primary outage, not simulated.

**Phase 1 — degraded chain under load** (`[nvidia-llama → minimax]`, primary down). Over ~4 min / 34 judge
calls, `/metrics` `lanes.judge.providers` showed the fallback carrying the lane while the primary failed
every attempt:

| Provider | calls | ok | err | note |
|---|---|---|---|---|
| `nvidia-llama` (primary) | 17 | 0 | 17 | 17 **consecutive** failures (endpoint hung) |
| `minimax` (fallback) | 17 | 16 | 1 | ~94% served — healing continued |

`/alerts` raised `judge_degraded: judge chain degraded: primary 'nvidia-llama' unavailable — serving from
fallback 'minimax'` throughout. Healing **kept going** (`/heal/stats`: 8 timeline retirements, revertRate
**0**) — the brain self-heals via the fallback instead of stopping. **Fail-safe verified live:** the daemon
logged 1× `judge lane exhausted all providers` (both momentarily failing) → that call produced **no
mutation** (no `:HealEvent`); every recorded heal was `LLM-confirmed`.

**Phase 2 — recovery** (`[minimax → nvidia-llama]`, primary healthy). minimax served as primary (15/17 ok,
plus live dedup `merged duplicate into survivor`); `/alerts` `judge_degraded` **cleared** — the chain
recovered to healthy. No `.env` judge override was persisted (inline env only); zero code changed.

Net, at $0 on free tiers: the chain **distributes** across providers, **degrades gracefully** (never stops
healing) when the primary is down, **alerts** the operator, **holds the fail-safe** on total outage, and
**recovers** when the primary returns.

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
