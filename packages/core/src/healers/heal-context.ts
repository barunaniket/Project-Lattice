/**
 * Shared scaffolding that makes the heal loop smarter without rewriting each healer:
 *   - HealContext: per-cycle scope (dirty-set), frozen refs (damper), adaptive budget, escalation.
 *   - inScope: cheap candidate filter so judge budget is spent only on changed regions.
 *   - confirmedJudge: risk-proportional judging (multi-sample majority for high-stakes mutations).
 *   - HealController: in-memory adaptive scheduler (cadence backoff + budget growth under backlog).
 *
 * Healers accept an optional HealContext and fall back to full-scan behavior when called without one
 * (tests + ad-hoc callers), so nothing breaks.
 */

import type { JudgeVerdict } from "../llm.js";

/** Telemetry a healer fills in so the controller can adapt next cycle. */
export interface HealReport {
  candidates: number;
  judgeCalls: number;
  mutations: number;
}

export interface HealContext {
  /** Restrict judging to candidates touching these node ids (dirty + neighbors). null = full scan. */
  scope: Set<string> | null;
  /** target_refs frozen by the oscillation damper — healers must skip these. */
  frozen: Set<string>;
  /** Judge budget for this healer this cycle (already adapted by the controller). */
  budget: number;
  /** Judge samples for HIGH-STAKES candidates (1 = no escalation). */
  escalateSamples: number;
  /** Healer writes its per-cycle telemetry here. */
  report: HealReport;
}

/** A full-scan context (used when a healer is called without one). */
export function fullHealContext(budget: number): HealContext {
  return { scope: null, frozen: new Set(), budget, escalateSamples: 1, report: { candidates: 0, judgeCalls: 0, mutations: 0 } };
}

/** True if any of the candidate's endpoint ids are in scope. Always true for a full scan. */
export function inScope(ctx: HealContext, ...ids: string[]): boolean {
  if (ctx.scope === null) return true;
  for (const id of ids) if (ctx.scope.has(id)) return true;
  return false;
}

/**
 * Judge a candidate, escalating high-stakes ones to a majority vote across N samples. The judge runs
 * at temperature, so re-sampling surfaces disagreement on genuinely ambiguous mutations; a 2-of-3
 * agreement is required before a high-stakes change proceeds. Returns the verdict AND the number of
 * judge calls actually made (for budget accounting). Low-stakes candidates cost a single call.
 */
export async function confirmedJudge(
  judge: () => Promise<JudgeVerdict>,
  highStakes: boolean,
  samples: number
): Promise<{ verdict: boolean; calls: number; trace: JudgeVerdict }> {
  if (!highStakes || samples <= 1) {
    const v = await judge();
    return { verdict: v.verdict, calls: 1, trace: v };
  }
  const traces: JudgeVerdict[] = [];
  let yes = 0;
  let no = 0;
  let calls = 0;
  const need = Math.floor(samples / 2) + 1;
  for (let i = 0; i < samples; i++) {
    calls += 1;
    const v = await judge();
    traces.push(v);
    if (v.verdict) yes += 1;
    else no += 1;
    if (yes >= need || no >= need) break; // early majority — don't waste calls
  }
  const verdict = yes > no;
  // Representative trace: the winning side's reasoning, with mean confidence across agreeing samples.
  const winning = traces.filter((t) => t.verdict === verdict);
  const meanConf = winning.length ? winning.reduce((s, t) => s + t.confidence, 0) / winning.length : 0;
  const rep = winning[0] ?? traces[0];
  const trace: JudgeVerdict = {
    verdict,
    confidence: meanConf,
    reasoning: rep?.reasoning ?? "",
    alternatives: rep?.alternatives ?? [],
  };
  return { verdict, calls, trace };
}

interface HealerStat {
  idle: number; // consecutive cycles with zero candidates
  lastCandidates: number;
  hitBudget: boolean; // exhausted its judge budget last cycle (backlog)
}

/**
 * In-memory adaptive scheduler. Lives for the daemon's lifetime (resets on restart, which is fine —
 * it's a heuristic). Two behaviors:
 *   - cadence: a healer idle for >=3 cycles only runs every 3rd cycle (don't burn the lane on a
 *     healer that keeps finding nothing);
 *   - budget: a healer that exhausted its budget last cycle (a real backlog) gets up to 3x more this
 *     cycle, so it drains faster instead of dribbling a fixed quota per minute.
 */
export class HealController {
  private stats = new Map<string, HealerStat>();
  private cycle = 0;

  beginCycle(): void {
    this.cycle += 1;
  }

  shouldRun(name: string): boolean {
    const s = this.stats.get(name);
    if (!s || s.idle < 3) return true;
    return this.cycle % 3 === 0;
  }

  budgetFor(name: string, base: number): number {
    const s = this.stats.get(name);
    if (!s || !s.hitBudget) return base;
    const growth = 1 + 0.5 * Math.min(s.lastCandidates / Math.max(base, 1), 4); // up to 3x
    return Math.min(base * 3, Math.ceil(base * growth));
  }

  record(name: string, report: HealReport, budget: number): void {
    const prev = this.stats.get(name);
    const idle = report.candidates === 0 ? (prev?.idle ?? 0) + 1 : 0;
    this.stats.set(name, {
      idle,
      lastCandidates: report.candidates,
      hitBudget: report.judgeCalls >= budget && report.candidates > report.judgeCalls,
    });
  }

  snapshot(): Record<string, HealerStat> {
    return Object.fromEntries(this.stats);
  }
}
