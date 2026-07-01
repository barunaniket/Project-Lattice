import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { learningStats, revertTrend } from "../src/learning-stats.js";
import { detectStaleFacts } from "../src/insights/detectors.js";
import {
  renderKnowledgeReport,
  generateKnowledgeReport,
  latestKnowledgeReport,
  runKnowledgeReport,
  type ReportInputs,
} from "../src/insights/report.js";
import type { Situation } from "../src/insights/detectors.js";
import type { LearningStats } from "../src/learning-stats.js";
import { config } from "../src/config.js";

/**
 * D7 (learning stats) + D1 (proactive staleness) + D6 (knowledge report). Pure tests run everywhere;
 * DB tests are gated (throwaway Memgraph). No LLM anywhere — the report is deterministic by design.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const LEARNING_FIXTURE: LearningStats = {
  aliases: { total: 12, last7d: 4 },
  keywords: { tracked: 9, promoted: 3, promotedLast7d: 1 },
  revertLessons: 2,
  patterns: { open: 1, accepted: 2, dismissed: 0 },
  heals: { last7d: 8, prior7d: 10 },
  revertRate: { overall: 0.05, last7d: 0.03, prior7d: 0.08, trend: "improving" },
  generatedAt: 1,
};

const sit = (kind: Situation["kind"], title: string, text: string): Situation => ({
  kind,
  key: `${kind}:x`,
  title,
  entityIds: ["x"],
  evidence: [{ text, confidence: 0.7 }],
  needsExternal: false,
});

describe("learning + report (pure logic)", () => {
  it("revertTrend reads week-over-week direction, staying silent without data", () => {
    expect(revertTrend(0.03, 0.08)).toBe("improving");
    expect(revertTrend(0.08, 0.03)).toBe("worsening");
    expect(revertTrend(0.05, 0.05)).toBe("flat");
    expect(revertTrend(null, 0.1)).toBeNull();
    expect(revertTrend(0.1, null)).toBeNull();
  });

  it("renders every digest section with grounded items", () => {
    const inputs: ReportInputs = {
      dateIso: "2026-07-02",
      periodDays: 7,
      gaps: [sit("risk_unowned", "Payment Gateway has no assigned owner", "No one is accountable for it.")],
      risks: [sit("risk_spof", "Dana owns 6 systems", "Single point of failure.")],
      disagreements: [
        {
          id: "contra_1",
          kind: "reciprocal",
          status: "open",
          edgeType: "OVERRIDES",
          aId: "rest",
          aLabel: "REST Standard",
          bId: "grpc",
          bLabel: "gRPC Standard",
          createdAt: Date.parse("2026-06-28"),
          resolvedAt: null,
          resolution: null,
          resolvedBy: null,
          reasoning: null,
          arguments: [
            { side: "a", position: "Eng: REST replaces gRPC", reasoning: null, authority: 0.5, documentDate: null, edgeRef: null },
            { side: "b", position: "Platform: gRPC replaces REST", reasoning: null, authority: 0.5, documentDate: null, edgeRef: null },
          ],
        },
      ],
      stale: [sit("stale_fact", "Sam RESPONSIBLE_FOR Billing may be stale (87d vs median 42d)", "Outlived the median 2.1x.")],
      learning: LEARNING_FIXTURE,
    };
    const md = renderKnowledgeReport(inputs);
    expect(md).toContain("# Knowledge report — 2026-07-02");
    expect(md).toContain("What we should know but don't (1)");
    expect(md).toContain("Payment Gateway has no assigned owner");
    expect(md).toContain("Where the company disagrees with itself (1)");
    expect(md).toContain("Eng: REST replaces gRPC");
    expect(md).toContain("Platform: gRPC replaces REST");
    expect(md).toContain("Probably stale — re-confirm (1)");
    expect(md).toContain("**12** total (+4 this week)");
    expect(md).toContain("3.0% this week vs 8.0% last week (improving)");
  });

  it("renders honest empty-state lines when there is nothing to report", () => {
    const md = renderKnowledgeReport({
      dateIso: "2026-07-02",
      periodDays: 7,
      gaps: [],
      risks: [],
      disagreements: [],
      stale: [],
      learning: { ...LEARNING_FIXTURE, revertRate: { overall: null, last7d: null, prior7d: null, trend: null } },
    });
    expect(md).toContain("No unowned systems detected");
    expect(md).toContain("No open disagreements");
    expect(md).toContain("Nothing has outlived its measured lifespan");
    expect(md).toContain("no signal yet");
  });
});

describe.skipIf(!runDb)("learning + report (integration)", () => {
  const now = Date.now();
  const DAY = 24 * 60 * 60_000;

  async function cleanup(): Promise<void> {
    // Throwaway DB: wipe the learning stores wholesale (learningStats counts label-wide, not by prefix).
    for (const stmt of [
      `MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_lr_' DETACH DELETE n`,
      `MATCH (a:EntityAlias) DELETE a`,
      `MATCH (k:LearnedKeyword) DELETE k`,
      `MATCH (rl:RevertLesson) DELETE rl`,
      `MATCH (p:ProposedPattern) DELETE p`,
      `MATCH (e:HealEvent) DELETE e`,
      `MATCH (r:KnowledgeReport) DELETE r`,
      `MATCH (d:DecayStat { key: 'RESPONSIBLE_FOR|comms' }) DELETE d`,
    ]) {
      await withSession((s) => s.run(stmt));
    }
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("learningStats aggregates every learning store with a week-over-week revert trend", async () => {
    await withSession((s) =>
      s.run(
        `
        CREATE (:EntityAlias { alias: 'the auth svc', canonical_id: 'auth', canonical_label: 'Auth Service', updated_at: $recent })
        CREATE (:EntityAlias { alias: 'ehr sys', canonical_id: 'ehr', canonical_label: 'EHR', updated_at: $old })
        CREATE (:LearnedKeyword { word: 'deprecates', count: 5, promoted: true, updated_at: $recent })
        CREATE (:LearnedKeyword { word: 'migrated', count: 5, promoted: true, updated_at: $old })
        CREATE (:LearnedKeyword { word: 'huddle', count: 1, promoted: false, updated_at: $old })
        CREATE (:RevertLesson { target_ref: 'x|OVERRIDES|y', kind: 'timeline', ts: $recent })
        CREATE (:ProposedPattern { name: 'p1', status: 'open' })
        CREATE (:ProposedPattern { name: 'p2', status: 'accepted' })
        // Last 7d: 4 heals, 1 reverted (25%). Prior 7d: 2 heals, 1 reverted (50%) -> improving.
        CREATE (:HealEvent { id: 'h1', kind: 'dedup', ts: $recent, reverted: false })
        CREATE (:HealEvent { id: 'h2', kind: 'dedup', ts: $recent, reverted: false })
        CREATE (:HealEvent { id: 'h3', kind: 'timeline', ts: $recent, reverted: false })
        CREATE (:HealEvent { id: 'h4', kind: 'timeline', ts: $recent, reverted: true })
        CREATE (:HealEvent { id: 'h5', kind: 'dedup', ts: $prior, reverted: false })
        CREATE (:HealEvent { id: 'h6', kind: 'dedup', ts: $prior, reverted: true })
        `,
        { recent: now - 1 * DAY, old: now - 20 * DAY, prior: now - 10 * DAY }
      )
    );

    const stats = await learningStats();
    expect(stats.aliases).toEqual({ total: 2, last7d: 1 });
    expect(stats.keywords).toEqual({ tracked: 3, promoted: 2, promotedLast7d: 1 });
    expect(stats.revertLessons).toBe(1);
    expect(stats.patterns).toEqual({ open: 1, accepted: 1, dismissed: 0 });
    expect(stats.heals).toEqual({ last7d: 4, prior7d: 2 });
    expect(stats.revertRate.last7d).toBeCloseTo(0.25);
    expect(stats.revertRate.prior7d).toBeCloseTo(0.5);
    expect(stats.revertRate.trend).toBe("improving");
  });

  it("detectStaleFacts flags only facts that outlived their type's measured median", async () => {
    const todayIso = new Date(now).toISOString().slice(0, 10);
    await withSession((s) =>
      s.run(
        `
        MERGE (d:DecayStat { key: 'RESPONSIBLE_FOR|comms' })
        SET d.type = 'RESPONSIBLE_FOR', d.source_class = 'comms', d.median_days = 30, d.n = 6
        CREATE (p:LatticeNode { id: 'test_lr_sam', type: 'Person', label: 'Sam', status: 'active' })
        CREATE (b:LatticeNode { id: 'test_lr_billing', type: 'System', label: 'Billing', status: 'active' })
        CREATE (p)-[:CONNECTION { type: 'RESPONSIBLE_FOR', source_class: 'comms',
          valid_from: '2025-06-01', valid_to: $inf, document_date: '2025-06-01', doc_ts: 1 }]->(b)
        CREATE (p2:LatticeNode { id: 'test_lr_ana', type: 'Person', label: 'Ana', status: 'active' })
        CREATE (b2:LatticeNode { id: 'test_lr_search', type: 'System', label: 'Search', status: 'active' })
        CREATE (p2)-[:CONNECTION { type: 'RESPONSIBLE_FOR', source_class: 'comms',
          valid_from: $today, valid_to: $inf, document_date: $today, doc_ts: 2 }]->(b2)
        `,
        { inf: config.validToInfinity, today: todayIso }
      )
    );

    const stale = await detectStaleFacts();
    const keys = stale.map((s) => s.key);
    expect(keys).toContain("stale_fact:test_lr_sam|RESPONSIBLE_FOR|test_lr_billing");
    expect(keys).not.toContain("stale_fact:test_lr_ana|RESPONSIBLE_FOR|test_lr_search");
    const hit = stale.find((s) => s.key.includes("test_lr_sam"))!;
    expect(hit.evidence[0].text).toContain("median lifespan");
    expect(hit.needsExternal).toBe(false);
  });

  it("generates, persists, and period-gates the knowledge report", async () => {
    expect(await runKnowledgeReport()).toBe(1); // nothing yet -> generate
    expect(await runKnowledgeReport()).toBe(0); // fresh -> gated until reportPeriodDays elapse

    const latest = await latestKnowledgeReport();
    expect(latest).not.toBeNull();
    expect(latest!.markdown).toContain("# Knowledge report");
    expect(latest!.markdown).toContain("What the brain learned");
    // The stale fact seeded above flows straight into the digest.
    expect(latest!.counts.staleFacts).toBeGreaterThan(0);
    expect(latest!.markdown).toContain("Sam"); // the seeded stale fact lands in the digest, grounded
  });
});
