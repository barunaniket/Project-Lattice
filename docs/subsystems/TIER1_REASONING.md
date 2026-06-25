# Tier-1 Reasoning Layer — implementation record + test plan

> The four Tier-1 capabilities from [ROADMAP.md](../roadmap/ROADMAP.md) Part 1 — **causal, temporal, uncertainty,
> explainability** — that turn the self-healing graph into a *reasoning system*. This doc is the build
> record, the test plan for when we go all-out on the live stack, and a **brutally honest** assessment of
> what actually works today vs. what's scaffolding whose value is latent until we run at volume.

---

## What shipped

| Capability | Modules (new ⊕ / changed) | Endpoints | Discipline |
|---|---|---|---|
| **Explainability** | `llm.ts` (JudgeVerdict, parseVerdict, callJudge), `heal-context.ts`, `heal-audit.ts`, `answer.ts`, all 5 mutating healers | `GET /explain/:id`, `GET /ask?…&explain=true` | trace stored on `:HealEvent` as `reasoning_json` |
| **Temporal** | ⊕ `temporal.ts`, `retrieve.ts`, `graph-view.ts`, `answer.ts`, `confidence.ts` | `?at=YYYY-MM-DD` on `/ask` `/query` `/graph`; `GET /timeline?entity=`; `GET /decay` | read-only; decay loop only upserts `:DecayStat` |
| **Uncertainty** | ⊕ `calibration.ts`, `confidence.ts`, `skills/howto.ts` | `GET /calibration` | closed loop touches **derived** confidence only, never graph facts; guarded |
| **Causal / impact** | ⊕ `healers/causal.ts`, ⊕ `impact.ts`, `extractor.ts` (INTERVENTION), `llm.ts` (judgeCausalLink), `heal-audit.ts` (revertCausal) | `GET /impact?entity=…[&predict=true][&whatif=remove]` | `:CAUSES` writes are judge-gated, atomic, audited (`kind:'causal'`), reversible, lowest authority |

New daemon loops: **`decay`** (6h), **`calibration`** (1h), **`causal`** (10m). New graph fields:
`:HealEvent.reasoning_json`, `:DecayStat`, `:CalibrationBin`, `:NonCausalPair`, `(:LatticeNode)-[:CAUSES]->`.

---

## Test status

### ✅ Done (green now)
- `npx tsc --noEmit` clean across the monorepo.
- `npm test` — 105 passing, including new unit suites: `judge-verdict` (JSON-parse fail-safe),
  `temporal` (point-in-time string invariants, decay median), `calibration` (curve mapping + guards +
  conformal cutoff), extended `confidence` (breakdown decomposition, cold-cache identity).
- Runtime import smoke-check: no circular imports in `confidence ↔ calibration ↔ temporal`; caches
  behave correctly cold (identity / fallback).

### ⏳ DB-gated (written, NOT yet run — need a throwaway Memgraph)
Added to `packages/core/test/integration.test.ts`:
- reasoning trace persists on `:HealEvent` and round-trips via `getHealEvent` + `getHealsForEdge`;
- `reconstructTimeline` returns the chronological asserted→retired story;
- `runDecayStats` computes the right median lifespan per (type, class);
- **causal healer fails safe** (no `:CAUSES` link when the judge is unreachable);
- `computeImpact` blast radius (transitive dependents + owners + referencing procedures).

Run them — only against a throwaway instance (these passes scan/mutate the whole graph):
```
LATTICE_RUN_DB_TESTS=1 LATTICE_BOLT_URL=bolt://localhost:7688 npx vitest run
```

### 🔜 The "go all-out" live checklist (the real test, on `docker compose up -d` + `npm run reset`)
Ingest a small change-story (e.g. "Priya owns billing" @2026-01-10, then a later-dated "Sam took over
billing" + a migration note), then:
1. **Explainability** — find a heal id (`/heal/stats` or `/graph`), `GET /explain/:id` shows
   `reasoning`; `GET /ask?q=…&explain=true` returns the per-fact reasoning chain.
2. **Temporal** — `GET /ask?q=who owns billing&at=2026-01-15` returns **Priya**; without `at` returns
   **Sam**. `GET /timeline?entity=billing` returns the chronology. `GET /decay` after some retirements.
3. **Uncertainty** — `GET /calibration` shows bins/curve; revert a heal and confirm an outcome is
   recorded after `/calibration/refresh`; confirm a low-confidence procedure **defers** via `/howto`.
4. **Causal** — does the extractor actually emit `INTERVENTION` edges from real change-notes? Then after
   a few cycles, `GET /impact?entity=billing` (dependents/owners/procedures), `&predict=true`,
   `&whatif=remove`; a `:CAUSES` link appears in `/graph` `causalEdges`.
5. **Regression** — `npm run eval` (extraction accuracy unaffected by the judge JSON change + the new
   edge type) and `npm run eval:heal` (heal quality intact).

---

## Brutally honest assessment

**Works today, real value, low risk** (use with confidence):
- **Explainability** — the cleanest win. Judges emit structured reasoning, it's stored and queryable,
  fail-safe on parse errors. Immediately makes every heal auditable. No downside.
- **Point-in-time + narrative** — correct and useful now. The bitemporal model finally became
  *queryable through time* instead of just "current vs retired."
- **Impact / blast-radius** — pure graph traversal, deterministic, useful from day one.

**Built correctly but value is LATENT** (scaffolding that only pays off at volume / with data):
- **Calibration closed loop** — architecturally complete and guarded, but it stays **identity** until
  ~20 ground-truth outcomes accumulate *per bucket* (200+ reverts/settled heals total). On a fresh
  graph it changes nothing for a long time. The conformal gate likewise falls back to the static 0.7
  until the curve fills. It's the *right* machinery, not a working calibration *today*.
- **Causal prediction / what-if** — depend on an accumulated `:CAUSES` subgraph; empty at first, so
  `predict`/`whatif` return thin results until interventions + downstream changes pile up.
- **Decay-informed recency** — medians are noise until there's a real population of retired edges.

**Genuinely unproven — must validate before trusting** (could underperform on real data):
- **`INTERVENTION` extraction** — the whole causal layer hinges on the LLM actually emitting this edge
  type from real change-notes. Untested on real data; likely needs prompt tuning. If it under-fires,
  the causal subgraph stays empty.
- **Causal-judge precision** — an LLM judging "did A cause B?" establishes *plausibility*, not
  causation. Expect false-positive causal links; the window heuristic + single judge call is the
  weakest link in the new work. Watch the false-positive rate closely.

---

## Honest core rating (brain · healers · reasoning · confidence — not the infra)

On a true/absolute scale (not the self-flattering audit numbers):

| Subsystem | Before | After | Note |
|---|---:|---:|---|
| Self-healing (healers) | 8 | 8.5 | causal healer adds a dimension; reasoning traces make every heal auditable — a real trust bump |
| Knowledge representation (the "brain") | 7 | 8 | bitemporal is now queryable through time + narrative + decay; genuinely richer |
| Reasoning | 6 | 7.5 | causal + impact is a real new axis, but causal precision is unproven |
| Uncertainty / confidence | 5 | 6.5 | decomposed + a correct closed loop, but latent until data accumulates |
| Explainability | 4 | 8 | the clearest, fully-working win |
| **Core overall** | **~6.5** | **~7.5–8** | |

**Is it far better than before?** *Better — clearly. "Far" — only partly, and not proven yet.* The
**reasoning surface area** and **auditability** are far better today. But roughly 40% of the new
headline value (calibration, causal prediction, decay) is **latent** — correct scaffolding that needs
volume + real data to actually move the needle — and the causal layer's precision is **unvalidated**.
The honest read: the *ceiling* moved up a lot; the *proven floor* moved up moderately. The live
"go all-out" run is what converts the latent/unproven pieces into real points (or exposes them).
