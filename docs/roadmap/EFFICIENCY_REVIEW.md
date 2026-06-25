# Efficiency Review Packet

A hand-off doc for a focused discussion on making the engine faster and cheaper. It names **where the
cost actually is**, the **exact files/functions** to read, and a **detailed description of each issue**
(what it is, why it costs, what we observed, and a fix direction). Pair it with the files listed in §3.

> Scope: the *running engine* (ingest → extract → commit → heal → serve). Not the agents, not the UI.
> Companion reading: [ARCHITECTURE.md](../architecture/ARCHITECTURE.md) (how it works), [ROADMAP.md](ROADMAP.md)
> §"Brain efficiency & quality hardening" (the original audit), [CLAUDE.md](../../CLAUDE.md) (gotchas).

---

## 1. The cost model — where time and money actually go

Rank the engine's scarce resources, most-expensive first. Optimize in this order:

1. **LLM calls (by far the dominant cost).** Every extraction (NVIDIA), every heal judge (Ollama),
   every importance/flag gate. They are slow (network), serialized by a throttle, rate-limited, and the
   judge lane can cost credits. **The cheapest LLM call is the one you never make.** Most efficiency
   wins are "spend fewer / better-targeted LLM calls," not "tune Cypher."
2. **The mutation lock's hold time.** `graphMutationLock` serializes all writes against healing. Any
   slow work done *inside* it (notably a network embed) blocks the whole heal loop.
3. **Graph round-trips.** Per-poll full-graph scans (`/graph`), multi-hop retrieval (4 sequential
   queries), community recompute. These bite at scale (10k–100k nodes), not at prototype size.
4. **Embeddings.** Batched and cheap-ish, but they're a network call on the write path's critical
   section (see #2).

**Measurement gap (read this first).** There is currently **no per-lane LLM telemetry** — `/metrics`
reports loop heartbeats (runs, durations, errors) but *not* how many extraction / judge / embedding
calls were made, their latency, or 429 counts. **You cannot optimize what you can't measure.** Before
(or alongside) any change below, add per-lane counters (calls, p50/p95 latency, 429s, throttle wait
time). It will turn this discussion from "we think" into "we know."

---

## 2. The three anchor problems (start the discussion here)

1. **The single global throttle can't bound a lane independently.**
2. **The mutation lock is held across a network embed on every commit.**
3. **Candidate generation spends expensive judge calls on obviously-fine pairs.**

Everything else is secondary. Details for all issues in §4.

---

## 3. The file packet (what to give your friend)

**Context (ramp-up):** `ARCHITECTURE.md`, `ROADMAP.md` (efficiency section), `CORE_INFRASTRUCTURE_ASSESSMENT.md`.

**Tier 1 — the hot path (must-read):**
- `packages/core/src/throttle.ts` — the single global throttle chain.
- `packages/core/src/llm.ts` — judge + embedding calls, retries, batching.
- `packages/core/src/extractor.ts` — extraction + NVIDIA 2-key failover.
- `packages/core/src/database.ts` — `reconcileAndCommitGraph` (the commit + embed under the lock).
- `packages/core/src/ingest.ts`, `packages/core/src/brain-drain.ts` — where `graphMutationLock` wraps the commit.
- `packages/core/src/healers/index.ts`, `heal-context.ts`, `heal-scope.ts` — cycle orchestration, budgets, scoping.
- `packages/core/src/healers/{timeline,dedup,redundancy,contradiction,reasoner,normalize,cardinality}.ts` — candidate generation (the judge-call drivers).
- `packages/core/src/config.ts` — all interval/budget/threshold knobs.

**Tier 2 — read paths + ingestion (deep dive):**
- `packages/core/src/graph-view.ts` (`/graph` projection + cache), `rag/retrieve.ts` (multi-hop), `sensemaking.ts` (community recompute), `impact.ts`.
- `packages/core/src/rag/{importance,flag,chunk,vectorstore,brain-queue}.ts` — gate cost + batching.
- `packages/core/src/db.ts` — indexes / sargability. `scheduler.ts`, `daemon.ts` — cadence.

---

## 4. The issues, in detail

### Issue #1 — One global throttle serializes all three lanes *(highest leverage)*
**Where:** `throttle.ts` — a single module-level `throttleChain` promise; **every** LLM/embedding call
(extraction, judge, embedding) `await`s it, spacing all calls ≥ `config.llmMinIntervalMs` (350 ms)
apart. Called from both `extractor.ts callWithRetry` and `llm.ts withRetry`.

**Why it costs:** the "three independent lanes" are independent only by *endpoint*, not by *pacing*.
They share one queue, so:
- A free Ollama judge call waits behind a rate-limited NVIDIA extraction call (and vice-versa). During
  heavy ingestion, **healing is starved** even though the judge provider has plenty of headroom.
- You **cannot independently bound the NVIDIA lane.** Capping the global rate to protect NVIDIA also
  throttles the (free, fast) judge and embedding lanes.

**What we observed:** in an 8-minute bulk soak, a 119-task burst pushed extraction past a single NVIDIA
key's limit, causing **~50 reactive failovers and 2 DLQ'd documents**, while the global cap meant the
fix (slow the chain) would have throttled everything. A second, *paced* run stayed clean — but pacing
the whole engine to protect one lane is the wrong lever.

**Fix direction:** split into **per-lane throttle chains** (extraction / judge / embedding, each with
its own min-interval). Give the extraction lane a real **RPM limiter with proactive round-robin across
the 2 keys** (the current failover is *reactive* — it only switches keys *after* a 429, so it can't
avoid 429s under sustained load). *ROADMAP brain-efficiency #1.*

---

### Issue #2 — The mutation lock is held across a network embed on every commit
**Where:** `database.ts reconcileAndCommitGraph` does, in sequence: UNWIND-upsert nodes → **`embedBatch`
(a Mistral network round-trip)** for changed labels → UNWIND-upsert edges → flag cardinality breaches.
The *entire* function is called inside `graphMutationLock.runExclusive(...)` by `ingest.ts:314` and
`brain-drain.ts:39`.

**Why it costs:** `graphMutationLock` is the single lock that serializes *all* writes against *all*
healing. Holding it across a **network embed** means: for the full latency of the Mistral call (often
hundreds of ms, and itself throttled by Issue #1), **no healer can run and no other commit can proceed.**
Under steady ingestion, this is dead time the heal loop spends blocked.

**Fix direction:** move embedding **out of the critical section** — compute the label vectors *before*
acquiring the lock, then take the lock only for the pure-DB UNWIND upserts. Lock-hold drops from
"DB + network" to "DB only" (~100s of ms → ~10s of ms). The commit is already batched
(*ROADMAP #2, done*); this is the remaining lock-hold win.

---

### Issue #3 — Candidate generation spends judge calls on obviously-fine pairs
**Where:** the healer detectors (`healers/{timeline,dedup,redundancy,contradiction,reasoner}.ts`) +
the budget/voting in `heal-context.ts`.

**Why it costs:** the judge call is the single most expensive operation in the engine, and candidate
generation decides how many you make. Two amplifiers:
- **Hub fan-out.** A "same-target / different-source" or "same-source / different-target" pattern on a
  hub node generates O(degree²) candidate pairs, **almost all legitimately COEXIST** — but each still
  costs a judge call to confirm.
- **Escalation multiplies it.** High-stakes candidates (authority ≥0.8, cross-type) escalate to a
  **3-vote majority** → 3× judge calls each. With a per-cycle budget of ~25, that's ~8 candidates/cycle;
  genuine signals can be deferred for many cycles behind the coexist flood.

**What we observed:** on a hub node (an EHR that ~everything depended on), one timeline pass generated
**35 candidates** for ~2 real transfers; the real ones were starved for the whole run until memos
slowly freed the budget. (We fixed *this* case with a single-holder filter + event-driven cardinality
breaches — see `healers/cardinality.ts` — but the **general pattern** stands for the other detectors.)

**Fix direction:** cheap structural pre-filters *before* the judge — "could this even be a supersession
given the relation's cardinality / the source text's transfer words?" Only survivors reach the judge.
Plus: **rank candidates by likelihood** so the budget is spent high-yield-first; reserve majority-voting
for genuinely ambiguous cases (not every high-authority pair); and **memoize more aggressively** (we
*know* multi-valued relations coexist — auto-memo without asking). *ROADMAP brain-efficiency #7 (partly
done via the normalizer + cardinality work).*

---

### Issue #4 — Read paths re-scan the whole graph / round-trip per hop
**Where:** `graph-view.ts buildView` (the `/graph` projection) and `rag/retrieve.ts graphContextMultiHop`.

**Why it costs:**
- `/graph` is polled frequently by the frontend. There is a short **TTL cache** (*ROADMAP #4, done*),
  but on a cache miss it **re-scans all nodes + edges**. At 10k–100k nodes that's a heavy query per
  poll. It also still uses a **non-sargable `coalesce(n.status, 'active') = 'active'` filter** which
  **defeats the `:LatticeNode(status)` index** (see Issue #5).
- `graphContextMultiHop` issues **~4 sequential Cypher round-trips** (per-hop BFS + node details +
  induced edges). Each `/ask` and `/query` pays that latency serially.

**Fix direction:** for `/graph`, project incrementally or paginate, and make the status filter sargable.
For multi-hop, collapse the per-hop BFS into a single variable-length Cypher query (or fewer round
trips). *ROADMAP #4, #5.*

---

### Issue #5 — A few non-sargable `status` filters defeat the index
**Where:** confirmed still present in `graph-view.ts`, `impact.ts` (both read paths), and `db.ts` (a
one-time backfill, harmless). Pattern: `coalesce(n.status, 'active') = 'active'`.

**Why it costs:** `db.ts` now indexes `:LatticeNode(status)` (*ROADMAP #3, indexes done*), but wrapping
the property in `coalesce(...)` makes the predicate **non-sargable** — the planner can't use the index
and falls back to a label scan. Since `status` is always set on create (and backfilled in `initSchema`),
the `coalesce` is unnecessary.

**Fix direction:** rewrite the read-path filters to `WHERE n.status = 'active'`. Tiny change, real win
at scale on the hottest read (`/graph`). *ROADMAP #3 (the "sargable rewrite" half).*

---

### Issue #6 — The gate's per-doc/per-chunk LLM calls add up
**Where:** `rag/importance.ts isImportant` (daily path) and `rag/flag.ts flagFactChunks` (bulk path) —
both fall back to a judge-lane LLM call on *borderline* items.

**Why it costs:** at volume, the gate is called once per ingested doc/chunk. The heuristic handles the
clear cases for free, but a steady stream of borderline items keeps the (throttled) judge lane busy —
competing with healing for throttle slots (Issue #1).

**Fix direction:** this is what the **self-growing keyword loop** (`rag/learned-keywords.ts`,
*ROADMAP #4, done*) is meant to attack — mined keywords should shrink the borderline set over time.
Worth measuring: what fraction of gate calls still hit the LLM after the keyword loop warms up? If it's
high, sharpen the heuristic or cache verdicts by content hash.

---

## 5. Suggested approach for the discussion

1. **Instrument first.** Add per-lane LLM telemetry (calls / latency / 429s / throttle-wait) to
   `/metrics`. One afternoon; it makes everything below measurable.
2. **Two structural wins, low risk, high value:** Issue #2 (embed-before-lock) and Issue #5 (sargable
   status). Both are small, local, and unblock the hot paths.
3. **The big architectural one:** Issue #1 (per-lane throttle + proactive key round-robin). This is the
   single biggest throughput lever and the one most worth designing carefully together.
4. **The smartest-spend one:** Issue #3 (pre-filter before the judge). This is where the LLM bill /
   credits actually shrink; it's also the most "design discussion" of the set.

## 6. Open questions worth debating
- Should the throttle be **per-lane** (3 chains) or a single **token-bucket per provider** (cleaner if
  more lanes get added)?
- For Issue #3, do we pre-filter by **static rules** (cheap, brittle) or a **tiny local classifier**
  (a cheap model deciding "worth a full judge call?") — a two-tier judge?
- Is the 60 s heal cadence even the right granularity, or should hot regions heal on a faster tick and
  cold regions on a slower one (cadence by dirtiness)?
- What's the **real** target scale (10k? 100k? 1M nodes?) — it changes which of these matter first.
