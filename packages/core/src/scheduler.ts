/**
 * Non-overlapping loop scheduler with heartbeats, graceful shutdown — and event wakes (§2.4).
 *
 * Replaces the original `setInterval(async () => ...)` pattern, which could re-enter
 * (a second tick firing while the previous async body was still running). Here each loop
 * awaits its body fully, THEN schedules the next tick via setTimeout — so a slow cycle
 * delays the next one instead of overlapping it.
 *
 * `wake(name, debounceMs)` lets an event (e.g. an ingest commit) pull a loop's next tick forward
 * instead of waiting out the full interval — the heal loop reacts in ~1s instead of up to 60s, and
 * the interval timer remains as the catch-up sweep. Wake semantics preserve every invariant:
 *   - never overlaps: a wake during a running tick only flags a prompt RE-run after it finishes.
 *   - coalesces: any number of wakes inside the debounce window produce ONE extra tick.
 *   - debounced: the tick fires debounceMs after the first wake, batching a burst of commits.
 *
 * Each loop records a heartbeat (last start/finish, duration, run count, error count,
 * last item count, wakes received) that the health server reads to detect stalls.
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
  /** Event wakes received (§2.4) — how often this loop was pulled forward instead of polled. */
  wakes: number;
}

export interface LoopResult {
  /** Optional count of items processed this tick (for metrics). */
  items?: number;
}

type LoopFn = () => Promise<LoopResult | void>;

interface LoopState {
  hb: Heartbeat;
  timer: NodeJS.Timeout | null;
  /** The pending timer is a short wake timer — further wakes coalesce into it. */
  wakePending: boolean;
  /** A wake arrived mid-run — rerun promptly (after wakeDelayMs) once the tick finishes. */
  wakeRequested: boolean;
  wakeDelayMs: number;
  tick: () => Promise<void>;
}

export class Scheduler {
  private readonly loops = new Map<string, LoopState>();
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
      wakes: 0,
    };

    const state: LoopState = {
      hb,
      timer: null,
      wakePending: false,
      wakeRequested: false,
      wakeDelayMs: 0,
      tick: async () => {
        if (this.stopped) return;
        state.timer = null;
        state.wakePending = false;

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
          let delay: number;
          try {
            delay = nextDelay();
            hb.intervalMs = delay; // hot-reloaded cadence shows up in /health's freshness window too
            // A wake arrived mid-run: the tick that just finished started BEFORE the mutation that
            // woke us, so rerun promptly instead of waiting out the full interval.
            if (state.wakeRequested) {
              state.wakeRequested = false;
              delay = Math.min(delay, state.wakeDelayMs);
              state.wakePending = true;
            }
          } catch (err) {
            // nextDelay() reads a (possibly hot-reloaded) config thunk. If it ever throws, the loop must
            // NOT die silently — fall back to a safe interval so this 24×7 loop keeps rescheduling.
            log.error("loop reschedule failed; using fallback interval", { loop: name, err });
            delay = 60_000;
          }
          state.timer = setTimeout(() => void state.tick(), delay);
        }
      },
    };
    this.loops.set(name, state);

    log.info("loop started", { loop: name, intervalMs: nextDelay() });
    void state.tick();
  }

  /**
   * Pull a loop's next tick forward (event wake, §2.4). Returns false for an unknown loop or a
   * stopped scheduler — callers never need to care. Any number of wakes inside the debounce window
   * coalesce into one prompt tick; non-overlap is preserved (a mid-run wake reruns after the tick
   * finishes).
   */
  wake(name: string, debounceMs = 0): boolean {
    const state = this.loops.get(name);
    if (!state || this.stopped) return false;
    state.hb.wakes += 1;
    const delay = Math.max(0, debounceMs);

    if (state.hb.running) {
      state.wakeRequested = true;
      state.wakeDelayMs = delay;
      return true;
    }
    if (state.wakePending) return true; // a wake tick is already imminent — coalesce
    if (state.timer !== null) clearTimeout(state.timer);
    state.wakePending = true;
    state.timer = setTimeout(() => void state.tick(), delay);
    return true;
  }

  /** Snapshot of all loop heartbeats (consumed by the health server). */
  getHeartbeats(): Heartbeat[] {
    return [...this.loops.values()].map((s) => s.hb);
  }

  /** Stop scheduling new ticks. In-flight ticks finish on their own. */
  stop(): void {
    this.stopped = true;
    for (const state of this.loops.values()) {
      if (state.timer !== null) clearTimeout(state.timer);
      state.timer = null;
    }
    log.info("scheduler stopped");
  }
}
