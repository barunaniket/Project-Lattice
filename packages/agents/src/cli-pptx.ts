/**
 * CLI: ask Lattice to create a PowerPoint (.pptx) deck from the company brain.
 *   npm run agent:pptx -- "<request>" [--query="knowledge topic"] [--out=path.pptx]
 */
import { createPptxAgent } from "./pptx/pptx-agent.js";
import { runDocAgentCli } from "./runtime/run-cli.js";

runDocAgentCli(createPptxAgent(), 'usage: npm run agent:pptx -- "<request>" [--query="topic"] [--out=path.pptx]').catch((err) => {
  console.error("agent:pptx failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
