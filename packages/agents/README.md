# @lattice/agents — the intelligence layer

Small, single-purpose **agents** that sit on top of the company brain. An agent takes a request,
pulls the relevant knowledge from the brain (graph + RAG), reasons with an LLM, and produces an
outcome (an answer, a document, a proposal…).

## The one rule (keeps the codebase clean)

**Dependency is one-way: `agents → core`, never the reverse.**
- `@lattice/core` (the brain/daemon) imports nothing from `@lattice/agents`.
- Agents consume the brain **only through its public surface** (`@lattice/core`'s barrel — e.g.
  `retrieve`, `config`), never by reaching into core internals.

This is what lets the brain stay self-contained and every agent stay a small, swappable unit.

## Layout

```
src/
  runtime/        shared scaffolding every agent reuses
    agent.ts        the Agent interface (name, description, run)
    llm.ts          a single-shot LLM completion helper (reuses core's config)
  pdf/            the PDF agent (the first one)
    pdf-agent.ts    orchestrates: skill + brain knowledge -> LLM writes code -> builder -> PDF
    pdf-builder.ts  the "PDF creator tool" (pluggable; wired once the skill defines the approach)
    skill/          drop the PDF skill markdown here (skill.md) — the agent's how-to
  index.ts        package barrel
```

## Adding an agent

1. Create `src/<name>/<name>-agent.ts` implementing the `Agent` interface from `runtime/agent.ts`.
2. Pull knowledge via `retrieve(...)` from `@lattice/core`; reason via `complete(...)` from `runtime/llm.ts`.
3. Export it from `src/index.ts`. Keep it small and single-purpose.
