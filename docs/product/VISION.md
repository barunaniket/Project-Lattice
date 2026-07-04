# Project Lattice — Vision

> **The one-line version:** every company already has a brain — it's just scattered across Slack
> threads, wikis, tickets, spreadsheets, and people's heads, and it's *always slightly wrong*.
> Lattice is that brain made **single, current, and self-correcting** — a living memory a company can
> **ask, be advised by, and act through.**

This document is the *why* and the *where it's going*. For *what's built and how to run it*, see
[`README.md`](../../README.md); for the engineering map, see [`CLAUDE.md`](../../CLAUDE.md).

---

## 1. The problem

Organizational knowledge has three failure modes, and every existing tool only fixes one:

1. **It's scattered.** The answer to "who owns billing and what depends on it?" is spread across a
   Slack decision, a Notion SOP, a CRM record, and one engineer's memory. *Search* finds documents;
   it does not assemble an answer across them.
2. **It's stale.** The wiki says Priya owns billing; she handed it to Sam three weeks ago in a thread
   nobody updated the wiki from. Every knowledge base rots the moment reality moves, and **a confident
   wrong answer is worse than no answer** — people act on it.
3. **It's inert.** Even a perfect, current knowledge base only *tells you facts*. It can't tell you
   *how the company actually operates* ("a refund over $10k loops in the account manager first") and it
   certainly can't *do the thing*.

RAG/search tools attack (1). Nothing on the market seriously attacks (2) — **keeping the picture
correct over time, automatically** — and that is the hard, defensible problem. Lattice is built
around it.

---

## 2. The thesis (the moat)

> **The differentiated value is not retrieval. It's a knowledge store that **corrects itself**,
> **knows its own confidence**, and **knows how the company operates** — so an agent can safely act on
> it.**

Three properties, in order of how hard they are to copy:

- **Self-correcting.** The graph continuously retires superseded facts, merges duplicates, resolves
  ownership transfers, reconciles contradictions, and derives new facts — **every change atomic,
  audited, reversible, and confirmed by an LLM judge before it happens.** This is the part competitors
  can't bolt on later; it's an architecture, not a feature.
- **Confidence-aware.** Every fact carries **provenance** (where it came from), **corroboration** (how
  many independent sources agree), and a **trust score** — so an official SOP outranks a chat guess
  ("best-source-wins"), and an agent knows when it is safe to *act* vs. when it must *defer to a human*.
- **Operationally literate.** Beyond facts ("Sam owns billing"), Lattice learns **procedures** ("how a
  $15k refund actually gets done here") — mined from real behavior, confirmed by a human, and resolved
  against the *live* graph at execution time.

Much of the rest has since landed in v1 — import connectors (Slack/Notion/email), a query UI ("Ask the
brain"), and access-control (bearer-token RBAC + fact-level visibility). Licensing, multi-tenancy, and
live OAuth/IMAP sync remain ahead. The brain that stays right on its own was the thing worth building
first, and it's the thing that's built — though whether it stays right *on real company data at volume*
is still unproven (see §6).

---

## 3. What Lattice is — three layers

Lattice is a single 24×7 self-healing **hybrid GraphRAG** system, built as three layers on one another.

### Layer 1 — The memory core (the "brain" + RAG)
- **Brain** — a bitemporal knowledge **graph** (Memgraph) of entities and relationships that
  **self-heals**: timeline supersession, dedup, redundancy collapse, integrity repair, contradiction
  resolution, and reasoning/inference. Edges are bitemporal (`valid_from`/`valid_to`/`doc_ts`); healing
  *retires* facts (sets `valid_to`), never deletes — so history is preserved and every change reverts.
- **RAG** — a vector store (Qdrant) keeping the *full text* searchable at scale.
- **Provenance + confidence** attached to every fact at commit time.

> **Brain vs. RAG.** RAG answers *"where was this said?"* (verbatim recall). The brain answers *"who
> owns what, what's connected, and what's **currently** true"* (relationships, multi-hop, supersession).
> Together that's **GraphRAG** — and the self-healing is what keeps the graph half honest.

### Layer 2 — The reasoning layer
- **Answer** (`/ask`) — cited, confidence-scored, *retired-aware* answers (uses the current owner, not
  the stale one), with multi-hop reasoning and global sensemaking ("what's the overall state of X?").
- **Insights advisor** (`/insights`) — proactively surfaces risks, conflicts, and gaps (single points
  of failure, unowned systems, contradictions). Read-only; it *proposes*.
- **Self-improvement loops** — learns from human corrections (reverts), teaches its own extractor
  canonical aliases, grows its own importance keywords, and proposes new self-healing detectors for
  review. The system improves the system.

### Layer 3 — The skills + action layer (the north star)
- **Skills** (`/howto`) — *executable* company procedures, mined from messages, **confirmed by a
  human**, and **resolved against the live graph** at execution time ("the account manager" → who that
  is, right now). This is what turns a knowledge base into an **operating system for the company.**
- **Agents** — produce real deliverables grounded in the brain: PDF / Word / Excel / PowerPoint, email
  drafts, read-only SQL answers — each with its own episodic memory so it improves over time.

---

## 4. The non-negotiable discipline

Because Lattice **mutates a company's memory automatically**, it lives or dies on trust. Every part of
the system obeys the same rules:

1. **Never mutate on a heuristic alone.** A cheap detector only ever produces *candidates*; an LLM
   judge must confirm the semantics before any change.
2. **Fail safe.** On uncertainty or an unreachable judge, do **nothing** — never guess into the graph.
3. **Atomic · audited · reversible.** Every change is one transaction, writes a `:HealEvent` audit, and
   can be reverted. Settled verdicts are memoized (with TTLs, so a wrong verdict self-corrects).
4. **The system proposes, a human approves** — for anything that changes *behavior* (new detector
   patterns, threshold changes, learned aliases/keywords, confirmed procedures).

This discipline is why a self-correcting brain is *safe* rather than terrifying.

---

## 5. How it's sold — the commercial vision

Lattice is delivered as an **on-prem, licensed appliance** — the company's data never leaves their
premises.

- **Licensed, term-based.** Bought for 3 / 6 / 12 / 24 months; set up white-glove on the customer's
  own GPU server.
- **Runs on the customer's AI server.** A high-powered GPU box runs the LLM lanes locally and serves
  many concurrent users — so all three model lanes (extraction, judge, embedding) run on-prem via
  Ollama, with **no rate limits and no data egress.**
- **Lifecycle:** **Configure** (localhost admin console: sources, model lane, thresholds) →
  **Bootstrap** (~3–5 days ingesting the company's history until the knowledge base is "warm") →
  **Operate** (24×7 ingest, self-heal, answer, advise, execute).
- **Tamper protection.** A license key bounds the term; a guardian daemon verifies platform integrity
  and locks down on tampering — protecting both the IP and the customer's data boundary.

*(The productization pieces — source connectors, permissions/multi-tenancy, the license guardian, the
config UI, multi-user LLM serving — are the commercial roadmap; see [`ROADMAP.md`](../roadmap/ROADMAP.md).)*

---

## 6. The long arc

| Stage | What it means | Status |
|---|---|---|
| **Brain that stays right** | Self-healing bitemporal graph + RAG, provenance/confidence, judge discipline | **Built & verified** |
| **Brain that reasons** | Multi-hop answers, sensemaking, inference, belief revision, contradiction healing | **Built & verified** |
| **Brain that advises** | Insights advisor surfacing risks/gaps; self-improvement loops | **Built** |
| **Brain that operates** | Skills layer — executable, human-confirmed procedures over the live graph | **MVP built** |
| **Brain with senses** | Real connectors (Slack/Gmail/CRM/structured/external) replacing CLI ingest | **Slack + Notion + email import shipped; live OAuth/IMAP + CRM/structured planned** |
| **Brain you can trust as infra** | Persistence, scale proof, sustained soak, dependency resilience, permissions | **Persistence ✅, permissions v1 ✅, backup/restore ✅, CI ✅; scale proof + real-data soak still open** |
| **Brain as a product** | License guardian, config console, multi-user on-prem serving | **Config console ✅; license guardian + multi-user serving planned** |

The honest summary: **the hard, differentiated core is built and verified on synthetic/test datasets —
but it has never run on real company data at volume.** Extraction accuracy on messy real text, whether
healing converges or drifts over weeks, and whether the LLM lanes keep up and cost-justify a real
firehose are the three unproven questions that decide whether this is a company brain or a very good
demo. Much of the *productization* around it (connectors, query UI, permissions v1, admin) has shipped;
the reasoning engine is ahead of the infrastructure that has to carry it; the job now is to
make the foundation worthy of the brain sitting on top of it.

---

## 7. What success looks like

A new hire's first week, with Lattice deployed:

> *"Who actually approves a vendor contract over $50k, and has anything changed about that recently?"*
> — and Lattice answers with the **current** approver (not the one who left in March), **cites** the
> message and the SOP it came from, flags that **two sources disagree** and which it trusts more, and
> offers to **run the procedure** — draft the approval request, loop in the right person by name, and
> attach the brief — because it knows not just the fact, but **how the company operates.**

That is the product: not a smarter search box, but a colleague that never forgets, never goes stale,
and knows how things actually get done.
