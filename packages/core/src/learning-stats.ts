/**
 * Self-improvement visibility (D7) — surface what the learning loops actually learned.
 *
 * The learn-from-reverts / alias / keyword / pattern-auditor loops all run silently. This module
 * aggregates their stores into one read-only snapshot ("this week the brain learned 12 aliases,
 * promoted 3 keywords, revert rate 8% -> 3%") so the improvement is *visible* — served at
 * GET /learning and folded into the weekly knowledge report (D6). Read-only; never mutates.
 */

import { withSession } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("learning-stats");

const DAY_MS = 24 * 60 * 60_000;

export type RevertTrend = "improving" | "worsening" | "flat";

export interface LearningStats {
  /** Extraction aliases learned from confirmed dedup merges (:EntityAlias). */
  aliases: { total: number; last7d: number };
  /** Self-grown importance keywords (:LearnedKeyword) — tracked vs promoted into the cheap gate. */
  keywords: { tracked: number; promoted: number; promotedLast7d: number };
  /** Heals a human reverted that the healers must never re-apply (:RevertLesson). */
  revertLessons: number;
  /** Detector patterns the auditor proposed, by review status (:ProposedPattern). */
  patterns: { open: number; accepted: number; dismissed: number };
  /** Heal volume in the two most recent 7-day windows. */
  heals: { last7d: number; prior7d: number };
  /** Revert rate = reverted/heals: overall + per-window, with the week-over-week direction. */
  revertRate: {
    overall: number | null;
    last7d: number | null;
    prior7d: number | null;
    trend: RevertTrend | null;
  };
  generatedAt: number;
}

/**
 * Week-over-week direction of the revert rate (lower = the healers are getting more precise).
 * Null when either window has no heals — no signal, no claim. Pure — unit-tested.
 */
export function revertTrend(last7d: number | null, prior7d: number | null): RevertTrend | null {
  if (last7d === null || prior7d === null) return null;
  const delta = last7d - prior7d;
  if (delta < -0.005) return "improving";
  if (delta > 0.005) return "worsening";
  return "flat";
}

export interface QualityAlert {
  kind: "revert_rate";
  severity: "warning" | "critical";
  message: string;
  last7d: number;
  prior7d: number | null;
}

/**
 * Heal-quality alert (T5 alerting): fire when this week's revert rate crosses `threshold` — the
 * "humans keep correcting the healers" signal. Critical when it's ALSO worsening week-over-week.
 * Pure — unit-tested; the /alerts route feeds it from learningStats().
 */
export function revertRateAlert(
  last7d: number | null,
  prior7d: number | null,
  threshold: number
): QualityAlert | null {
  if (last7d === null || threshold <= 0 || last7d < threshold) return null;
  const trend = revertTrend(last7d, prior7d);
  return {
    kind: "revert_rate",
    severity: trend === "worsening" ? "critical" : "warning",
    message:
      `Heal revert rate is ${(last7d * 100).toFixed(1)}% this week (threshold ${(threshold * 100).toFixed(0)}%` +
      (trend === "worsening" ? ", and WORSENING week-over-week" : "") +
      ") — humans are correcting the healers often enough to review judge quality.",
    last7d,
    prior7d,
  };
}

/** One read-only snapshot of every learning loop's output. Any store failing yields zeros, not a throw. */
export async function learningStats(): Promise<LearningStats> {
  const now = Date.now();
  const cut7 = now - 7 * DAY_MS;
  const cut14 = now - 14 * DAY_MS;

  const safe = async <T>(fallback: T, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      log.warn("learning stat query failed; using fallback", { err: (err as Error).message });
      return fallback;
    }
  };

  const [aliases, keywords, revertLessons, patterns, windows] = await Promise.all([
    safe({ total: 0, last7d: 0 }, () =>
      withSession(async (s) => {
        const r = await s.run(
          `MATCH (a:EntityAlias)
           RETURN count(a) AS total, sum(CASE WHEN coalesce(a.updated_at, 0) >= $cut7 THEN 1 ELSE 0 END) AS recent`,
          { cut7 }
        );
        const rec = r.records[0];
        return { total: Number(rec?.get("total") ?? 0), last7d: Number(rec?.get("recent") ?? 0) };
      })
    ),
    safe({ tracked: 0, promoted: 0, promotedLast7d: 0 }, () =>
      withSession(async (s) => {
        const r = await s.run(
          `MATCH (k:LearnedKeyword)
           RETURN count(k) AS tracked,
                  sum(CASE WHEN k.promoted = true THEN 1 ELSE 0 END) AS promoted,
                  sum(CASE WHEN k.promoted = true AND coalesce(k.updated_at, 0) >= $cut7 THEN 1 ELSE 0 END) AS recent`,
          { cut7 }
        );
        const rec = r.records[0];
        return {
          tracked: Number(rec?.get("tracked") ?? 0),
          promoted: Number(rec?.get("promoted") ?? 0),
          promotedLast7d: Number(rec?.get("recent") ?? 0),
        };
      })
    ),
    safe(0, () =>
      withSession(async (s) => {
        const r = await s.run(`MATCH (rl:RevertLesson) RETURN count(rl) AS n`);
        return Number(r.records[0]?.get("n") ?? 0);
      })
    ),
    safe({ open: 0, accepted: 0, dismissed: 0 }, () =>
      withSession(async (s) => {
        const r = await s.run(
          `MATCH (p:ProposedPattern) RETURN coalesce(p.status, 'open') AS status, count(p) AS n`
        );
        const out = { open: 0, accepted: 0, dismissed: 0 };
        for (const rec of r.records) {
          const st = rec.get("status") as keyof typeof out;
          if (st in out) out[st] = Number(rec.get("n") ?? 0);
        }
        return out;
      })
    ),
    safe(
      { total: 0, reverted: 0, heals7: 0, rev7: 0, healsPrior: 0, revPrior: 0 },
      () =>
        withSession(async (s) => {
          const r = await s.run(
            `MATCH (e:HealEvent)
             RETURN count(e) AS total,
                    sum(CASE WHEN e.reverted = true THEN 1 ELSE 0 END) AS reverted,
                    sum(CASE WHEN e.ts >= $cut7 THEN 1 ELSE 0 END) AS heals7,
                    sum(CASE WHEN e.ts >= $cut7 AND e.reverted = true THEN 1 ELSE 0 END) AS rev7,
                    sum(CASE WHEN e.ts >= $cut14 AND e.ts < $cut7 THEN 1 ELSE 0 END) AS healsPrior,
                    sum(CASE WHEN e.ts >= $cut14 AND e.ts < $cut7 AND e.reverted = true THEN 1 ELSE 0 END) AS revPrior`,
            { cut7, cut14 }
          );
          const rec = r.records[0];
          return {
            total: Number(rec?.get("total") ?? 0),
            reverted: Number(rec?.get("reverted") ?? 0),
            heals7: Number(rec?.get("heals7") ?? 0),
            rev7: Number(rec?.get("rev7") ?? 0),
            healsPrior: Number(rec?.get("healsPrior") ?? 0),
            revPrior: Number(rec?.get("revPrior") ?? 0),
          };
        })
    ),
  ]);

  const last7d = windows.heals7 > 0 ? windows.rev7 / windows.heals7 : null;
  const prior7d = windows.healsPrior > 0 ? windows.revPrior / windows.healsPrior : null;

  return {
    aliases,
    keywords,
    revertLessons,
    patterns,
    heals: { last7d: windows.heals7, prior7d: windows.healsPrior },
    revertRate: {
      overall: windows.total > 0 ? windows.reverted / windows.total : null,
      last7d,
      prior7d,
      trend: revertTrend(last7d, prior7d),
    },
    generatedAt: now,
  };
}
