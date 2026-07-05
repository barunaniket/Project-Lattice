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

import { runTimelineHealer, resolveCardinalityBreaches } from "./timeline.js";
import { runDedupHealer } from "./dedup.js";
import { runRedundancyHealer } from "./redundancy.js";
import { runIntegrityHealer } from "./integrity.js";
import { runContradictionHealer } from "./contradiction.js";
import { runReasonerHealer, reviseBeliefs } from "./reasoner.js";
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

// Per-healer wall-clock (ms) of the LAST cycle — surfaced at /metrics so the soak can attribute where
// cycle time goes (the scope-before-load work targets integrity / reasoner / dedup specifically).
const lastTimings: Record<string, number> = {};
/** Per-healer duration (ms) of the most recent heal cycle. Empty until the first cycle runs. */
export function healTimings(): Record<string, number> {
  return { ...lastTimings };
}

type HealerFn = (ctx: HealContext) => Promise<number>;

export async function runAllHealers(): Promise<HealSummary> {
  controller.beginCycle();

  // Cardinality breaches are HARD structural signals raised at commit time — resolve them FIRST,
  // unconditionally, BEFORE the dirty-scope idle fast-path can skip the cycle. A genuine ownership
  // transfer must never be starved by the incremental/idle heuristics (which clear dirty flags each
  // cycle and can skip an idle healer on the very cycle the relevant node was dirty).
  const breachHeals = await resolveCardinalityBreaches();

  // Belief revision (retire inferences whose premise just died) is deterministic + cheap and must
  // reconcile the inferred layer EVERY cycle. Run it unconditionally here — like breach resolution,
  // BEFORE the idle fast-path — because it was previously gated inside the shouldRun-throttled reasoner
  // healer, so on a settled graph the derived layer only reconciled every ~3rd cycle (stale inferred
  // edges lingered up to two cycles after their premise was retired).
  const beliefRevised = config.reasonerEnabled ? await reviseBeliefs() : 0;

  const { scope, dirty } = config.healIncrementalEnabled
    ? await computeDirtyScope()
    : { scope: null as Set<string> | null, dirty: [] as string[] };

  // Idle fast-path: incremental on and nothing changed since last cycle -> skip the rest of the loop
  // (but the breach resolution above still ran).
  if (config.healIncrementalEnabled && scope !== null && scope.size === 0) {
    const early = breachHeals + beliefRevised;
    if (early > 0)
      log.info("heal cycle applied changes", { ...ZERO, timeline: breachHeals, reasoner: beliefRevised, total: early });
    return { ...ZERO, timeline: breachHeals, reasoner: beliefRevised, total: early };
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
    if (!controller.shouldRun(name)) {
      lastTimings[name] = 0; // skipped this cycle (adaptive cadence)
      return 0;
    }
    const ctx = mkCtx(name, baseBudget);
    const t0 = performance.now();
    const mutations = await fn(ctx);
    lastTimings[name] = +(performance.now() - t0).toFixed(1);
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
    timeline: timeline + breachHeals,
    dedup,
    redundancy,
    integrity,
    contradiction,
    reasoner: reasoner + beliefRevised,
    total: timeline + breachHeals + dedup + redundancy + integrity + contradiction + reasoner + beliefRevised,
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
