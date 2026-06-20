/**
 * CLI: ask Lattice to create a PDF from the company brain.
 *   npm run agent:pdf -- "<request>" [--query="knowledge topic"] [--out=path.pdf]
 */
import { createPdfAgent } from "./pdf/pdf-agent.js";
import { runDocAgentCli } from "./runtime/run-cli.js";

runDocAgentCli(createPdfAgent(), 'usage: npm run agent:pdf -- "<request>" [--query="topic"] [--out=path.pdf]').catch((err) => {
  console.error("agent:pdf failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
