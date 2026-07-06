# Real-Data Validation Report — oss-security (openwall)

> **What this is:** the record of the **first time Project Lattice was run on real data it did not author** —
> executing the [OPEN_ISSUES §1](OPEN_ISSUES.md) validation playbook end-to-end on a public corpus, on the
> free (all-NVIDIA + Mistral, $0) profile.
> **Run date:** 2026-07-05. **Corpus:** 15 real threads from the [oss-security](https://www.openwall.com/lists/oss-security/) mailing list (June 2025).
> **Bottom line:** the core engine works on real, messy, *off-domain* data — accurate extraction, honestly-grounded
> answers (**effectively 10/11**, zero hallucinations), converging self-healing. The one real limit is
> **judge-lane throughput on the free tier** ([I-1](OPEN_ISSUES.md#i-1-llm-throughputcost-ceiling--possibly-a-design-level-constraint)), now **measured** rather than suspected.

---

## 1. Why this run mattered

Until now every test used **synthetic data we wrote ourselves** — i.e. grading our own homework. [OPEN_ISSUES §0](OPEN_ISSUES.md)
is blunt that this is the #1 unproven risk. This run is the first honest answer to *"does it work on real chatter?"*

**Why oss-security:** real email threads (typos, quoted replies, cross-posts), **external ground truth** (CVEs are
checkable against NVD), and natural healer fuel (aliased packages, disputes, "the earlier fix is wrong" supersessions).
**Caveat, stated up front:** it is *off-domain* for Lattice's org-knowledge ontology (Person `OWNS` System, Decision
`SUPERSEDES` Decision). Security-vuln facts (CVE `AFFECTS` package, `FIXED_IN` version) map imperfectly — so this is a
**strong test of the pipeline's robustness and grounding**, and a **fair-but-imperfect test of org-fact accuracy**.

## 2. What we ran

| | |
|---|---|
| **Corpus** | 15 messages, openwall oss-security 2025/06 (2–3 June). Threads: Roundcube Post-Auth RCE · Perl `CVE-2025-40909` (working-dir race) · Linux HFS+ / `CVE-2025-0927` exploit · apport/systemd-coredump info-disclosure · Apache Pekko `CVE-2025-46548` · Samba `CVE-2025-0620`. |
| **Path** | Bulk backfill (`cli-backfill`) → chunk + embed → flag fact-chunks → `:BrainTask` → daemon `brain-drain` extraction. |
| **Profile** | Free: extraction **NVIDIA** (kimi-k2.6, 2-key failover) · judge **NVIDIA** (llama-3.1-70b) · embeddings **Mistral** (batched). Extraction paced 3 s, judge 2.5 s. Cost **$0**. |
| **Scoring** | 11 known-answer questions (versions/credits/severities checkable vs NVD, plus a disagreement probe and a deliberate *not-in-corpus* question). Scored via `GET /ask` on the live daemon. For the scoring phase the daemon was restarted with a **quieted-heal / widened-judge overlay** so `/ask` (which synthesizes on the judge lane) measured *answer quality*, not the rate limit. |

## 3. Results

### 3.1 Extraction — strong
15 docs → **57 chunks → 42 flagged → 127 nodes / 262 edges**. It pulled accurate multi-entity facts from hard threads,
e.g. the HFS+ thread: `Attila Szász —RESPONSIBLE_FOR→ CVE-2025-0927`, `kernel security team —INTERVENTION(rejected)→ CVE`,
Ubuntu backport fixes across six kernel versions, the `CAP_SYS_ADMIN` mount condition, and the UEFI Secure Boot bypass.
Ontology mapped the off-domain content sensibly (packages→`System`, researchers→`Person`, CVEs→`Condition`) instead of dropping it.

### 3.2 Self-healing — converged, even while throttled
Confirmed firing on real content: **redundancy** edge-collapse, a **timeline supersession retirement**
(`dup_approach` → `Directory Stream` — literally the Perl-thread fix disagreement), a **reasoner** inference, and
**argumentation** — **7 open `:Contradiction`s** materialized (real ones like *Kernel Security Team ↔ CVE-2025-0927 [rejected]*
and *Alzeyyat ↔ Disclosure Policy [violated]*). The hardened fail-safe (`429 → no mutation → no memo → re-judge next cycle`)
is exactly what let healing keep converging under the throttle instead of settling on a wrong verdict.

### 3.3 Answer scorecard — effectively 10/11, zero hallucinations

| # | Question | Result |
|---|---|---|
| 1 | Samba version fixing CVE-2025-0620 | ✅ **4.21.6** |
| 2 | The Samba CVE-2025-0620 problem | ✅ full, accurate (group membership on SMB re-auth) |
| 3 | Pekko version fixing CVE-2025-46548 | ⚠️→✅ blanked in batch; **correct ("1.1.1") on re-ask** — transient empty-synthesis under 429 |
| 4 | Who found CVE-2025-46548 | ✅ **Per-Ivar Bakke of GE Vernova** |
| 5 | Severity of CVE-2025-46548 | ✅ **moderate** |
| 6 | Roundcube fix versions | ✅ **1.6.11 and 1.5.10** |
| 7 | Roundcube vuln type | ✅ RCE via PHP Object Deserialization *(guard false-positive, see 4.2)* |
| 8 | Roundcube reporter | ✅ **firs0v** — correctly *not* the email's poster (Hanno Böck) |
| 9 | What CVE-2025-40909 is about | ❌ "I don't have that information" — defensible decline (description thin in a reply-heavy sample) |
| 10 | Disagreement on the Perl fix | ✅ named **Florian Weimer**, quoted `fdopendir(dup(my_dirfd(dp)))` |
| 11 | CVSS score of CVE-2025-0620 *(not in corpus)* | ✅ **"I don't have that information"** — refused to invent a number |

**9/11 auto-pass; effectively 10/11 correct.** Every *stated* fact was correct and NVD-checkable. **No hallucinations.**
The grounding tests (#8 reporter-vs-poster, #11 invented-score) — exactly the failure modes we hardened against — held.

### 3.4 Throughput — the real limit ([I-1](OPEN_ISSUES.md#i-1-llm-throughputcost-ceiling--possibly-a-design-level-constraint)), now measured
- **Extraction: robust.** 0 sustained rate-limits — the 2-key failover + 3 s pacing holds it under NVIDIA's cap.
- **Judge lane: saturates.** It shares the NVIDIA account on a **single key with no failover**, so during the ingest+heal
  burst it ran **~50–58 % rate-limited**. The account then **globally throttled after ~20 min of sustained load** — even
  the 11 `/ask` calls alone saw 429s once saturated (retries still delivered correct answers).
- **Verdict:** the free tier is a *tiny-burst* configuration, not a throughput test. This is a **deployment constraint**
  (needs a dedicated/local judge lane or a paid tier), **not a code bug**.

## 4. Findings

### 4.1 The hybrid design earned its keep
The graph half was stressed by the domain mismatch — vuln facts got shoehorned into catch-all edge types (`HAS_RULE`,
`TRIGGERS`), and contradiction *precision* dipped (some noise, e.g. "CVE ↔ CVE"). But **RAG carried factual retrieval**,
so answers stayed accurate even where the graph was imprecise. This validates the RAG-plus-graph split under an off-domain ontology.

### 4.2 Two bugs this run surfaced (to fix)
1. **Grounding-guard false-positive on acronym expansion.** The answer expanded "RCE" (in the source) to "Remote Code
   Execution"; the guard flagged `Remote/Code/Execution` as *ungrounded* and cut confidence to 20 %. The guard should
   tolerate a standard expansion when the acronym itself is present. *(A real bug in the hardening shipped in
   [OPEN_ISSUES §7](OPEN_ISSUES.md#7-correctness-hardening-audit-2026-07-05-branch-featengine-hardening) — good that the run caught it.)*
2. **Empty-synthesis under 429 should retry-on-empty.** The Pekko blank (#3) had its passage retrieved; a `chatComplete`
   returning empty should retry rather than fall through to the "could not generate" message.

### 4.3 Confidence calibration is not trustworthy yet
Confidence read **uniformly low (20–40 %)** even on correct answers. Consistent with the synthetic run — the
source-authority + calibration curve reads correct answers as low-confidence. It needs real outcome data (reverts /
settled heals over days) to warm up. The *answers* are good; the *confidence number* is not yet a reliable signal.

## 5. Feature coverage (honest map)

This run exercised the **core spine + safety machinery** — not "almost everything."

- **✅ Exercised on real data:** bulk ingest · RAG retrieval + citations · entity linking · extraction · ontology
  learning (§2.1, stress-tested) · healing (redundancy, timeline supersession, reasoner, argumentation) · answer layer
  (local + relational) · grounding guard · throttle + per-lane 429 handling · fail-safe on judge error · durable
  inboxes + restart recovery · API token-seal · metrics/lanes/cost.
- **🟡 Ran but not verified:** node **dedup** merging (attempted; judge 429s likely blocked many merges) · constraints /
  cardinality · salience · decay · knowledge report (tiny data → mostly zeros).
- **❌ Not tested at all:** the **daily-stream** ingest path · **causal** analysis · **communities / global-mode** answers
  · the **skills / executor** layer (procedures, WAIT, outbound — the "moat," zero coverage) · **temporal** point-in-time
  (`?at=`, `/timeline`, `/decay`) · **D2 org-intelligence** (`/expertise`, silos, velocity, info-flow) · **fact-level
  access rules** (`:VisibilityRule` — only the bearer-token seal was tested) · **explainability** (`/explain`) · the
  calibration closed-loop · backup/restore · the Slack/Notion connectors · the frontend canvas.

A follow-up pass should target the untested layers (especially the executor moat and global/temporal queries).

## 6. How to reproduce

The harness + data live on the `test/free-validation` branch (`validation/`). In brief:
1. `docker compose up -d` (Memgraph + Qdrant); append `validation/free-nvidia.env` to `.env`.
2. `npm run reset` → start the daemon → `npm run backfill -- <dir-of-.txt>` (any real `.txt`/`.md` corpus).
3. Watch `GET /metrics` (`lanes`) for 429s; let extraction drain and healing settle.
4. Score via `GET /ask?q=…` against a hand-built known-answer key.
   *(For a clean answer-accuracy read, widen `LATTICE_JUDGE_MIN_INTERVAL_MS` and raise `LATTICE_HEAL_INTERVAL_MS` during
   scoring so `/ask` synthesis isn't starved by healing on the shared judge lane.)*

## 7. Verdict & next steps

**The engine works on real, messy, off-domain data** — accurate extraction, honestly-grounded answers, converging
self-healing, and the hardened fail-safes behaving as designed under genuine rate-limit pressure. That is the part that
had to work first, and it did.

**Open, in priority order:**
1. **Throughput / I-1** — the one deployment blocker: give the judge its own lane (local Ollama, a second provider, or a
   paid tier) so healing + `/ask` aren't starved. This is now a *measured* requirement.
2. **Fix the two bugs** in §4.2 (grounding-guard acronym false-positive; empty-synthesis retry).
3. **Confidence calibration** (§4.3) — needs real outcomes over time.
4. **Cover the untested features** (§5) in a second targeted pass — especially the executor moat and global/temporal.
