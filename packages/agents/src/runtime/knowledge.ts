/** Shared knowledge helpers used by all agents: load a skill, and format brain retrieval for prompts. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RetrievalResult } from "@lattice/core";

/** Load a skill's instructions from `<skillDir>/skill.md`. */
export function loadSkill(skillDir: string): string {
  const file = join(skillDir, "skill.md");
  if (!existsSync(file)) throw new Error(`skill not found at: ${file}`);
  return readFileSync(file, "utf8");
}

/** Render the brain's retrieval result into prompt context, carrying provenance for citations. */
export function formatKnowledge(k: RetrievalResult): string {
  const passages = k.passages
    .map((p, i) => `[${i + 1}] (${p.sourceClass ?? "?"} · ${p.sourceRef ?? p.docId}) ${p.text}`)
    .join("\n\n");
  const entities = k.context.entities.map((e) => `- ${e.label} (${e.type})`).join("\n");
  const rels = k.context.relationships
    .map((r) => `- ${r.source} -[${r.type}]-> ${r.target}${r.active ? "" : " (retired)"}`)
    .join("\n");
  return [
    `PASSAGES (RAG):\n${passages || "(none)"}`,
    `BRAIN ENTITIES:\n${entities || "(none)"}`,
    `BRAIN RELATIONSHIPS:\n${rels || "(none)"}`,
  ].join("\n\n");
}
