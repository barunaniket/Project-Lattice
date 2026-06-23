/**
 * Healer aggregator: runs all passes in a safe order and returns a per-pass summary.
 *
 * Order matters. Fact-layer healing first — timeline (close genuinely superseded windows), dedup
 * (merge duplicate entities), redundancy (collapse same-pair parallel edges that mean the same
 * thing), integrity (sweep up dangling/self-loop/bad-window stragglers) — then semantic healing:
 * contradiction (retire the weaker of two genuinely conflicting facts), and finally reasoner, which
 * runs LAST so it revises beliefs against the just-healed fact graph and derives new inferences over
 * a clean, contradiction-free graph.
 *
 * The loop is incremental + adaptive: each cycle judges only the region changed since last time
 * (dirty-set scope), grows a backlogged healer's budget, backs off idle healers, skips refs the
 * damper froze, and escalates high-stakes mutations to a majority vote.
 */

import { runTimelineHealer } from "./timeline.js";
import { runDedupHealer } from "./dedup.js";
import { runRedundancyHealer } from "./redundancy.js";
import { runIntegrityHealer } from "./integrity.js";
import { runContradictionHealer } from "./contradiction.js";
import { runReasonerHealer } from "./reasoner.js";
import { computeDirtyScope, clearDirty } from "./heal-scope.js";
import { loadFrozenRefs } from "./heal-damper.js";
import { HealController, type HealContext } from "./heal-context.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer");

export interface HealSummary {
  timeline: number;
  dedup: number;
  redundancy: number;
  integrity: number;
  contradiction: number;
  reasoner: number;
  total: number;
}

const ZERO: HealSummary = {
  timeline: 0,
  dedup: 0,
  redundancy: 0,
  integrity: 0,
  contradiction: 0,
  reasoner: 0,
  total: 0,
};

// One controller for the daemon's lifetime drives adaptive cadence + budgets.
const controller = new HealController();

type HealerFn = (ctx: HealContext) => Promise<number>;

export async function runAllHealers(): Promise<HealSummary> {
  controller.beginCycle();

  const { scope, dirty } = config.healIncrementalEnabled
    ? await computeDirtyScope()
    : { scope: null as Set<string> | null, dirty: [] as string[] };

  // Idle fast-path: incremental on and nothing changed since last cycle -> skip the whole loop.
  if (config.healIncrementalEnabled && scope !== null && scope.size === 0) {
    return ZERO;
  }

  const frozen = await loadFrozenRefs();

  const mkCtx = (name: string, baseBudget: number): HealContext => ({
    scope,
    frozen,
    budget: controller.budgetFor(name, baseBudget),
    escalateSamples: config.healEscalateSamples,
    report: { candidates: 0, judgeCalls: 0, mutations: 0 },
  });

  const runOne = async (name: string, fn: HealerFn, baseBudget: number): Promise<number> => {
    if (!controller.shouldRun(name)) return 0;
    const ctx = mkCtx(name, baseBudget);
    const mutations = await fn(ctx);
    controller.record(name, ctx.report, ctx.budget);
    return mutations;
  };

  const timeline = await runOne("timeline", runTimelineHealer, config.timelineBudgetPerCycle);
  const dedup = await runOne("dedup", runDedupHealer, config.dedupBudgetPerCycle);
  const redundancy = await runOne("redundancy", runRedundancyHealer, config.redundancyBudgetPerCycle);
  const integrity = await runOne("integrity", runIntegrityHealer, config.dedupBudgetPerCycle);
  const contradiction = await runOne("contradiction", runContradictionHealer, config.contradictionBudgetPerCycle);
  const reasoner = await runOne("reasoner", runReasonerHealer, config.reasonerBudgetPerCycle);

  // Clear the dirty flags for the nodes we examined this cycle (healer mutations re-mark as needed).
  if (config.healIncrementalEnabled && dirty.length > 0) await clearDirty(dirty);

  const summary: HealSummary = {
    timeline,
    dedup,
    redundancy,
    integrity,
    contradiction,
    reasoner,
    total: timeline + dedup + redundancy + integrity + contradiction + reasoner,
  };
  if (summary.total > 0) log.info("heal cycle applied changes", { ...summary });
  return summary;
}

export {
  runTimelineHealer,
  runDedupHealer,
  runRedundancyHealer,
  runIntegrityHealer,
  runContradictionHealer,
  runReasonerHealer,
};
export { reviseBeliefs } from "./reasoner.js";
