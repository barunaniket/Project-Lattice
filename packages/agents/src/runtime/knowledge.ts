/** Shared knowledge helpers used by all agents: load a skill, and format brain retrieval for prompts. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RetrievalResult, AgentRunMemory } from "@lattice/core";

/** Load a skill's instructions from `<skillDir>/skill.md`. */
export function loadSkill(skillDir: string): string {
  const file = join(skillDir, "skill.md");
  if (!existsSync(file)) throw new Error(`skill not found at: ${file}`);
  return readFileSync(file, "utf8");
}

const pct = (c: number | undefined): string => (c == null ? "" : ` ~${Math.round(c * 100)}%`);

/** Render the brain's retrieval result into prompt context, carrying provenance + confidence. */
export function formatKnowledge(k: RetrievalResult): string {
  const passages = k.passages
    .map((p, i) => `[${i + 1}] (${p.sourceClass ?? "?"} · ${p.sourceRef ?? p.docId}${pct(p.confidence)}) ${p.text}`)
    .join("\n\n");
  const entities = k.context.entities
    .map((e) => `- ${e.label} (${e.type}, conf${pct(e.confidence)}${e.corroboration > 1 ? `, ${e.corroboration} sources` : ""})`)
    .join("\n");
  const rels = k.context.relationships
    .map((r) => `- ${r.source} -[${r.type}]-> ${r.target}${r.active ? "" : " (retired)"}${pct(r.confidence)}`)
    .join("\n");
  return [
    `PASSAGES (RAG):\n${passages || "(none)"}`,
    `BRAIN ENTITIES:\n${entities || "(none)"}`,
    `BRAIN RELATIONSHIPS:\n${rels || "(none)"}`,
  ].join("\n\n");
}

/**
 * Render this agent's relevant past runs (its own episodic memory) into prompt context: successes to
 * lean on, and an explicit "avoid" list of past failures so the agent doesn't repeat them. Returns ""
 * when there's nothing worth showing, so callers can splice it in unconditionally.
 */
export function formatRecall(recall: AgentRunMemory[] | undefined): string {
  if (!recall?.length) return "";
  const wins = recall.filter((r) => r.status === "ok");
  const fails = recall.filter((r) => r.status === "failed");
  // Action boundaries (agent-memory step 3): conditions/cautions attached to a memory travel with it
  // into the prompt, so the agent knows when acting on a past run is (un)safe.
  const bounds = (r: AgentRunMemory): string =>
    (r.safeToActWhen ? `\n    ⚠ safe to act only when: ${r.safeToActWhen}` : "") +
    (r.avoid ? `\n    ⚠ avoid: ${r.avoid}` : "");
  const winLines = wins
    .map(
      (r) =>
        `- "${r.request}"${r.detail ? `\n    → ${r.detail}` : ""}${r.attempts && r.attempts > 1 ? ` (took ${r.attempts} attempts)` : ""}${bounds(r)}`
    )
    .join("\n");
  const failLines = fails
    .map((r) => `- "${r.request}" → ${(r.error ?? "failed").split("\n")[0]}${bounds(r)}`)
    .join("\n");
  return [
    "=== YOUR PAST RUNS ON SIMILAR TASKS (your own memory) ===",
    wins.length ? `Previously handled successfully:\n${winLines}` : "",
    fails.length ? `AVOID repeating these past failures:\n${failLines}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
