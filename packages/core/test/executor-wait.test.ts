import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initSchema, closeDriver } from "../src/db.js";
import { proposeProcedure, setProcedureStatus, resetProcedures } from "../src/skills/procedure.js";
import { setProcedureSteps } from "../src/skills/steps.js";
import { startRun, advanceRun, resumeDueRuns } from "../src/skills/executor.js";
import { resetProcedureRuns } from "../src/skills/execution-store.js";

/**
 * D3 v3 — WAIT mode: durable multi-day timed waits in the executor. DB-gated (throwaway Memgraph);
 * no LLM anywhere (INFORM/WAIT steps never call one; the confidence gate passes via a high proposed
 * confidence with the identity calibration curve).
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const HOUR = 60 * 60_000;

async function makeProcedure(name: string, wait: string): Promise<void> {
  await proposeProcedure({ name, trigger: "test trigger", steps: ["a", "b"], confidence: 0.95 });
  await setProcedureStatus(name, "confirmed");
  await setProcedureSteps(name, [
    { order: 1, mode: "INFORM", text: "starting" },
    { order: 2, mode: "WAIT", text: "cooling-off period", wait },
    { order: 3, mode: "INFORM", text: "done waiting" },
  ]);
}

describe.skipIf(!runDb)("executor WAIT mode (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await resetProcedureRuns();
    await resetProcedures();
  });

  afterAll(async () => {
    await resetProcedureRuns();
    await resetProcedures();
    await closeDriver();
  });

  it("parks the run durably, ignores early sweeps, and resumes when due", async () => {
    await makeProcedure("test-wait-basic", "+1h");
    const started = await startRun("test-wait-basic");
    expect(started.run.status).toBe("waiting");
    expect(started.run.wakeAt).not.toBe(null);
    expect(started.prompt).toContain("Waiting until");

    expect(await resumeDueRuns(Date.now())).toBe(0); // not due yet
    expect(await resumeDueRuns(Date.now() + 2 * HOUR)).toBe(1); // due -> resumes and finishes

    const after = await advanceRun(started.run.id).catch(() => null); // terminal: advance is a no-op view
    expect(after?.run.status).toBe("completed");
    const statuses = after!.run.history.map((h) => h.status);
    expect(statuses).toContain("waiting");
    expect(statuses).toContain("woke");
  });

  it("a human can cut the wait short by advancing", async () => {
    await makeProcedure("test-wait-cut", "+1h");
    const started = await startRun("test-wait-cut");
    expect(started.run.status).toBe("waiting");

    const cut = await advanceRun(started.run.id, "no need to wait");
    expect(cut.run.status).toBe("completed");
    expect(cut.run.wakeAt).toBe(null);
    expect(cut.run.history.some((h) => h.status === "woke" && h.detail.includes("cut short"))).toBe(true);
  });

  it("an invalid wait duration defers to a human instead of guessing", async () => {
    await makeProcedure("test-wait-bad", "sometime next week");
    const started = await startRun("test-wait-bad");
    expect(started.run.status).toBe("awaiting_human");
    expect(started.prompt).toContain("invalid WAIT duration");
    // Advancing re-attempts the same step; still invalid -> still deferred, never a silent skip.
    const again = await advanceRun(started.run.id);
    expect(again.run.status).toBe("awaiting_human");
  });
});
