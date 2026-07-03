import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { initSchema, closeDriver } from "../src/db.js";
import {
  CORE_NODE_TYPES,
  CORE_EDGE_TYPES,
  normalizeTypeName,
  knownNodeType,
  knownEdgeType,
  peripheryTypes,
  recordOntologyMentions,
  proposeOntologyType,
  reviewOntologyType,
  refreshOntologyCache,
  listOntology,
  resetOntology,
  __setPeripheryForTest,
} from "../src/ontology.js";
import { sanitizeFragment, GraphFragmentSchema } from "../src/extractor.js";

/**
 * §2.1 ontology learning. Pure-logic tests (name hygiene, cache-backed validation, fragment
 * sanitization) run everywhere via the test-only cache setter; the DB-backed propose/approve loop is
 * gated behind LATTICE_RUN_DB_TESTS=1. No LLM anywhere.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

afterEach(() => __setPeripheryForTest(null)); // cold cache = core-only between tests

describe("ontology name hygiene (pure logic)", () => {
  it("normalizes edge names to UPPER_SNAKE and node names to PascalCase-ish", () => {
    expect(normalizeTypeName("edge", "works with")).toBe("WORKS_WITH");
    expect(normalizeTypeName("edge", "Reports-To")).toBe("REPORTS_TO");
    expect(normalizeTypeName("node", "team")).toBe("Team");
    expect(normalizeTypeName("node", "Vendor")).toBe("Vendor");
  });

  it("rejects garbage that could never be a type name", () => {
    expect(normalizeTypeName("node", "the team that owns billing")).toBe(null);
    expect(normalizeTypeName("edge", "")).toBe(null);
    expect(normalizeTypeName("node", "x".repeat(80))).toBe(null);
    expect(normalizeTypeName("node", "123abc")).toBe(null);
  });
});

describe("periphery-aware validation (pure logic)", () => {
  it("core types are always known; unknown types are not (cold cache)", () => {
    for (const t of CORE_NODE_TYPES) expect(knownNodeType(t)).toBe(true);
    for (const t of CORE_EDGE_TYPES) expect(knownEdgeType(t)).toBe(true);
    expect(knownNodeType("Team")).toBe(false);
    expect(knownEdgeType("WORKS_WITH")).toBe(false);
  });

  it("approved periphery types become known and GraphFragmentSchema accepts them", () => {
    __setPeripheryForTest({ node: ["Team"], edge: ["WORKS_WITH"] });
    expect(knownNodeType("Team")).toBe(true);
    expect(knownEdgeType("WORKS_WITH")).toBe(true);
    expect(peripheryTypes()).toEqual({ node: ["Team"], edge: ["WORKS_WITH"] });

    const parsed = GraphFragmentSchema.parse({
      document_date: "2026-07-03",
      nodes: [
        { id: "platform_team", type: "Team", label: "Platform Team" },
        { id: "billing", type: "System", label: "Billing" },
      ],
      edges: [{ source: "platform_team", target: "billing", type: "WORKS_WITH", description: "" }],
    });
    expect(parsed.nodes).toHaveLength(2);
  });

  it("GraphFragmentSchema still rejects unknown types (closed world preserved)", () => {
    expect(() =>
      GraphFragmentSchema.parse({
        document_date: "2026-07-03",
        nodes: [{ id: "x", type: "Team", label: "x" }],
        edges: [],
      })
    ).toThrow();
  });
});

describe("sanitizeFragment (pure logic)", () => {
  const raw = {
    document_date: "2026-07-03",
    nodes: [
      { id: "billing", type: "System", label: "Billing" },
      { id: "platform_team", type: "Team", label: "Platform Team" }, // unknown -> dropped
    ],
    edges: [
      // Endpoint (platform_team) dropped -> edge dropped with it.
      { source: "platform_team", target: "billing", type: "RESPONSIBLE_FOR", description: "owns billing" },
      // Unknown edge type between kept/absent endpoints -> dropped + recorded.
      { source: "billing", target: "ledger", type: "WRITES_TO", description: "emits entries" },
      // Edge to a node ABSENT from the fragment (entity-reference reuse) -> preserved.
      { source: "billing", target: "existing_ledger", type: "DEPENDS_ON", description: "posts to ledger" },
    ],
  };

  it("drops unknown-type nodes plus their edges, records mentions, keeps reuse edges", () => {
    const { fragment, mentions } = sanitizeFragment(raw);
    expect(fragment.nodes.map((n) => n.id)).toEqual(["billing"]);
    expect(fragment.edges).toHaveLength(1);
    expect(fragment.edges[0].type).toBe("DEPENDS_ON");
    expect(mentions).toEqual([
      { kind: "node", name: "Team", example: "Platform Team" },
      { kind: "edge", name: "WRITES_TO", example: "emits entries" },
    ]);
  });

  it("keeps everything once the periphery approves the types", () => {
    __setPeripheryForTest({ node: ["Team"], edge: ["WRITES_TO"] });
    const { fragment, mentions } = sanitizeFragment(raw);
    expect(fragment.nodes).toHaveLength(2);
    expect(fragment.edges).toHaveLength(3);
    expect(mentions).toEqual([]);
  });
});

describe.skipIf(!runDb)("ontology propose/approve loop (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await resetOntology();
  });

  afterAll(async () => {
    await resetOntology();
    await closeDriver();
  });

  it("extraction mentions accumulate as proposals, approval goes live, dismissal parks", async () => {
    // Two sightings of the same unknown type -> one proposal with mentions=2.
    await recordOntologyMentions([{ kind: "node", name: "Team", example: "Platform Team" }]);
    await recordOntologyMentions([{ kind: "node", name: "Team", example: "Core Infra Team" }]);
    // Garbage never reaches the queue.
    await recordOntologyMentions([{ kind: "node", name: "the team that owns billing", example: "x" }]);

    let view = await listOntology();
    const teamProposal = view.proposals.find((p) => p.name === "Team");
    expect(teamProposal?.mentions).toBe(2);
    expect(view.proposals.some((p) => p.name.includes("owns billing"))).toBe(false);

    // Manual proposal for an edge type; core names are rejected.
    const manual = await proposeOntologyType({ kind: "edge", name: "works with", rationale: "team collab" });
    expect(manual.ok && manual.name).toBe("WORKS_WITH");
    const core = await proposeOntologyType({ kind: "node", name: "System" });
    expect(core.ok).toBe(false);

    // Approve -> live in the periphery cache -> validation accepts it.
    expect(await reviewOntologyType("node", "Team", "approve")).toBe(true);
    expect(knownNodeType("Team")).toBe(true);
    view = await listOntology();
    expect(view.periphery.some((p) => p.name === "Team")).toBe(true);

    // Dismiss the edge -> not in periphery, still recorded.
    expect(await reviewOntologyType("edge", "WORKS_WITH", "dismiss")).toBe(true);
    await refreshOntologyCache();
    expect(knownEdgeType("WORKS_WITH")).toBe(false);
    view = await listOntology();
    expect(view.dismissed.some((p) => p.name === "WORKS_WITH")).toBe(true);
  });
});
