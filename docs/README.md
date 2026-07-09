# Project Lattice — Documentation

The full documentation set, grouped by purpose. Start with whichever matches what you need; each doc
links onward to the others.

> **Root-level docs:** [`../README.md`](../README.md) (what it is + how to run it) and
> [`../CLAUDE.md`](../CLAUDE.md) (the engineering map — architecture, invariants, gotchas, commands) live
> at the repository root by convention. Everything else lives here.

## Product
| Doc | What it's for |
|---|---|
| [product/VISION.md](product/VISION.md) | The product vision — the *why*, the moat, the three layers, the commercial model, the long arc. |

## Architecture
| Doc | What it's for |
|---|---|
| [architecture/ARCHITECTURE.md](architecture/ARCHITECTURE.md) | How the platform *actually works* end-to-end — data flow, the two ingestion paths, model lanes, the self-healing engine, the reasoning layer, the control plane, agents, durability. |
| [architecture/CORE_INFRASTRUCTURE_ASSESSMENT.md](architecture/CORE_INFRASTRUCTURE_ASSESSMENT.md) | Honest, no-hype evaluation of the core infrastructure — what's solid, the gaps, the 1–10 scorecard, and the priority order. |
| [architecture/CHARLES_MINSKY.md](architecture/CHARLES_MINSKY.md) | The next-generation cognitive stratum: six mechanisms layered on the current architecture. **One (dynamic salience) has shipped; the other five (frames, competitive hypotheses, dreaming, metamemory, knowledge speciation) remain proposed.** Gated on scale + real-data validation; the blueprint for after the foundation is proven. |

## Roadmap
| Doc | What it's for |
|---|---|
| [roadmap/ROADMAP.md](roadmap/ROADMAP.md) | The 8.5→9.5 roadmap: Tier-1/2 reasoning capabilities and the product tier (connectors, permissions, query UI, admin, executable procedures). Shipped foundation collapsed into §0. |
| [roadmap/OPEN_ISSUES.md](roadmap/OPEN_ISSUES.md) | **Start here if you're picking up the work.** Open issues, risks, and the real-data validation playbook — a developer/agent-facing register (symptom → code location → measurement → fix → acceptance), led by the #1 unproven risk: the system has never run on real company data at volume. |
| [roadmap/REALDATA_VALIDATION.md](roadmap/REALDATA_VALIDATION.md) | Record of the **first real-data validation run** (15 real oss-security threads, 2026-07-05): extraction accuracy, healing convergence, the answer scorecard (effectively 10/11, zero hallucinations), and the **judge-lane throughput bottleneck — I-1 now *measured*, not suspected**. |
| [roadmap/EFFICIENCY_REVIEW.md](roadmap/EFFICIENCY_REVIEW.md) | The engine-efficiency review packet — throughput, the model lanes, and the per-lane throttle work. |

## Subsystems
| Doc | What it's for |
|---|---|
| [subsystems/HEALER_IMPROVEMENTS.md](subsystems/HEALER_IMPROVEMENTS.md) | The self-healing layer's optimization log + the heal-quality eval (`npm run eval:heal`, suites A–D) and scorecard. |
| [subsystems/SCALE.md](subsystems/SCALE.md) | The scale-proofing workstream — the free scale harness (`npm run scale`), measured findings (the dedup O(n²) wall), and the fixes. |
| [subsystems/TIER1_REASONING.md](subsystems/TIER1_REASONING.md) | The Tier-1 reasoning layer (causal / temporal / uncertainty / explainability): build record, test plan, and an honest "works-now vs latent vs unproven" assessment. |

---

> The `skill.md` files under `packages/*/src/**/skill/` are **runtime prompts** the agents load, not human
> documentation — don't read them as docs. The agent layer's own contract is in
> [`../packages/agents/README.md`](../packages/agents/README.md).
