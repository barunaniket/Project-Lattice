/**
 * Non-overlapping loop scheduler with heartbeats and graceful shutdown.
 *
 * Replaces the original `setInterval(async () => ...)` pattern, which could re-enter
 * (a second tick firing while the previous async body was still running). Here each loop
 * awaits its body fully, THEN schedules the next tick via setTimeout — so a slow cycle
 * delays the next one instead of overlapping it.
 *
 * Each loop records a heartbeat (last start/finish, duration, run count, error count,
 * last item count) that the health server reads to detect stalls.
 */

import { createLogger } from "./logger.js";

const log = createLogger("scheduler");

export interface Heartbeat {
  name: string;
  startedAt: number | null;
  finishedAt: number | null;
  lastDurationMs: number | null;
  runs: number;
  errors: number;
  lastItems: number;
  lastError: string | null;
  running: boolean;
  /** The loop's own cadence — health freshness must be judged per-loop (a 24h loop isn't "stalled" after 5min). */
  intervalMs: number | null;
}

export interface LoopResult {
  /** Optional count of items processed this tick (for metrics). */
  items?: number;
}

type LoopFn = () => Promise<LoopResult | void>;

export class Scheduler {
  private readonly heartbeats = new Map<string, Heartbeat>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;

  /**
   * Start a self-rescheduling loop. Runs `fn` immediately, then waits `intervalMs` after
   * each completion before the next run. Errors are caught and counted — the loop never dies.
   *
   * `intervalMs` may be a function, which is re-read after every tick — pass `() => config.x` so a
   * live config change (hot-reload) takes effect on the next reschedule without a restart.
   */
  startLoop(name: string, intervalMs: number | (() => number), fn: LoopFn): void {
    const nextDelay = (): number => {
      const v = typeof intervalMs === "function" ? intervalMs() : intervalMs;
      return Number.isFinite(v) && v >= 0 ? v : 0;
    };
    const hb: Heartbeat = {
      name,
      startedAt: null,
      finishedAt: null,
      lastDurationMs: null,
      runs: 0,
      errors: 0,
      lastItems: 0,
      lastError: null,
      running: false,
      intervalMs: nextDelay(),
    };
    this.heartbeats.set(name, hb);

    const tick = async (): Promise<void> => {
      if (this.stopped) return;

      hb.running = true;
      hb.startedAt = Date.now();
      try {
        const result = await fn();
        hb.lastItems = result && typeof result.items === "number" ? result.items : 0;
        hb.lastError = null;
      } catch (err) {
        hb.errors += 1;
        hb.lastError = (err as Error).message;
        log.error("loop tick failed", { loop: name, err });
      } finally {
        hb.finishedAt = Date.now();
        hb.lastDurationMs = hb.finishedAt - (hb.startedAt ?? hb.finishedAt);
        hb.runs += 1;
        hb.running = false;
      }

      if (!this.stopped) {
        const delay = nextDelay();
        hb.intervalMs = delay; // hot-reloaded cadence shows up in /health's freshness window too
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          void tick();
        }, delay);
        this.timers.add(timer);
      }
    };

    log.info("loop started", { loop: name, intervalMs: nextDelay() });
    void tick();
  }

  /** Snapshot of all loop heartbeats (consumed by the health server). */
  getHeartbeats(): Heartbeat[] {
    return [...this.heartbeats.values()];
  }

  /** Stop scheduling new ticks. In-flight ticks finish on their own. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    log.info("scheduler stopped");
  }
}
