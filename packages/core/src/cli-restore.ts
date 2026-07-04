/**
 * CLI: restore a graph backup. REPLACES the entire graph — fail-closed: refuses on a non-empty
 * graph unless --yes is passed (this is the explicit disaster-recovery/rollback operation).
 *
 *   npm run restore -- <backup.json> --yes
 */

import "dotenv/config";
import { restoreFromFile } from "./backup.js";
import { closeDriver } from "./db.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const yes = args.includes("--yes");
  if (!path) {
    console.error("usage: npm run restore -- <backup.json> --yes   (--yes required to wipe a non-empty graph)");
    process.exit(1);
  }
  try {
    const r = await restoreFromFile(path, { wipe: yes });
    console.log(JSON.stringify({ restored: r }, null, 2));
  } finally {
    await closeDriver();
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("restore failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
