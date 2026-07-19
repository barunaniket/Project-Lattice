# Validation Run 2 — the P0 exit campaign (runbook)

> **Status: PLANNED.** This is the runbook + run record for the validation the Prime Directive
> demands ([RUDOLFO_CEZE.md](../architecture/RUDOLFO_CEZE.md) §0): real, continuous,
> multi-source company data, held to the **§0.1 exit gates**. Run 1
> ([REALDATA_VALIDATION.md](REALDATA_VALIDATION.md), 15 oss-security threads) proved the spine;
> this run decides whether the freeze lifts. Fill the ☐ sections in as the campaign proceeds —
> this document *becomes* the run record.
>
> **Budget: $0.** Free tiers only. The design trades wall-clock for money everywhere; we have
> time, not budget (and per invariant 17, the gates change deliberately in this doc, never
> silently).

---

## 0. The gates (verbatim from RUDOLFO_CEZE.md §0.1 — the pass/fail key)

| # | Gate | Threshold | Measured how | Result |
|---|---|---|---|---|
| G1 | Corpus | ≥ 2 real sources (comms + structured), ≥ 4 continuous weeks *or* ≥ 10k real messages | corpus stats below | ☐ |
| G2 | Extraction precision | ≥ 0.90 on a ≥ 200-fact stratified labeled sample | §5.1 | ☐ |
| G3 | Entity-reference recall | ≥ 0.85 | §5.2 | ☐ |
| G4 | False-merge rate | ≤ 1% of merges (audited sample) | §5.3 | ☐ |
| G5 | Duplicate-entity rate | ≤ 5% | §5.3 | ☐ |
| G6 | Un-merge drill | one reversal proven end-to-end | §5.3 | ☐ |
| G7 | Healing convergence | contradictions + dups trend down week-over-week; revert rate ≤ 5%; zero oscillating pairs | §5.4 | ☐ |
| G8 | Answer accuracy | ≥ 85% on a ≥ 50-question held-out key; **zero fabricated claims** | §5.5 | ☐ |
| G9 | Ops | p95 event→queryable ≤ 5 min (daily path); judge saturation < 20% sustained; cost measured + published | §5.6 | ☐ |

**Pass = the freeze lifts** (P1 live connectors / P4 MCP Serve / the vision features begin on a
proven substrate). **Fail = the failing gate names the layer to fix** — that is a success of the
process, published just as honestly.

---

## 1. Preconditions (all must be ☑ before day 0)

- ☐ `feat/email-anchors` merged (sender `From:` anchors — comms Tier-1 identity; see brief).
- ☑ `chore/judge-floor` done (PR #27, 2026-07-12): floor declared (zero unsafe confirmations
  [hard] · ≥80% aggregate B–D · capacity gate); scores: llama-3.3-70b **85%**, minimax **73%**
  (safe but under-heals), Gemini **excluded on capacity** (20 req/day free tier). Landed chain:
  `nvidia-llama → minimax`; live smoke green (degraded-alert fired + recovered, fail-safe held).
- ☐ **Day-0 ALL-LANE model probes** *(broadened after the §8 shakedown)*: one real **inference**
  call per lane model — listing is not enough (`/v1/models` showed kimi-k2.6 while inference
  404'd "not found for account"). Judge specifically: llama-3.3-70b's free endpoint was flaky
  on 2026-07-12 *and* hung all day 2026-07-19 — if flaky, front minimax (it never mutates
  unsafely; missed heals self-correct via memo TTL once the stronger judge is back in front).
- ☐ **Judge request budget declared** *(new after §8)*: Ollama cloud free tier is capped per
  session/week (~650 requests ≈ one session, measured); the drip pace + heal/resolve budgets
  must fit the *daily request budget across providers*, not just RPM. Requires
  `fix/judge-reasoning-parse` first — retry amplification on unparsed reasoning output burned
  ~5× quota per failure.
- ☐ Backup discipline rehearsed once: `npm run backup` → `npm run restore -- <file> --yes`
  against the throwaway stack (invariant 18: an untested backup is not a backup).
- ☐ Fresh stack: `npm run reset`; daemon healthy (`/health` 200, all loops fresh).
- ☐ **Config snapshot recorded in §7** — every LATTICE_* var + the git commit SHA of the run.
  The run is only reproducible if this table is complete on day 0, not reconstructed later.
- ☐ Ground-truth scaffolds created (empty is fine): `eval/run2/labeled-facts.csv`,
  `eval/run2/answer-key.md`, `eval/run2/weekly-log.md` (templates in §5).

---

## 2. The corpus (G1)

**Primary: the Enron email corpus** — the best free approximation of real company data in
existence: ~500k real emails, a real org, real people, real politics, and real `From:`
addresses for the anchor path. Plus a **structured employee export** built from public Enron
org data → the multi-source requirement with genuine cross-source identity.

**Honest limits (state them in the verdict too):** 2000s-era formal email ≠ Slack chatter (I-2
is only *partially* answered by this corpus); history replayed is not a live firehose (the
front-line filter + live-volume economics stay OUT of this run's scope — that is P1/I-1 work);
supersession events are historical, not contemporaneous.

### 2.1 Comms slice
- Source: the CMU Enron corpus (maildir format). Select **8–15 custodians** spanning distinct
  functions (trading, legal, HR, exec — pick after inspecting; prefer overlapping threads so
  cross-mailbox dedup and contradiction machinery get exercised). Prefer `sent`/`sent_items`
  folders (highest signal, least list-noise).
- Target ≥ **10–15k messages** after cleaning. Pre-clean: drop empty bodies, strip exact
  duplicates *before* import (the corpus duplicates heavily across mailboxes; content-hash
  idempotency would catch them, but pre-cleaning saves free-tier budget), convert to
  .eml/mbox as `connect:email` expects.
- Record in §7: custodian list, message count, date span.

### 2.2 Structured slice
- Build `eval/run2/enron-employees.csv` from public Enron org datasets: `name, email, title,
  department` (+ ids if available). Even ~100–150 rows covering the chosen custodians' orbit
  is enough — the point is **cross-source identity + authoritative role facts**, not volume.
- `mapping.json`: Person nodes with `refs: { email: <emailColumn> }`; role/department as
  edges per the structured-adapter spec. Import via `npm run connect:structured`.
- **The multi-source identity proof rides on this**: the same person must arrive via email
  (Tier-1 From: anchor) and via CSV (Tier-1 email anchor) → one node; in-body name references
  (Tier-2 mentions) must converge on it.

### 2.3 Ground truth
- **Labeled-fact sample (G2)**: grows weekly during the run (§5.1) — no pre-work.
- **Answer key (G8)**: ≥ 50 questions written BEFORE looking at what the graph built (held
  out). Sources: documented Enron facts checkable against the corpus (who ran which desk,
  reporting lines, project ownership — e.g. EnronOnline, Dabhol) + questions whose answers
  changed over the corpus timespan (point-in-time `?at=` tests) + ~5 questions whose answer is
  NOT in the corpus (must refuse — the fabrication probe). Grade rubric: correct / defensible
  "don't know" / wrong / **fabricated (auto-fail G8)**.

---

## 3. Replay protocol

- **Order:** strictly chronological by message date, each doc with its true `document_date`
  (the bitemporal machinery must see history in order).
- **The replay driver** (small script, `scripts/replay-run2.ts` — to write at campaign start):
  reads the cleaned corpus, enqueues via the email connector path at a **paced drip**, persists
  a cursor (resumable after crash/restart — the durable inbox makes re-enqueue idempotent
  anyway), logs enqueue timestamps for the G9 latency measurement.
- **Pacing:** pick a drip rate the judge chain sustains at < 20% saturation — start ~1 real-day
  batch per wall-clock hour and tune against `lanes.judge` on `/metrics` in week 1. The G1
  clause is "≥ 4 weeks OR ≥ 10k messages"; **run ≥ 4 wall-clock weeks regardless**, because G7
  (convergence-over-weeks, I-3) is the thing no shorter run can prove.
- **Judge diet for the run:** `LATTICE_CAUSAL_ENABLED=false` (judge-hungry and itself
  unvalidated — out of scope), importance mode `hybrid` (default), everything else default.
  Record every deviation in §7.
- **Continuity:** daemon runs 24×7. Restarts are allowed (crash-safety is part of what's being
  validated) — log each in the weekly log. `npm run backup` weekly, before any manual action.

---

## 4. Daily + weekly operations

**Daily (~5 min):** `/alerts` (must be quiet; any alert → weekly log), `/metrics` (judge
saturation, queue depths, mention DLQ), `/resolve/queue` (Tier-3 depth — act on §5.3's cadence,
not ad hoc), eyeball `/graph` in the frontend.

**Weekly (~1–2 h, the labeling hour):** §5.1 fact labeling (50 edges), §5.3 identity audit,
§5.4 convergence snapshot, weekly log entry (§7.3 template), backup.

---

## 5. Measurement methods (gate by gate)

### 5.1 Extraction precision (G2)
Weekly: sample **50 random `:CONNECTION` edges committed that week** (uniform over edge types —
stratified), pull each edge's `source_refs` passage, label: `correct` (the source says this) /
`wrong` (it doesn't) / `distorted` (kernel true, qualifier wrong — counts as wrong). 4 weeks →
≥ 200 rows in `labeled-facts.csv` (`edge_id, type, claim, source_ref, label, note`).
**Precision = correct / total ≥ 0.90.**

### 5.2 Entity-reference recall (G3)
Once, mid-run: sample **30 messages** already processed; manually list the distinct entity
references a careful human reads in each; check which exist in the graph linked to that doc
(directly or via a resolved mention). **Recall = found / listed ≥ 0.85.** (Person, System,
Process, Policy references all count — note per-type recall too; it feeds the verdict.)

### 5.3 Identity (G4, G5, G6)
- **False merges (G4):** audit **every** Tier-2 `SAME_AS` merge (they're bounded by the worker
  budget) via its `:ResolveEvent`/`:HealEvent` + both sides' evidence, plus a 50-row random
  sample of Tier-1 remaps. False-merge rate ≤ 1% of merges.
- **Duplicates (G5):** week 4: sample 100 active entities weighted by degree; hunt each for a
  live duplicate (name search + embedding neighbors). Duplicate rate ≤ 5%.
- **Un-merge drill (G6):** pick one *correct* merge, revert it (`revertHeal`), verify both
  entities + edges + provenance restored, then re-let the system re-merge it. Record the
  before/after.
- **Tier-3 queue:** work `/resolve/queue` weekly with decisions recorded — the queue is part of
  the product being validated, not an inbox to ignore.

### 5.4 Healing convergence (G7)
Weekly snapshot (script or manual): open `:Contradiction` count, estimated dup count (the G5
probe, lighter weekly), heals by kind, revert rate (`/heal/stats`), **oscillation query**: any
pair with opposite-direction heals in the window (must be zero). Trend table lives in §7.3.
Convergence = the graph gets *cleaner* while ingestion continues, not merely no-worse.

### 5.5 Answers (G8)
Week 4+: run the 50-question key through `/ask` (mix `mode=auto`, some `?at=` point-in-time).
Grade per rubric. **Any fabricated claim = G8 fails** regardless of the percentage. Spot-check
every citation resolves to a real passage.

### 5.6 Ops (G9)
- **Freshness:** replay driver logs enqueue time; sample 50 docs/week: time-to-searchable
  (Qdrant hit) and time-to-committed (graph). p95 ≤ 5 min at the drip rate — and report the
  honest caveat that drip-rate freshness ≠ firehose freshness (that's I-1/P1).
- **Judge saturation:** `lanes.judge` 429/wait ratios, sustained < 20%; per-provider
  distribution from `lanes.judge.providers`.
- **Cost:** $0 by construction — still record token counts per lane (`/metrics`) so the run
  yields the **capacity model numbers** RUDOLFO_CEZE §11 Q8 wants (bytes/entity, bytes/edge,
  tokens/message → the first honest $/1k-messages projection for a funded deployment).

---

## 6. Abort / adjust protocol

- **Judge chain exhausted repeatedly** (fail-safe firing, healing paused): pause the drip,
  re-tier providers, resume. Wall-clock is the resource we spend, never correctness.
- **Graph damage from a run bug:** stop drip → `npm run restore` last weekly backup → fix on a
  branch → resume from the replay cursor. Log the incident; a mid-run code fix restarts the
  *week's* measurements, not the campaign (record the SHA change in §7).
- **Gate adjustment:** only by editing §0.1 in RUDOLFO_CEZE.md + this table, with reasoning,
  before the measurement it affects (invariant 17 — deliberately, never silently).

---

## 7. Run record (fill during the campaign)

### 7.1 Config snapshot (day 0)
| Item | Value |
|---|---|
| Git SHA / branch | ☐ |
| Corpus (custodians, msg count, date span) | ☐ |
| Structured rows | ☐ |
| `LATTICE_JUDGE_PROVIDERS` (+ floor scores) | ☐ |
| Drip rate | ☐ |
| Deviations from default config | ☐ |

### 7.2 Identity spine counters (weekly)
Tier-1 remaps · mentions minted/resolved/deferred · SAME_AS merges (confirmed/denied) ·
anchor conflicts · Tier-3 decisions. (All on `/metrics` `resolution` + `mentions`.)

### 7.3 Weekly log
`Week N — msgs ingested · graph size (nodes/edges) · precision sample score · open
contradictions · dup probe · revert rate · oscillations (must be 0) · judge saturation ·
incidents/restarts · notes.`

### 7.4 Gate scorecard + verdict
The §0 table, filled. Then the honest paragraph: what passed, what failed, what the corpus
could not prove (live-firehose economics, chat-style text), and what the next step is —
**freeze lifts** or **the named layer gets fixed and the failing gate re-runs.**

---

---

## 8. Week-0 shakedown record (2026-07-19 — COMPLETE, verdict: fixes work; four follow-ups)

A ~200-message end-to-end dry run, exactly per §"week-0 shakedown": **the smallest run that
exercises every layer**, done before the campaign so its failures cost an afternoon, not a week.

**Corpus:** first 200 chronological messages of `kaminski-v/sent` (Enron corpus; 199 imported,
1 skipped) + an 8-row employee CSV (`refs:{email}`; membership as `IS_SUBCOMPONENT_OF` —
deliberately NOT `RESPONSIBLE_FOR`, whose SINGLE_HOLDER trait would wrongly fire supersession
on shared membership). Structured imported first, emails second — so sender anchors had to
*join*, not create.

**Final state (unattended, $0):** 199/199 docs processed · 464 active nodes / 546 active edges ·
**97 audited heals** (18 dedup, 15 inference, 2 timeline supersessions, 7 integrity, 3 open
contradictions) · extraction 24 calls / **0 errors** (glm-5.2, ~2 s avg) · judge 506 calls /
~98% ok (all minimax) · mentions 427 resolved + 254 Tier-3-deferred · **zero hallucinations,
zero reverts, zero oscillation, zero alerts at completion**.

**What was proven:**
- **Cross-source identity fusion (the P0 point):** ONE `Vince Kaminski` node carrying the CSV's
  authoritative title fact *and* the email-derived facts; the sender anchor joined the
  CSV-created node (no duplicate minted); an early comms-label overwrite self-corrected via a
  later dedup merge; **Ludmilla Kaminski (spouse) correctly kept distinct** (false-merge guard).
- **Judge failover chain, live:** NVIDIA llama hung all day → chain served from minimax; on
  total exhaustion the fail-safe held (no mutation, no memo) and `/alerts` told the truth.
- **Graceful degradation:** with extraction 100% down (dead model), RAG indexing continued,
  docs parked durably, DLQ'd items were re-queueable, nothing corrupted across 5 daemon restarts.
- **Honesty:** asked who heads Research, the system *refused to guess* at 40% confidence — no
  fabrication anywhere all day (see the caveat in F1 below).

**Findings register (the follow-ups):**

| # | Finding | Action |
|---|---|---|
| F1 | **Judge reasoning-parse gap** — minimax under load returns empty `content` with text in `reasoning`; each failure burns ~5 requests in retries (major quota amplifier at ~650 req/session Ollama cap) AND degraded one answer (the head-of-research fact WAS in the graph; the wobbling judge lane kept retrieval/synthesis from surfacing it) | `fix/judge-reasoning-parse` — next PR (brief in `briefs/`) |
| F2 | **Silent provider drop**: a chain entry with an unset `apiKeyEnv` is dropped without a startup error → "serving from fallback 'null'" | same PR |
| F3 | **Free-tier model churn**: kimi-k2.6 *listed* but 404 on inference ("not found for account"); swapped to glm-5.2 (~2 s, clean JSON) via the new configurable thinking-kwarg shape | shipped (`fix/extraction-thinking-kwargs`); §1 day-0 probes broadened |
| F4 | **Tier-3 queue growth**: 254/~630 mentions deferred (~40%) — correctly conservative, unsustainable at campaign scale | decide `LATTICE_RESOLVE_DEFER_THRESHOLD` tuning vs batch-review UX before day 0 |
| F5 | `:ResolveEvent` count stayed 0 despite real anchor-reuse resolutions | verify audit intent (low) |
| F6 | 60 s LLM timeout starves slow free-tier models | `LATTICE_LLM_TIMEOUT_MS=240000` for runs |

**Config that survived the day (the $0 shakedown profile):** extraction `z-ai/glm-5.2` +
`LATTICE_EXTRACTION_THINKING_KWARGS={"enable_thinking":false,"clear_thinking":true}` · judge
chain minimax-first (llama re-enters when its endpoint recovers) · `LATTICE_LLM_TIMEOUT_MS=240000`.

**Precondition deltas:** backup was taken pre-wipe (restore drill still owed); day-0 probes
broadened to all lanes; judge *request budget* (not RPM) added as a precondition; F1 must land
before the campaign (quota economics depend on it).

---

*Runbook drafted 2026-07-12, before the campaign; §8 shakedown recorded 2026-07-19. The gates
were declared before the corpus was touched; if you are reading a filled-in version, the
discipline held (or the deviations are logged in §6/§7).*
