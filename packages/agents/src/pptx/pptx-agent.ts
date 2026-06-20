/**
 * PPTX agent — creates a PowerPoint (.pptx) deck from a request + brain knowledge, guided by
 * skill/skill.md (Node + the `pptxgenjs` library). Wires the PPTX specifics onto the shared runtime.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "../runtime/agent.js";
import { createSkillAgent } from "../runtime/skill-agent.js";
import { nodeScriptBuilder, ScriptBuilder } from "../runtime/script-builder.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

export function createPptxAgent(builder: ScriptBuilder = nodeScriptBuilder): Agent {
  return createSkillAgent({
    name: "pptx",
    description: "Creates a PowerPoint (.pptx) deck from a request + the company brain's knowledge, guided by the PPTX skill.",
    skillDir: SKILL_DIR,
    artifact: "a PowerPoint .pptx deck (a self-contained Node ESM script using the `pptxgenjs` library)",
    defaultOut: "agent-output/document.pptx",
    builder,
  });
}
