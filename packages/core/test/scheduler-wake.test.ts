import { describe, it, expect, afterEach } from "vitest";
import { Scheduler } from "../src/scheduler.js";
import { onGraphMutation, emitGraphMutation, resetGraphMutationListeners } from "../src/events.js";

/**
 * §2.4 event-driven lite: Scheduler.wake semantics (prompt tick, coalescing, non-overlap) and the
 * in-process graph-mutation bus. Pure timing tests — no DB, no LLM. Intervals are chosen far apart
 * (60s cadence vs <300ms assertions) so wall-clock jitter can't flake them.
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let scheduler: Scheduler;
afterEach(() => {
  scheduler?.stop();
  resetGraphMutationListeners();
});

describe("Scheduler.wake", () => {
  it("pulls the next tick forward instead of waiting out the interval", async () => {
    let runs = 0;
    scheduler = new Scheduler();
    scheduler.startLoop("x", 60_000, async () => {
      runs++;
    });
    await sleep(50); // initial immediate tick
    expect(runs).toBe(1);

    expect(scheduler.wake("x", 10)).toBe(true);
    await sleep(150);
    expect(runs).toBe(2); // ran ~10ms after the wake, not 60s later
  });

  it("coalesces a burst of wakes into ONE extra tick and counts them all", async () => {
    let runs = 0;
    scheduler = new Scheduler();
    scheduler.startLoop("x", 60_000, async () => {
      runs++;
    });
    await sleep(50);
    expect(runs).toBe(1);

    scheduler.wake("x", 50);
    scheduler.wake("x", 50);
    scheduler.wake("x", 50);
    await sleep(250);
    expect(runs).toBe(2); // one prompt tick, not three
    expect(scheduler.getHeartbeats().find((h) => h.name === "x")?.wakes).toBe(3);
  });

  it("a wake during a running tick reruns AFTER it finishes (never overlaps)", async () => {
    let running = 0;
    let maxConcurrent = 0;
    let runs = 0;
    scheduler = new Scheduler();
    scheduler.startLoop("x", 60_000, async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await sleep(100);
      running--;
      runs++;
    });
    await sleep(30); // inside the first (100ms) tick
    scheduler.wake("x", 10);
    await sleep(300);
    expect(runs).toBe(2); // the mid-run wake produced exactly one prompt rerun
    expect(maxConcurrent).toBe(1); // non-overlap invariant held
  });

  it("is a safe no-op for unknown loops and stopped schedulers", async () => {
    scheduler = new Scheduler();
    expect(scheduler.wake("nope", 10)).toBe(false);
    let runs = 0;
    scheduler.startLoop("x", 60_000, async () => {
      runs++;
    });
    await sleep(50);
    scheduler.stop();
    expect(scheduler.wake("x", 0)).toBe(false);
    await sleep(80);
    expect(runs).toBe(1); // nothing fired after stop
  });
});

describe("graph-mutation event bus", () => {
  it("delivers to subscribers, honors unsubscribe, and survives a throwing listener", () => {
    const got: string[] = [];
    const off = onGraphMutation((source) => got.push(source));
    onGraphMutation(() => {
      throw new Error("bad listener");
    });
    const got2: string[] = [];
    onGraphMutation((source) => got2.push(source));

    emitGraphMutation("doc-1"); // must not throw despite the bad listener
    expect(got).toEqual(["doc-1"]);
    expect(got2).toEqual(["doc-1"]); // listeners AFTER the thrower still ran

    off();
    emitGraphMutation("doc-2");
    expect(got).toEqual(["doc-1"]);
    expect(got2).toEqual(["doc-1", "doc-2"]);
  });
});
