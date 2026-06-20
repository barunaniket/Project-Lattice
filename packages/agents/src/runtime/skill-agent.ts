/**
 * Generic skill-driven code-generation agent. The shared shape of every document agent:
 *   load skill (how) -> gather brain knowledge (what) -> LLM writes the code -> builder runs it,
 *   with a self-repair loop (feed build errors back to the LLM and retry).
 *
 * A concrete agent (pdf, docx, …) is just `createSkillAgent({ skillDir, artifact, defaultOut, builder })`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { retrieve, type RetrievalResult } from "@lattice/core";
import { Agent, AgentContext, AgentResult } from "./agent.js";
import { complete } from "./llm.js";
import { ScriptBuilder } from "./script-builder.js";

export interface SkillAgentOptions {
  name: string;
  description: string;
  /** Absolute path to the directory holding skill.md. */
  skillDir: string;
  /** What the generated code produces, e.g. "a PDF document (Node + pdfkit)". */
  artifact: string;
  /** Default output path when ctx.outPath is not given. */
  defaultOut: string;
  /** Tool that executes the generated code to produce the artifact. */
  builder: ScriptBuilder;
  /** Generation attempts including the initial one (default 3). */
  maxAttempts?: number;
}

function loadSkill(skillDir: string): string {
  const file = join(skillDir, "skill.md");
  if (!existsSync(file)) throw new Error(`skill not found at: ${file}`);
  return readFileSync(file, "utf8");
}

/** Render the brain's retrieval result into prompt context, carrying provenance for citations. */
function formatKnowledge(k: RetrievalResult): string {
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

function stripCodeFences(s: string): string {
  return s.replace(/^```[a-zA-Z0-9_-]*\n?/, "").replace(/```\s*$/, "").trim();
}

export function createSkillAgent(opts: SkillAgentOptions): Agent {
  const maxAttempts = opts.maxAttempts ?? 3;
  return {
    name: opts.name,
    description: opts.description,

    async run(ctx: AgentContext): Promise<AgentResult> {
      const skill = loadSkill(opts.skillDir);
      const knowledge = await retrieve(ctx.knowledgeQuery ?? ctx.request);

      const system =
        `You generate the CODE that produces ${opts.artifact}. Follow the SKILL exactly. ` +
        "Use ONLY facts present in the provided brain knowledge; do not invent data. " +
        "Output ONLY the code — no explanation, no prose.\n\n=== SKILL ===\n" +
        skill;
      const user =
        `REQUEST:\n${ctx.request}\n\n=== KNOWLEDGE FROM THE COMPANY BRAIN ===\n${formatKnowledge(knowledge)}`;

      const outPath = resolve(ctx.outPath ?? opts.defaultOut);

      // Code generation should be near-deterministic — low temperature avoids random token
      // corruptions (stray words, mismatched quotes) that would otherwise force a repair retry.
      let code = stripCodeFences(await complete(system, user, { maxTokens: 8192, temperature: 0.1 }));
      let lastErr = "";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!code) return { ok: false, message: "LLM returned no code." };
        try {
          const path = await opts.builder.build({ code, outPath });
          return {
            ok: true,
            message: `created at ${path}`,
            artifactPath: path,
            data: { usedGraph: knowledge.usedGraph, passages: knowledge.passages.length, codeChars: code.length, attempts: attempt },
          };
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          console.error(`[${opts.name}] attempt ${attempt} failed: ${lastErr.split("\n")[0]}`);
          if (process.env.LATTICE_AGENT_DEBUG) {
            try {
              writeFileSync(`${resolve(ctx.outPath ?? opts.defaultOut)}.attempt${attempt}.mjs`, code);
            } catch {
              /* ignore */
            }
          }
          if (attempt === maxAttempts) break;
          const repair = await complete(
            system,
            `The previous code FAILED with this error:\n${lastErr}\n\n` +
              `Here is the code that failed:\n${code}\n\n` +
              `Return the COMPLETE corrected script (only code, no prose). Fix the error and keep the design.`,
            { maxTokens: 8192, temperature: 0 }
          );
          code = stripCodeFences(repair);
        }
      }
      return { ok: false, message: `build failed after ${maxAttempts} attempts. Last error: ${lastErr}` };
    },
  };
}
