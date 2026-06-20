/**
 * PDF agent — creates a PDF from a request + brain knowledge, guided by skill/skill.md (Node + pdfkit).
 * All orchestration lives in the shared runtime; this just wires the PDF specifics.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "../runtime/agent.js";
import { createSkillAgent } from "../runtime/skill-agent.js";
import { nodeScriptBuilder, ScriptBuilder } from "../runtime/script-builder.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

export function createPdfAgent(builder: ScriptBuilder = nodeScriptBuilder): Agent {
  return createSkillAgent({
    name: "pdf",
    description: "Creates a PDF from a request + the company brain's knowledge, guided by the PDF skill.",
    skillDir: SKILL_DIR,
    artifact: "a PDF document (a self-contained Node ESM script using pdfkit)",
    defaultOut: "agent-output/document.pdf",
    builder,
  });
}
