/**
 * CLI: ask Lattice to create a PDF from the company brain.
 *
 *   npm run agent:pdf -- "<request>" [--query="knowledge topic"] [--out=path.pdf]
 *
 * Pulls knowledge from the live brain (graph + RAG), has the LLM write the document code per the PDF
 * skill, and runs it through the sandboxed builder. Needs the brain stack reachable (Memgraph + Qdrant).
 */

import { ensureCollection, closeDriver } from "@lattice/core";
import { createPdfAgent } from "./pdf/pdf-agent.js";
import { nodePdfBuilder } from "./pdf/pdf-builder.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const request = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const query = args.find((a) => a.startsWith("--query="))?.split("=").slice(1).join("=");
  const out = args.find((a) => a.startsWith("--out="))?.split("=").slice(1).join("=");

  if (!request) {
    console.error('usage: npm run agent:pdf -- "<request>" [--query="topic"] [--out=path.pdf]');
    process.exit(1);
  }

  // Enable RAG retrieval in this process (otherwise indexChunks/search no-op without a ready collection).
  await ensureCollection();

  const agent = createPdfAgent(nodePdfBuilder);
  const result = await agent.run({ request, knowledgeQuery: query, outPath: out });

  console.log(JSON.stringify(result, null, 2));
  await closeDriver();
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error("agent:pdf failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
