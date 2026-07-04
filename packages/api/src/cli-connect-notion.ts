/**
 * CLI: import a Notion "Markdown & CSV" export into the bulk (docs) ingestion path.
 *
 *   npm run connect:notion -- <export-dir> [--since=YYYY-MM-DD]
 *
 * Pages are chunked + embedded for RAG immediately; fact-bearing chunks are flagged for the async
 * brain pass — run the daemon to extract + heal them over time.
 */

import "dotenv/config";
import { initSchema, closeDriver, recordSourceRun, createLogger } from "@lattice/core";
import { importNotionExport } from "./connectors/notion/index.js";

const log = createLogger("cli-connect-notion");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  const sinceDate = args.find((a) => a.startsWith("--since="))?.split("=")[1];
  if (!dir) {
    console.error("usage: npm run connect:notion -- <export-dir> [--since=YYYY-MM-DD]");
    process.exit(1);
  }

  await initSchema();
  try {
    const r = await importNotionExport(dir, { sinceDate });
    await recordSourceRun({
      source: "notion",
      ok: r.errors === 0,
      docs: r.docs,
      errors: r.errors,
      detail: `${r.days} pages, ${r.docs} imported, ${r.skipped} skipped`,
    });
    log.info("notion import complete", { result: r });
    console.log(JSON.stringify(r, null, 2));
  } finally {
    await closeDriver();
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("connect:notion failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
