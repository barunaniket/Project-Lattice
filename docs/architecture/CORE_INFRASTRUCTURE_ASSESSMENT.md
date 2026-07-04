# Project Lattice — Core Infrastructure Assessment

> **Date:** 2026-06-23
> **Scope:** Honest, no-hype evaluation of the *core infrastructure* (not feature breadth) — where Lattice stands as a "company brain."
> **Basis:** Direct observation during live testing (10-minute soak, accuracy evals, healer diagnostics) plus codebase audit.

## TL;DR

**As a company-brain *concept and reasoning engine*: surprisingly advanced.** The hard, differentiated part — a self-healing knowledge graph that reasons, derives new facts, and revises its beliefs — is built and verified working on **held-out synthetic/test datasets with a live LLM judge**. It has **never been run on real company data at volume** — extraction accuracy on messy real text, whether healing converges or drifts over weeks, and LLM throughput/cost at a real firehose are all unproven (see the Scale row).

**As *core infrastructure*: a strong Stage-1 prototype, not a system you could trust a company's memory to yet.** There is one foundational gap that is disqualifying as currently configured.

> One line: **the brain is smart, but its skull is made of RAM.** Fix persistence first; everything else is optimization on top of that.

> **UPDATE 2026-06-23:** The persistence gap below is now **fixed** — `docker-compose.yml` enables Memgraph snapshots + WAL (per-tx flush), and a node was **verified to survive a hard SIGKILL + restart**. The "skull made of RAM" problem is resolved (apply with `docker compose up -d --force-recreate memgraph`). The remaining Stage-1→production items are scale-proof, sustained soak, and dependency resilience. See `HEALER_IMPROVEMENTS.md`.

---

## Scorecard (1–10)

> **As of 2026-06-25**, after the healer optimization (timeline single-holder filter + event-driven cardinality-breach engine), three fresh-dataset live runs (Northwind / Meridian / Skyhaul), and a paced 15-minute "no-429" drip run. Honest, dimension by dimension.

| Dimension | Score | Why |
|---|---|---|
| **Correctness discipline** | **9** | Every mutation atomic / audited (`:HealEvent`) / reversible / judge-gated / fail-safe. Verified repeatedly; the design is production-quality thinking. |
| **Self-healing decision quality** | **8.5** | **11/11 heal scenarios correct on a third, fresh dataset, live**; both ownership transfers resolved through the new cardinality-breach engine; 0 reverts across all runs; conservative review queue instead of over-merging. |
| **Durability / crash safety** | **8** | Snapshots + WAL (SIGKILL-verified), idempotent durable queues, DLQ. The clean run finished with **0 errors / 0 DLQ / 0 reverts**. |
| **Reasoning layer** | **7.5** | Temporal, decay, calibration, causal/impact, sensemaking all present and active. Knock: the reasoner can amplify an extraction error (at lowest authority, judge-gated, but still noise). |
| **Control plane / ops** | **6.5→7** | Sealed daemon + gateway BFF + hot-reload config = genuinely good design; now with **access-control v1** (bearer-token RBAC principals, fact-level `:VisibilityRule` enforced below synthesis, default-deny routing, `:QueryAudit`) and **CI** (typecheck + unit + gated integration against a Memgraph service container). Still single-node/single-operator. |
| **Rate-limit handling / throughput** | **6→7** | A *paced drip* hit ~0 429s (2 transient, absorbed) — previously only by **manual pacing**. **Now fixed architecturally:** the throttle is split into three independent per-lane chains, with the NVIDIA extraction lane bounded at ~75 RPM by default (`throttle.ts`), so a free judge/embedding call no longer queues behind it and naive bulk load can't saturate the way the 119-task burst did (50 failovers + 2 DLQs). *Shipped + unit-tested; the 7 is pending a live soak at volume to confirm.* |
| **Observability** | **7** | `/heal/stats` + `/metrics` loop heartbeats + **per-lane LLM telemetry** (calls / latency avg+p50+p95 / 429s / throttle-wait), plus **token/cost estimates + $/day projection** and a **`GET /alerts`** endpoint (lane outages, stalled loops, revert-rate spike, cost burn) and **`/sources`** source-health. Cost tracking + alerting — previously the gap — are now shipped. |
| **Agent layer robustness** | **6** | Produces real brain-grounded artifacts with a working self-repair loop. Knock: single-key, no-retry runtime fragility (mitigated only by an external probe-and-route wrapper, not in the runtime) + an over-conservative SQL safety judge that false-rejects plain aggregates. |
| **Scale** | **5→5.5** | Still unproven *at volume* (largest real run ~75 nodes), but no longer *unmeasured*: a free scale harness (`npm run scale`, see [SCALE.md](../subsystems/SCALE.md)) now quantifies the graph algorithms with synthetic data + a fake judge — no LLM/dataset/rate-limit needed. It pinned the dedup `buildCandidates` O(n²) wall (~18h@100k) and the precompute hotspot was fixed exactly (~5–9×, ~18h→~2–4h). The half-point is for *measurability + one exact fix*; the rest waits on sub-quadratic blocking + a real run at 10⁴–10⁶. |

**Composite: ~7/10 as whole infrastructure.** The differentiated core (self-healing + correctness + durability) is an **8.5–9**; it's dragged to ~7 by the rented-lane throughput ceiling and unproven scale. Most items holding the number down *are* finite, well-understood engineering (telemetry, scale proof, agent failover) — several have since shipped. **But one is not finite engineering: real-data validation.** Whether extraction is accurate on messy real chatter, whether healing converges vs drifts over weeks, and whether the LLM lanes keep up and cost-justify a real firehose are existential unknowns that only a sustained run on a real corpus can answer — and that has not happened. The 8.5–9 is the hard, novel part that *is built*; whether it *works on reality* is the untested bet.

---

## What's genuinely solid (the design is real)

- **Correctness discipline.** Every graph mutation is atomic, audited (`:HealEvent`), reversible (`revertHeal`), judge-gated, and fail-safe. Provenance + bitemporal edges (`valid_from`/`valid_to`/`doc_ts`) + best-source-wins are properly modeled. Verified live. As a *design*, this is production-quality thinking.
- **The reasoning + self-healing engine works.** Inference (transitive, ownership), belief-revision, contradiction detection, and timeline supersession all fired correctly on live data with a real LLM judge. The differentiated "brain" capability is not vaporware.
- **Queue durability *logic* is sound** — idempotent content-hash ids, crash recovery (`recoverInFlight` / `recoverBrainTasks`), dead-letter queue. The design is right.

---

## The disqualifying gap: the brain's memory is volatile

**Memgraph runs `IN_MEMORY_TRANSACTIONAL` with no snapshot/WAL persistence configured.**

This is not theoretical — **the entire graph was lost twice during a single day of testing** when the container was killed. And because the "durable" inboxes (`:IngestDoc`, `:BrainTask`) are *also* stored in Memgraph, the crash-safety story collapses with it: a restart wipes the brain *and* its recovery queues.

For a company brain, this is the whole ballgame. A brain that forgets everything on a reboot is not infrastructure yet. It is fixable (Memgraph supports disk snapshots + WAL, plus external backups) — but until it's done, everything else is built on sand.

---

## Scale: untested, with visible walls

- Largest **real** graph run: **~75 nodes** (a fresh-dataset live run). A real company brain is 10⁴–10⁶+ nodes. We have **zero** evidence it holds up on real data at volume (the scale harness stresses the graph *algorithms* to 100k synthetically, but that's not the same as real ingestion).
- `buildCandidates` (dedup) is **O(n²)** all-pairs cosine. **Update:** the heal-path detectors (reasoner, contradiction) are in fact already dirty-scoped; the real unbounded full-scan was `getGraphView` (now capped freshest-first). The scale harness measures the dedup wall (~18h for a full pass @100k); the per-pair normalization hotspot is fixed exactly (~5–9×) and node embeddings are now packed (Float32) to cut memory + Bolt-marshaling cost, but the all-pairs cosine remains O(n²) — sub-quadratic blocking is the next step. See [SCALE.md](../subsystems/SCALE.md).
- No partitioning, no sharding — single-node everything.

---

## Dependency fragility

The brain's intelligence is **100% rented** — NVIDIA (extraction), Mistral (embeddings), Ollama/NVIDIA (judge). Rate limits were hit repeatedly during testing. When judges are unavailable, the fail-safe is "do nothing," so the brain quietly stops healing and reasoning. There is no local-model fallback and no graceful-degradation strategy beyond skipping. **This is the deepest open risk:** at a real company's message volume, a rate-limited extraction lane may not keep up with the firehose, and the API cost may not close — untested, and potentially a design-level constraint, not just a tuning problem.

(Partial mitigation added: NVIDIA extraction *and* the agent runtime now support multi-key 429 failover + retry; lane outages surface at `/alerts` instead of failing silently.)

---

## Operability

Substantial improvements exist (sealed daemon, gateway BFF, hot-reload config, control console, key failover, **access-control v1**, **`/alerts` + `/sources` monitoring**, **backup/restore**, **CI**), but the system is still **single-node, single-operator, prototype code**.

---

## Verdict & priority order

**Strong Stage-1 prototype with a genuinely advanced reasoning core, but not yet trustworthy as a company's system of record.**

What stands between here and "real infrastructure," in order:

1. **Persistence** — Memgraph snapshots/WAL + backups. *Non-negotiable; the memory cannot be volatile.*
2. **Scale proof** — run at 10k–100k nodes and fix the O(n²) / full-scan hotspots.
3. **Sustained soak** — hours/days on real data, not a 10-minute run.
4. **Dependency resilience** — graceful fallback when the LLM lanes throttle or die.

Everything below those four is refinement. The reasoning engine is ahead of the infrastructure that has to carry it; the job now is to make the foundation worthy of the brain sitting on top of it.
