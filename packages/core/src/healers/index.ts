/**
 * Healer aggregator: runs all passes in a safe order and returns a per-pass summary.
 *
 * Order matters: timeline first (close genuinely superseded windows), then dedup (merge
 * duplicate entities), then redundancy (collapse same-pair parallel edges that mean the same
 * thing), then integrity (sweep up dangling/self-loop/bad-window stragglers).
 */

import { runTimelineHealer } from "./timeline.js";
import { runDedupHealer } from "./dedup.js";
import { runRedundancyHealer } from "./redundancy.js";
import { runIntegrityHealer } from "./integrity.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer");

export interface HealSummary {
  timeline: number;
  dedup: number;
  redundancy: number;
  integrity: number;
  total: number;
}

export async function runAllHealers(): Promise<HealSummary> {
  const timeline = await runTimelineHealer();
  const dedup = await runDedupHealer();
  const redundancy = await runRedundancyHealer();
  const integrity = await runIntegrityHealer();
  const summary: HealSummary = {
    timeline,
    dedup,
    redundancy,
    integrity,
    total: timeline + dedup + redundancy + integrity,
  };
  if (summary.total > 0) log.info("heal cycle applied changes", { ...summary });
  return summary;
}

export { runTimelineHealer, runDedupHealer, runRedundancyHealer, runIntegrityHealer };
