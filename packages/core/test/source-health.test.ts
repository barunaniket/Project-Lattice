import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initSchema, closeDriver } from "../src/db.js";
import { recordSourceRun, listSourceHealth, resetSourceHealth } from "../src/source-health.js";

/**
 * Source health (T5) — durable per-source import status. Store logic only, so the whole suite is
 * gated behind LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph). No LLM.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("source health (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await resetSourceHealth();
  });

  afterAll(async () => {
    await resetSourceHealth();
    await closeDriver();
  });

  it("tracks runs, failures, consecutive-failure streaks, and doc totals per source", async () => {
    await recordSourceRun({ source: "slack", ok: true, docs: 10, detail: "2 channels, 10 docs" });
    await recordSourceRun({ source: "slack", ok: false, detail: "export dir missing" });
    await recordSourceRun({ source: "slack", ok: false, detail: "export dir missing" });

    let slack = (await listSourceHealth()).find((s) => s.source === "slack")!;
    expect(slack.runs).toBe(3);
    expect(slack.failures).toBe(2);
    expect(slack.consecutiveFailures).toBe(2);
    expect(slack.totalDocs).toBe(10);
    expect(slack.lastOkAt).not.toBe(null);
    expect(slack.lastDetail).toBe("export dir missing");

    // A success resets the streak and bumps totals.
    await recordSourceRun({ source: "slack", ok: true, docs: 5, detail: "recovered" });
    slack = (await listSourceHealth()).find((s) => s.source === "slack")!;
    expect(slack.consecutiveFailures).toBe(0);
    expect(slack.totalDocs).toBe(15);
  });

  it("keeps sources independent and ignores empty source ids", async () => {
    await recordSourceRun({ source: "notion", ok: true, docs: 3 });
    await recordSourceRun({ source: "  ", ok: true, docs: 99 }); // silently dropped
    const sources = await listSourceHealth();
    expect(sources.some((s) => s.source === "notion")).toBe(true);
    expect(sources.some((s) => s.source.trim() === "")).toBe(false);
    const notion = sources.find((s) => s.source === "notion")!;
    expect(notion.runs).toBe(1);
  });
});
