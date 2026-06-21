/**
 * CLI: import a Slack export into the comms ingestion path (the bootstrap step).
 *
 *   npm run connect:slack -- <export-dir> [--channels=eng,billing] [--since=2024-01-01]
 *
 * Enqueues each channel-day as a comms document; run the daemon to extract + heal them over time.
 */

import "dotenv/config";
import { initSchema, closeDriver, createLogger } from "@lattice/core";
import { importSlackExport } from "./connectors/slack/index.js";

const log = createLogger("cli-connect-slack");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  const channels = args.find((a) => a.startsWith("--channels="))?.split("=")[1]?.split(",").map((c) => c.trim()).filter(Boolean);
  const sinceDate = args.find((a) => a.startsWith("--since="))?.split("=")[1];
  if (!dir) {
    console.error("usage: npm run connect:slack -- <export-dir> [--channels=a,b] [--since=YYYY-MM-DD]");
    process.exit(1);
  }

  await initSchema();
  try {
    const r = await importSlackExport(dir, { channels, sinceDate });
    log.info("slack import complete", { result: r });
    console.log(JSON.stringify(r, null, 2));
  } finally {
    await closeDriver();
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("connect:slack failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
