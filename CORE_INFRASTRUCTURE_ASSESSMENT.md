# Project Lattice — Core Infrastructure Assessment

> **Date:** 2026-06-23
> **Scope:** Honest, no-hype evaluation of the *core infrastructure* (not feature breadth) — where Lattice stands as a "company brain."
> **Basis:** Direct observation during live testing (10-minute soak, accuracy evals, healer diagnostics) plus codebase audit.

## TL;DR

**As a company-brain *concept and reasoning engine*: surprisingly advanced.** The hard, differentiated part — a self-healing knowledge graph that reasons, derives new facts, and revises its beliefs — is built and verified working on live data.

**As *core infrastructure*: a strong Stage-1 prototype, not a system you could trust a company's memory to yet.** There is one foundational gap that is disqualifying as currently configured.

> One line: **the brain is smart, but its skull is made of RAM.** Fix persistence first; everything else is optimization on top of that.

> **UPDATE 2026-06-23:** The persistence gap below is now **fixed** — `docker-compose.yml` enables Memgraph snapshots + WAL (per-tx flush), and a node was **verified to survive a hard SIGKILL + restart**. The "skull made of RAM" problem is resolved (apply with `docker compose up -d --force-recreate memgraph`). The remaining Stage-1→production items are scale-proof, sustained soak, and dependency resilience. See `HEALER_IMPROVEMENTS.md`.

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

- Largest graph ever run: **~42 nodes** (heal-quality suite D). A real company brain is 10⁴–10⁶+ nodes. We have **zero** evidence it holds up at volume.
- `buildCandidates` (dedup) is **O(n²)** all-pairs cosine; the reasoner and several detectors do **full-graph Cypher scans**. Incremental healing caps the *judge* calls per cycle, but candidate generation and detection still scan everything.
- No partitioning, no sharding — single-node everything.

---

## Dependency fragility

The brain's intelligence is **100% rented** — NVIDIA (extraction), Mistral (embeddings), Ollama/NVIDIA (judge). Rate limits were hit repeatedly during testing. When judges are unavailable, the fail-safe is "do nothing," so the brain quietly stops healing and reasoning. There is no local-model fallback and no graceful-degradation strategy beyond skipping.

(Partial mitigation added: NVIDIA extraction now supports multi-key 429 failover.)

---

## Operability

Substantial improvements exist (sealed daemon, gateway BFF, hot-reload config, control console, key failover), but the system is still **single-node, single-operator, password-auth, prototype code** with no real monitoring/alerting beyond `/health`.

---

## Verdict & priority order

**Strong Stage-1 prototype with a genuinely advanced reasoning core, but not yet trustworthy as a company's system of record.**

What stands between here and "real infrastructure," in order:

1. **Persistence** — Memgraph snapshots/WAL + backups. *Non-negotiable; the memory cannot be volatile.*
2. **Scale proof** — run at 10k–100k nodes and fix the O(n²) / full-scan hotspots.
3. **Sustained soak** — hours/days on real data, not a 10-minute run.
4. **Dependency resilience** — graceful fallback when the LLM lanes throttle or die.

Everything below those four is refinement. The reasoning engine is ahead of the infrastructure that has to carry it; the job now is to make the foundation worthy of the brain sitting on top of it.
