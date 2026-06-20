/**
 * DOCX agent — creates a Word (.docx) document from a request + brain knowledge, guided by
 * skill/skill.md (Node + the `docx` library / docx-js). Wires the DOCX specifics onto the shared runtime.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "../runtime/agent.js";
import { createSkillAgent } from "../runtime/skill-agent.js";
import { nodeScriptBuilder, ScriptBuilder } from "../runtime/script-builder.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

export function createDocxAgent(builder: ScriptBuilder = nodeScriptBuilder): Agent {
  return createSkillAgent({
    name: "docx",
    description: "Creates a Word (.docx) document from a request + the company brain's knowledge, guided by the DOCX skill.",
    skillDir: SKILL_DIR,
    artifact: "a Word .docx document (a self-contained Node ESM script using the `docx` library)",
    defaultOut: "agent-output/document.docx",
    builder,
  });
}
