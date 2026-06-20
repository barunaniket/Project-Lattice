/**
 * CLI: ask Lattice to create a Word (.docx) document from the company brain.
 *   npm run agent:docx -- "<request>" [--query="knowledge topic"] [--out=path.docx]
 */
import { createDocxAgent } from "./docx/docx-agent.js";
import { runDocAgentCli } from "./runtime/run-cli.js";

runDocAgentCli(createDocxAgent(), 'usage: npm run agent:docx -- "<request>" [--query="topic"] [--out=path.docx]').catch((err) => {
  console.error("agent:docx failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
