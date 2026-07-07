/**
 * CLI: deterministically map a structured file (CSV/JSON) into the graph — NO LLM extraction.
 *
 *   npm run connect:structured -- <data.csv|json> <mapping.json>
 *   npm run connect:structured -- owners.csv owners.map.json --source-ref=hr-export --date=2026-07-01
 *
 * Structured sources are the highest-authority class (1.0) and skip the rate-limited extraction lane
 * entirely — see ingest-structured.ts. Run the daemon separately if you want the committed facts healed.
 */

import "dotenv/config";
import { initSchema, closeDriver } from "./db.js";
import { ingestStructured } from "./ingest-structured.js";
import { createLogger } from "./logger.js";

const log = createLogger("cli-connect-structured");

function flag(args: string[], name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const dataPath = positional[0];
  const mappingPath = positional[1] ?? flag(args, "map");
  const sourceRef = flag(args, "source-ref");
  const documentDate = flag(args, "date") ?? null;
  const authorityArg = flag(args, "authority");

  if (!dataPath || !mappingPath) {
    log.error(
      "usage: npm run connect:structured -- <data.csv|json> <mapping.json> [--source-ref=name] [--date=YYYY-MM-DD] [--authority=1.0]"
    );
    process.exitCode = 1;
    return;
  }

  await initSchema();
  try {
    const r = await ingestStructured(dataPath, mappingPath, {
      sourceRef,
      documentDate: documentDate ?? undefined,
      authority: authorityArg ? Number(authorityArg) : undefined,
    });
    log.info("structured connect complete", { ...r, note: r.droppedTypes ? "some types were unknown -> ontology proposals" : "run the daemon to heal these facts" });
  } finally {
    await closeDriver();
  }
}

main().catch((err) => {
  log.error("structured connect failed", { err: (err as Error).message });
  process.exit(1);
});
