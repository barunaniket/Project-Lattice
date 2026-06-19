# Project Lattice — Self-Improvement Roadmap

Work planned for the next few days. The theme: **the system already emits signals about its own
performance (heal audits, reverts, judge verdicts, borderline gate calls) — self-improvement means
closing those loops instead of throwing the signal away.**

## Guiding principle (non-negotiable)
**The system PROPOSES, a human APPROVES** — for anything that changes behavior (new detector
patterns, threshold changes, new aliases, new keywords). A self-healing system *mutates the data*, so
a bad auto-learned rule could quietly corrupt the graph. Every improvement flows through the same
**atomic / audited / reversible** discipline as the healers themselves.

---

## 1. Learn from reverts — the correction loop  *(highest leverage)*
**Signal:** every heal is audited (`:HealEvent`) and reversible (`revertHeal`). A human **revert** is
the system admitting "I got this one wrong."

**Feed it back:**
- Permanently memo the reverted pair as "do not touch" (so the mistake never repeats), **and**
- Collect reverted cases as **few-shot "past mistakes to avoid"** injected into the judge prompts
  (`judgeDuplicate` / `judgeSupersession` / `judgeRedundantRelation`).

**Improves:** the judge stops repeating its own errors.
**Touches:** `heal-audit.ts` (capture revert reason), `llm.ts` (judge prompts), a small revert-feedback
store (`:RevertLesson` nodes).

---

## 2. Heal → extraction feedback — alias learning  *(makes less mess at the source)*
**Signal:** every confirmed **dedup merge** teaches a canonical alias (e.g. `IDP → identity_platform`,
`Auth Gw → auth_gateway`).

**Feed it back:** maintain a learned **alias table** and inject it into the **extraction** prompt, so
future extractions reuse the canonical ID from the start.

**Improves:** fewer duplicates *created* → less healing needed → the graph gets cleaner at the source,
not just patched after.
**Touches:** `healers/dedup.ts` (record alias on merge), `extractor.ts` (inject aliases into the entity
reference list), an alias store (`:EntityAlias` nodes).

---

## 4. Self-growing importance keywords — cheaper gate over time
**Signal:** the hybrid importance gate escalates "borderline, no-keyword" messages to the LLM. When the
LLM returns *important*, the message contained a durable-fact signal our keyword list missed.

**Feed it back:** mine the new signal word(s) from those messages and add them to the keyword list
(after a frequency threshold + review).

**Improves:** the cheap heuristic gets smarter; the expensive LLM gate is called **less** over time.
**Touches:** `rag/importance.ts` (mine + persist learned keywords), a learned-keyword store.

---

## 5. Daily pattern auditor — the checklist grows itself  *(detector coverage expands over time)*
**Problem it solves:** the healer's ceiling is its **fixed detector set** (timeline / dedup / redundancy
/ integrity). A genuinely *new kind* of inconsistency is invisible because no detector flags it as a
candidate — exactly like ownership-transfer was, until we added that shape by hand.

**Mechanism:** once per day, an LLM **samples the graph** looking for *uncategorized* weirdness —
contradictions, impossible relationships, structural anomalies that match none of the existing
detectors — and **proposes new detector patterns** (described as Cypher shape + rationale) into a
review queue.

**Improves:** the "checklist" of mess-types the healer can catch **grows itself** instead of waiting for
us to discover gaps manually.
**Human-in-the-loop:** proposals are reviewed and, if good, codified into a real detector in
`healers/`. Never auto-added (a bad auto-detector could mass-mutate the graph).
**Touches:** new `healers/auditor.ts`, a daily-cadence daemon loop (`LATTICE_AUDIT_INTERVAL_MS` ~24h),
a `:ProposedPattern` review queue surfaced in `/metrics` or the frontend.

---

## Suggested build order
1. **#1 (learn from reverts)** + **#2 (alias → extraction)** — together they form a true closed loop:
   the healer fixes messes *and* teaches the extractor to stop making them. Highest impact, mostly
   reuses existing infra.
2. **#4 (self-growing keywords)** — small, self-contained efficiency win.
3. **#5 (daily pattern auditor)** — the biggest new capability; grows the detector checklist over time.

## Also queued (from earlier discussion, not in this doc's scope)
- RAG **neighbor-expansion retrieval** ("search small, read big") so smaller chunks never return a
  severed fact — pairs with the `chunkChars=800` change already landed.
