/**
 * CLI: ask the company brain a question; get a grounded, cited, confidence-scored answer.
 *
 *   npm run ask -- "<question>" [--mode=auto|local|global]
 *
 * Reads the live graph + vector store directly (no daemon needed). Synthesis runs on the judge lane.
 */

import "dotenv/config";
import { answerQuestion } from "./answer.js";
import { ensureCollection } from "./rag/vectorstore.js";
import { ensureCommunities } from "./sensemaking.js";
import { closeDriver } from "./db.js";
import { config } from "./config.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const question = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const modeArg = args.find((a) => a.startsWith("--mode="))?.split("=")[1];
  if (!question) {
    console.error('usage: npm run ask -- "<question>" [--mode=auto|local|global]');
    process.exit(1);
  }
  const mode = modeArg && modeArg !== "auto" ? (modeArg as "local" | "global" | "relational") : undefined;
  // Enable RAG retrieval + community routing in this standalone process (the daemon does this at startup).
  await ensureCollection();
  await ensureCommunities();
  const a = await answerQuestion(question, { mode, k: config.retrieveTopK });

  console.log(`\nQ: ${a.question}`);
  console.log(`MODE: ${a.mode}   CONFIDENCE: ${a.confidenceLabel} (${Math.round(a.confidence * 100)}%)\n`);
  console.log(a.answer);
  if (a.citations.length) {
    console.log("\nSOURCES:");
    for (const c of a.citations) {
      const tag = c.kind === "community" ? "theme" : `${c.sourceClass ?? "?"} · ${c.sourceRef ?? c.docId ?? "?"}`;
      const conf = c.confidence != null ? ` ~${Math.round(c.confidence * 100)}%` : "";
      console.log(`  [${c.n}] (${tag}${conf}) ${c.snippet}`);
    }
  }
  await closeDriver();
  process.exit(0);
}

main().catch(async (err) => {
  console.error("ask failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
