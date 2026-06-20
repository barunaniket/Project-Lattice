/**
 * XLSX agent — creates an Excel (.xlsx) spreadsheet from a request + brain knowledge, guided by
 * skill/skill.md (Node + the `exceljs` library). Wires the XLSX specifics onto the shared runtime.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "../runtime/agent.js";
import { createSkillAgent } from "../runtime/skill-agent.js";
import { nodeScriptBuilder, ScriptBuilder } from "../runtime/script-builder.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

export function createXlsxAgent(builder: ScriptBuilder = nodeScriptBuilder): Agent {
  return createSkillAgent({
    name: "xlsx",
    description: "Creates an Excel (.xlsx) spreadsheet from a request + the company brain's knowledge, guided by the XLSX skill.",
    skillDir: SKILL_DIR,
    artifact: "an Excel .xlsx spreadsheet (a self-contained Node ESM script using the `exceljs` library)",
    defaultOut: "agent-output/document.xlsx",
    builder,
  });
}
