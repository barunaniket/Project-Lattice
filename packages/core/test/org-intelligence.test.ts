import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { detectChangeVelocity, detectKnowledgeSilos, detectInfoFlowLag } from "../src/insights/detectors.js";
import { findExperts } from "../src/insights/expertise.js";
import { situationBuckets } from "../src/insights/report.js";
import type { Situation } from "../src/insights/detectors.js";
import { config } from "../src/config.js";

/**
 * D2 organizational intelligence: change velocity + expertise finding. Bucket routing is pure; the
 * detectors themselves are Cypher over the bitemporal graph, gated behind LATTICE_RUN_DB_TESTS=1.
 * No LLM anywhere — both signals are deterministic by design.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe("situation buckets (pure logic)", () => {
  const sit = (kind: Situation["kind"]): Situation => ({
    kind,
    key: `${kind}:x`,
    title: kind,
    entityIds: ["x"],
    evidence: [],
    needsExternal: false,
  });

  it("routes the D2 meta-layer signals into the digest's risks section", () => {
    const buckets = situationBuckets([
      sit("risk_unowned"),
      sit("risk_spof"),
      sit("conflict_ownership"),
      sit("change_velocity"),
      sit("knowledge_silo"),
      sit("info_flow_lag"),
      sit("stale_fact"),
      sit("trend_watch"), // advisor-only, not in the digest
    ]);
    expect(buckets.gaps.map((s) => s.kind)).toEqual(["risk_unowned"]);
    expect(buckets.risks.map((s) => s.kind)).toEqual([
      "risk_spof",
      "conflict_ownership",
      "change_velocity",
      "knowledge_silo",
      "info_flow_lag",
    ]);
    expect(buckets.stale.map((s) => s.kind)).toEqual(["stale_fact"]);
  });
});

describe.skipIf(!runDb)("D2 detectors (integration)", () => {
  const iso = (daysAgo: number): string => new Date(Date.now() - daysAgo * 24 * 60 * 60_000).toISOString().slice(0, 10);

  async function cleanup(): Promise<void> {
    await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_d2' DETACH DELETE n`));
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();

    // A churning system: 2 asserted + 2 retired edges inside the window (4 changes >= threshold),
    // and a calm one with a single old fact. Owners: Dana current, Sam past (retired edge).
    await withSession((s) =>
      s.run(
        `
        CREATE (sys:LatticeNode { id: 'test_d2_sys', type: 'System', label: 'Test D2 Payment Flow', status: 'active' })
        CREATE (calm:LatticeNode { id: 'test_d2_calm', type: 'System', label: 'Test D2 Calm System', status: 'active' })
        CREATE (dana:LatticeNode { id: 'test_d2_dana', type: 'Person', label: 'Test D2 Dana', status: 'active' })
        CREATE (sam:LatticeNode { id: 'test_d2_sam', type: 'Person', label: 'Test D2 Sam', status: 'active' })
        CREATE (dep:LatticeNode { id: 'test_d2_dep', type: 'System', label: 'Test D2 Ledger', status: 'active' })
        CREATE (dana)-[:CONNECTION { type: 'RESPONSIBLE_FOR', valid_from: $recent, valid_to: $inf }]->(sys)
        CREATE (sam)-[:CONNECTION { type: 'RESPONSIBLE_FOR', valid_from: $old, valid_to: $recent }]->(sys)
        CREATE (sys)-[:CONNECTION { type: 'DEPENDS_ON', valid_from: $recent, valid_to: $inf }]->(dep)
        CREATE (sys)-[:CONNECTION { type: 'HAS_RULE', valid_from: $old, valid_to: $recent2 }]->(dep)
        CREATE (dana)-[:CONNECTION { type: 'RESPONSIBLE_FOR', valid_from: $ancient, valid_to: $inf }]->(calm)
        `,
        { recent: iso(5), recent2: iso(3), old: iso(200), ancient: iso(400), inf: config.validToInfinity }
      )
    );

    // Silo: 4 active facts, ALL comms-sourced. Lag: a comms fact 40 days fresher than the doc fact.
    // A diversified control entity has both classes at similar freshness.
    await withSession((s) =>
      s.run(
        `
        CREATE (silo:LatticeNode { id: 'test_d2_silo', type: 'System', label: 'Test D2 Retry Logic', status: 'active' })
        CREATE (a:LatticeNode { id: 'test_d2_a', type: 'System', label: 'Test D2 A', status: 'active' })
        CREATE (b:LatticeNode { id: 'test_d2_b', type: 'System', label: 'Test D2 B', status: 'active' })
        CREATE (c:LatticeNode { id: 'test_d2_c', type: 'System', label: 'Test D2 C', status: 'active' })
        CREATE (d:LatticeNode { id: 'test_d2_d', type: 'Person', label: 'Test D2 D', status: 'active' })
        CREATE (silo)-[:CONNECTION { type: 'DEPENDS_ON', source_class: 'comms', valid_from: $recent, valid_to: $inf }]->(a)
        CREATE (silo)-[:CONNECTION { type: 'DEPENDS_ON', source_class: 'comms', valid_from: $recent, valid_to: $inf }]->(b)
        CREATE (silo)-[:CONNECTION { type: 'TRIGGERS', source_class: 'comms', valid_from: $recent, valid_to: $inf }]->(c)
        CREATE (d)-[:CONNECTION { type: 'RESPONSIBLE_FOR', source_class: 'comms', valid_from: $recent, valid_to: $inf }]->(silo)
        CREATE (lag:LatticeNode { id: 'test_d2_lag', type: 'System', label: 'Test D2 Lagging Wiki', status: 'active' })
        CREATE (lag)-[:CONNECTION { type: 'DEPENDS_ON', source_class: 'comms', doc_ts: $freshTs, valid_from: $recent, valid_to: $inf }]->(a)
        CREATE (lag)-[:CONNECTION { type: 'HAS_RULE', source_class: 'doc', doc_ts: $staleTs, valid_from: $old, valid_to: $inf }]->(b)
        CREATE (even:LatticeNode { id: 'test_d2_even', type: 'System', label: 'Test D2 Even', status: 'active' })
        CREATE (even)-[:CONNECTION { type: 'DEPENDS_ON', source_class: 'comms', doc_ts: $freshTs, valid_from: $recent, valid_to: $inf }]->(a)
        CREATE (even)-[:CONNECTION { type: 'HAS_RULE', source_class: 'doc', doc_ts: $freshTs, valid_from: $recent, valid_to: $inf }]->(b)
        `,
        {
          recent: iso(5),
          old: iso(45),
          freshTs: Date.now() - 5 * 24 * 60 * 60_000,
          staleTs: Date.now() - 45 * 24 * 60 * 60_000,
          inf: config.validToInfinity,
        }
      )
    );
  });

  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("change velocity flags the churning system, not the calm one", async () => {
    const found = await detectChangeVelocity();
    const mine = found.filter((s) => s.entityIds[0]?.startsWith("test_d2"));
    expect(mine.some((s) => s.entityIds[0] === "test_d2_sys")).toBe(true);
    expect(mine.some((s) => s.entityIds[0] === "test_d2_calm")).toBe(false);
    const hit = mine.find((s) => s.entityIds[0] === "test_d2_sys")!;
    expect(hit.kind).toBe("change_velocity");
    expect(hit.title).toContain("Test D2 Payment Flow");
  });

  it("expertise ranks the current owner above the past owner, but keeps the past owner", async () => {
    const view = await findExperts("Test D2 Payment Flow"); // by label, case-insensitive
    expect(view.entity?.id).toBe("test_d2_sys");
    const ids = view.experts.map((e) => e.id);
    expect(ids.indexOf("test_d2_dana")).toBeLessThan(ids.indexOf("test_d2_sam"));
    const dana = view.experts.find((e) => e.id === "test_d2_dana")!;
    const sam = view.experts.find((e) => e.id === "test_d2_sam")!;
    expect(dana.activeFacts).toBe(1);
    expect(sam.activeFacts).toBe(0);
    expect(sam.pastFacts).toBe(1); // institutional memory still ranks
    expect(dana.viaTypes).toContain("RESPONSIBLE_FOR");
  });

  it("returns entity: null for an unknown entity", async () => {
    const view = await findExperts("no such thing anywhere");
    expect(view.entity).toBe(null);
    expect(view.experts).toEqual([]);
  });

  it("knowledge silo flags the single-class entity, not the multi-class one", async () => {
    const found = await detectKnowledgeSilos();
    const mine = found.filter((s) => s.entityIds[0]?.startsWith("test_d2"));
    const silo = mine.find((s) => s.entityIds[0] === "test_d2_silo");
    expect(silo).toBeDefined();
    expect(silo!.title).toContain("comms");
    expect(mine.some((s) => s.entityIds[0] === "test_d2_even")).toBe(false); // two classes -> not a silo
  });

  it("info-flow lag flags the entity whose doc facts trail its comms facts", async () => {
    const found = await detectInfoFlowLag();
    const mine = found.filter((s) => s.entityIds[0]?.startsWith("test_d2"));
    const lag = mine.find((s) => s.entityIds[0] === "test_d2_lag");
    expect(lag).toBeDefined();
    expect(lag!.title).toContain("doc lags comms");
    expect(mine.some((s) => s.entityIds[0] === "test_d2_even")).toBe(false); // same freshness -> no lag
  });
});
