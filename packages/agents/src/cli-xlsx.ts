/**
 * CLI: ask Lattice to create an Excel (.xlsx) spreadsheet from the company brain.
 *   npm run agent:xlsx -- "<request>" [--query="knowledge topic"] [--out=path.xlsx]
 */
import { createXlsxAgent } from "./xlsx/xlsx-agent.js";
import { runDocAgentCli } from "./runtime/run-cli.js";

runDocAgentCli(createXlsxAgent(), 'usage: npm run agent:xlsx -- "<request>" [--query="topic"] [--out=path.xlsx]').catch((err) => {
  console.error("agent:xlsx failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
