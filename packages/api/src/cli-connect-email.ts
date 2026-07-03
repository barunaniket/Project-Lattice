/**
 * CLI: import emails (.eml directory, single .eml, or .mbox archive) into the comms ingestion path.
 *
 *   npm run connect:email -- <path> [--since=YYYY-MM-DD]
 *
 * Each message becomes one comms document with its real Date; run the daemon to extract + heal.
 */

import "dotenv/config";
import { initSchema, closeDriver, recordSourceRun, createLogger } from "@lattice/core";
import { importEmailExport } from "./connectors/email/index.js";

const log = createLogger("cli-connect-email");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const sinceDate = args.find((a) => a.startsWith("--since="))?.split("=")[1];
  if (!path) {
    console.error("usage: npm run connect:email -- <path to .eml dir | .mbox> [--since=YYYY-MM-DD]");
    process.exit(1);
  }

  await initSchema();
  try {
    const r = await importEmailExport(path, { sinceDate });
    await recordSourceRun({
      source: "email",
      ok: r.errors === 0,
      docs: r.docs,
      errors: r.errors,
      detail: `${r.messages} messages, ${r.docs} imported, ${r.skipped} skipped`,
    });
    log.info("email import complete", { result: r });
    console.log(JSON.stringify(r, null, 2));
  } finally {
    await closeDriver();
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("connect:email failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
