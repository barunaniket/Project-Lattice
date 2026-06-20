/** Shared CLI runner for document agents: parse args, enable RAG, run the agent, print the result. */
import { ensureCollection, closeDriver } from "@lattice/core";
import { Agent } from "./agent.js";

export async function runDocAgentCli(agent: Agent, usage: string): Promise<void> {
  const args = process.argv.slice(2);
  const request = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const query = args.find((a) => a.startsWith("--query="))?.split("=").slice(1).join("=");
  const out = args.find((a) => a.startsWith("--out="))?.split("=").slice(1).join("=");
  if (!request) {
    console.error(usage);
    process.exit(1);
  }
  await ensureCollection(); // enable RAG retrieval in this process
  const result = await agent.run({ request, knowledgeQuery: query, outPath: out });
  console.log(JSON.stringify(result, null, 2));
  await closeDriver();
  process.exit(result.ok ? 0 : 1);
}
