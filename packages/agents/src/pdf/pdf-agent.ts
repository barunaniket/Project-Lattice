/**
 * PDF agent — the first Lattice agent.
 *
 * Flow: load the PDF SKILL (how) -> gather KNOWLEDGE from the brain (what, graph + RAG) ->
 * the LLM writes the PDF-generation CODE per the skill -> a PdfBuilder runs it -> return the PDF.
 *
 * The agent itself is read-only over the brain (it only `retrieve`s). The single side effect is the
 * produced file, written by the (pluggable, sandboxed) builder.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { retrieve, type RetrievalResult } from "@lattice/core";
import { Agent, AgentContext, AgentResult } from "../runtime/agent.js";
import { complete } from "../runtime/llm.js";
import { PdfBuilder, unconfiguredPdfBuilder } from "./pdf-builder.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

/** Load the PDF skill the user dropped in skill/ (skill.md). */
function loadSkill(): string {
  const file = join(SKILL_DIR, "skill.md");
  if (!existsSync(file)) {
    throw new Error(`PDF skill not found. Drop your skill markdown at: ${file}`);
  }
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

/**
 * Build the PDF agent. Pass a configured `builder` to actually produce files; the default builder is
 * a placeholder that lets everything up to code-generation run/test without executing code.
 */
export function createPdfAgent(builder: PdfBuilder = unconfiguredPdfBuilder): Agent {
  return {
    name: "pdf",
    description: "Creates a PDF from a request + the company brain's knowledge, guided by the PDF skill.",

    async run(ctx: AgentContext): Promise<AgentResult> {
      const skill = loadSkill();
      const knowledge = await retrieve(ctx.knowledgeQuery ?? ctx.request);

      const system =
        "You generate the CODE that produces a PDF document. Follow the PDF SKILL exactly. " +
        "Use ONLY facts present in the provided brain knowledge; do not invent data. " +
        "Output ONLY the code — no explanation, no prose.\n\n=== PDF SKILL ===\n" +
        skill;
      const user =
        `REQUEST:\n${ctx.request}\n\n` +
        `=== KNOWLEDGE FROM THE COMPANY BRAIN ===\n${formatKnowledge(knowledge)}`;

      const outPath = resolve(ctx.outPath ?? "agent-output/document.pdf");

      // Generate the code, then self-repair: if the builder fails (LLM syntax/runtime slip), feed the
      // error back and ask for a corrected version. Up to `maxAttempts` tries total.
      const maxAttempts = 3;
      let code = stripCodeFences(await complete(system, user, { maxTokens: 8192 }));
      let lastErr = "";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!code) return { ok: false, message: "LLM returned no code." };
        try {
          const path = await builder.build({ code, outPath });
          return {
            ok: true,
            message: `PDF created at ${path}`,
            artifactPath: path,
            data: { usedGraph: knowledge.usedGraph, passages: knowledge.passages.length, codeChars: code.length, attempts: attempt },
          };
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          if (attempt === maxAttempts) break;
          const repair = await complete(
            system,
            `The previous code FAILED with this error:\n${lastErr}\n\n` +
              `Here is the code that failed:\n${code}\n\n` +
              `Return the COMPLETE corrected script (only code, no prose). Fix the error and keep the design.`,
            { maxTokens: 8192 }
          );
          code = stripCodeFences(repair);
        }
      }
      return { ok: false, message: `PDF build failed after ${maxAttempts} attempts. Last error: ${lastErr}` };
    },
  };
}
