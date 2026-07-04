/**
 * CLI: back up the ENTIRE graph (every label + relationship + property) to one JSON file, and
 * trigger Qdrant collection snapshots alongside (best-effort; they live in the qdrant volume).
 *
 *   npm run backup                  -> backups/lattice-backup-<timestamp>.json
 *   npm run backup -- <path.json>   -> explicit path
 */

import "dotenv/config";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { backupToFile } from "./backup.js";
import { closeDriver } from "./db.js";

async function main(): Promise<void> {
  const arg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  let path = arg;
  if (!path) {
    mkdirSync("backups", { recursive: true });
    path = join("backups", `lattice-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  }
  try {
    const b = await backupToFile(path);
    console.log(
      JSON.stringify(
        { path, nodes: b.nodes.length, rels: b.rels.length, qdrantSnapshots: b.qdrantSnapshots },
        null,
        2
      )
    );
  } finally {
    await closeDriver();
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("backup failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
