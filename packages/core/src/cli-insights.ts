/**
 * CLI for the insights advisor (read-only decision proposals).
 *
 *   npm run insights                         # list current insights
 *   npm run insights -- --refresh            # run one advisor sweep now, then list
 *   npm run insights -- --status open        # filter by status
 *   npm run insights -- --act <key> --status dismissed   # record a human decision
 */

import "dotenv/config";
import { runInsightsPass, listInsights, setInsightStatus, type InsightStatus } from "./insights/insights.js";
import { closeDriver } from "./db.js";

function flag(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

async function main(): Promise<void> {
  const actKey = flag("act");
  const status = flag("status") as InsightStatus | undefined;

  if (actKey) {
    if (!status || !["open", "accepted", "dismissed"].includes(status)) {
      console.error("usage: npm run insights -- --act <key> --status accepted|dismissed");
      process.exit(1);
    }
    const ok = await setInsightStatus(actKey, status);
    console.log(ok ? `ok: ${actKey} -> ${status}` : `not found: ${actKey}`);
    await closeDriver();
    process.exit(ok ? 0 : 1);
  }

  if (has("refresh")) {
    process.stderr.write("[insights] running advisor sweep...\n");
    const n = await runInsightsPass();
    process.stderr.write(`[insights] wrote/refreshed ${n} insight(s)\n`);
  }

  const insights = await listInsights(status);
  if (insights.length === 0) {
    console.log("(no insights)");
  } else {
    for (const i of insights) {
      console.log(`\n[${i.status}] ${i.kind}  conf=${Math.round(i.confidence * 100)}%  key=${i.key}`);
      console.log(`  ${i.title}`);
      console.log(`  → ${i.recommendation}`);
      if (i.rationale) console.log(`  why: ${i.rationale}`);
      if (i.externalCitations.length) {
        console.log(`  external (low-trust): ${i.externalCitations.map((e) => e.title).join(" | ")}`);
      }
    }
  }
  await closeDriver();
  process.exit(0);
}

main().catch(async (err) => {
  console.error("insights failed:", err instanceof Error ? err.message : err);
  await closeDriver();
  process.exit(1);
});
