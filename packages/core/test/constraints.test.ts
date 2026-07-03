import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import {
  parseConstraintRule,
  violationKey,
  createConstraint,
  listConstraints,
  setConstraintEnabled,
  deleteConstraint,
  runConstraintSweep,
  listViolations,
  openViolationCount,
} from "../src/healers/constraints.js";
import { renderKnowledgeReport } from "../src/insights/report.js";
import type { LearningStats } from "../src/learning-stats.js";
import { config } from "../src/config.js";

/**
 * §2.5 formal integrity constraints. Pure-logic tests (rule validation, keys, digest rendering) run
 * everywhere; the DB-backed suite is gated behind LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph). None
 * of these call an LLM — the whole layer is deterministic by design.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe("constraint rules (pure logic)", () => {
  it("accepts a well-formed required_edge rule", () => {
    const r = parseConstraintRule({
      kind: "required_edge",
      nodeType: "System",
      edgeType: "RESPONSIBLE_FOR",
      direction: "in",
    });
    expect("rule" in r).toBe(true);
  });

  it("accepts forbidden_edge with wildcards and cardinality_max", () => {
    expect(
      "rule" in parseConstraintRule({ kind: "forbidden_edge", sourceType: "*", targetType: "Person", edgeType: "DEPENDS_ON" })
    ).toBe(true);
    expect(
      "rule" in parseConstraintRule({ kind: "cardinality_max", targetType: "*", edgeType: "RESPONSIBLE_FOR", maxActive: 1 })
    ).toBe(true);
  });

  it("rejects unknown node/edge types loudly (a typo must not silently match nothing)", () => {
    const badEdge = parseConstraintRule({
      kind: "required_edge",
      nodeType: "System",
      edgeType: "OWNZ",
      direction: "in",
    });
    expect("error" in badEdge && badEdge.error).toMatch(/unknown edgeType/);

    const badNode = parseConstraintRule({
      kind: "required_edge",
      nodeType: "Systm",
      edgeType: "RESPONSIBLE_FOR",
      direction: "out",
    });
    expect("error" in badNode && badNode.error).toMatch(/unknown nodeType/);
  });

  it("rejects a wildcard nodeType on required_edge (every-node rules are never real)", () => {
    const r = parseConstraintRule({ kind: "required_edge", nodeType: "*", edgeType: "TRIGGERS", direction: "out" });
    expect("error" in r).toBe(true);
  });

  it("rejects malformed shapes with a readable message", () => {
    const r = parseConstraintRule({ kind: "required_edge", nodeType: "System" });
    expect("error" in r).toBe(true);
    expect("error" in parseConstraintRule({ kind: "nope" })).toBe(true);
    expect("error" in parseConstraintRule(null)).toBe(true);
  });

  it("violation keys are stable per (constraint, subject)", () => {
    expect(violationKey("c1", "node_a")).toBe("c1|node_a");
    expect(violationKey("c1", "a->b")).not.toBe(violationKey("c2", "a->b"));
  });
});

describe("knowledge report renders violations (pure logic)", () => {
  const learning: LearningStats = {
    aliases: { total: 0, last7d: 0 },
    keywords: { tracked: 0, promoted: 0, promotedLast7d: 0 },
    revertLessons: 0,
    patterns: { open: 0, accepted: 0, dismissed: 0 },
    heals: { last7d: 0, prior7d: 0 },
    revertRate: { overall: null, last7d: null, prior7d: null, trend: null },
    generatedAt: 0,
  };
  const base = { dateIso: "2026-07-03", periodDays: 7, gaps: [], risks: [], disagreements: [], stale: [], learning };

  it("renders the section with each violation line when provided", () => {
    const md = renderKnowledgeReport({
      ...base,
      violations: [
        {
          id: "v1",
          key: "c1|payment_gateway",
          constraintId: "c1",
          constraintName: "system-has-owner",
          severity: "warning",
          summary: 'System "Payment Gateway" has no active RESPONSIBLE_FOR (in) relationship',
          status: "open",
          firstSeen: 0,
          lastSeen: 0,
        },
      ],
    });
    expect(md).toContain("## Business-rule violations (1)");
    expect(md).toContain("[warning] system-has-owner");
    expect(md).toContain("Payment Gateway");
  });

  it("omits the section entirely for pre-constraints callers", () => {
    expect(renderKnowledgeReport(base)).not.toContain("Business-rule violations");
  });
});

describe.skipIf(!runDb)("constraint sweep (integration)", () => {
  const SYS = "test_constraint_sys";
  const OWNER = "test_constraint_owner";
  const NAME = "test-system-has-owner";

  async function cleanup(): Promise<void> {
    await withSession((s) =>
      s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_constraint' DETACH DELETE n`)
    );
    await deleteConstraint(NAME);
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("detects, persists, and auto-resolves a required_edge violation end to end", async () => {
    // An active System with no owner.
    await withSession((s) =>
      s.run(
        `CREATE (:LatticeNode { id: $sys, type: 'System', label: 'Test Constraint System', status: 'active' })`,
        { sys: SYS }
      )
    );
    const created = await createConstraint({
      name: NAME,
      rule: { kind: "required_edge", nodeType: "System", edgeType: "RESPONSIBLE_FOR", direction: "in" },
      severity: "error",
    });
    expect(created.ok).toBe(true);

    await runConstraintSweep();
    let open = (await listViolations("open")).filter((v) => v.key.includes(SYS));
    expect(open.length).toBe(1);
    expect(open[0].severity).toBe("error");
    expect(open[0].summary).toContain("Test Constraint System");

    // Fix the graph: give the system an active owner -> the next sweep auto-resolves.
    await withSession((s) =>
      s.run(
        `CREATE (p:LatticeNode { id: $owner, type: 'Person', label: 'Test Owner', status: 'active' })
         WITH p MATCH (sys:LatticeNode { id: $sys })
         CREATE (p)-[:CONNECTION { type: 'RESPONSIBLE_FOR', valid_from: '2026-01-01', valid_to: $inf }]->(sys)`,
        { owner: OWNER, sys: SYS, inf: config.validToInfinity }
      )
    );
    await runConstraintSweep();
    open = (await listViolations("open")).filter((v) => v.key.includes(SYS));
    expect(open.length).toBe(0);
    const resolved = (await listViolations("resolved")).filter((v) => v.key.includes(SYS));
    expect(resolved.length).toBe(1);
  });

  it("disabling a constraint resolves its open violations and stops evaluation", async () => {
    // Re-break the rule: retire the ownership edge.
    await withSession((s) =>
      s.run(
        `MATCH (:LatticeNode { id: $owner })-[r:CONNECTION]->(:LatticeNode { id: $sys })
         SET r.valid_to = '2026-06-01'`,
        { owner: OWNER, sys: SYS }
      )
    );
    await runConstraintSweep();
    expect((await listViolations("open")).filter((v) => v.key.includes(SYS)).length).toBe(1);

    expect(await setConstraintEnabled(NAME, false)).toBe(true);
    expect((await listViolations("open")).filter((v) => v.key.includes(SYS)).length).toBe(0);

    await runConstraintSweep(); // disabled -> not evaluated -> stays resolved
    expect((await listViolations("open")).filter((v) => v.key.includes(SYS)).length).toBe(0);
  });

  it("lists definitions and counts open violations", async () => {
    const all = await listConstraints();
    expect(all.some((c) => c.name === NAME && c.enabled === false)).toBe(true);
    expect(typeof (await openViolationCount())).toBe("number");
  });
});
