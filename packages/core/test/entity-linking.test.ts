import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import {
  normalizeForLink,
  selectRelevantEntities,
  entityLinkingStats,
  resetEntityDirectory,
  __setDirectoryForTest,
  type EntityRef,
} from "../src/entity-linking.js";
import { emitGraphMutation, resetGraphMutationListeners } from "../src/events.js";
import { config } from "../src/config.js";

/**
 * Entity linking (the "librarian"). Ranking + threshold behavior is tested purely via the injected
 * test directory (no DB, no LLM); the directory warm/refresh path is gated behind
 * LATTICE_RUN_DB_TESTS=1. config.linkFullListMax defaults to 300, so pure tests build directories
 * on both sides of that line instead of touching config.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const ref = (id: string, label: string, type = "System"): EntityRef => ({ id, type, label });

/** A directory big enough to force top-k mode: the fixtures plus unrelated filler entities. */
function bigDirectory(fixtures: EntityRef[]): EntityRef[] {
  const filler: EntityRef[] = [];
  for (let i = 0; filler.length + fixtures.length <= config.linkFullListMax; i++) {
    filler.push(ref(`filler_entity_${i}`, `Unrelated Filler ${i}`));
  }
  return [...fixtures, ...filler];
}

afterEach(() => {
  __setDirectoryForTest(null);
  resetGraphMutationListeners();
});

describe("normalizeForLink (pure)", () => {
  it("lowercases, strips punctuation, collapses whitespace", () => {
    expect(normalizeForLink("  Billing-Service!  ")).toBe("billing service");
    expect(normalizeForLink("IAM_Auth_Gateway")).toBe("iam auth gateway");
    expect(normalizeForLink("")).toBe("");
  });
});

describe("selection above the full-list threshold (pure, injected directory)", () => {
  const billing = ref("billing_service", "Billing Service");
  const gateway = ref("auth_gateway", "IAM Auth Gateway");
  const hr = ref("hr_portal", "HR Portal");

  it("returns only the entities the document plausibly mentions", async () => {
    __setDirectoryForTest(bigDirectory([billing, gateway, hr]));
    const picked = await selectRelevantEntities("Dana now owns the billing service; it depends on the auth gateway.");
    const ids = picked.map((e) => e.id);
    expect(ids).toContain("billing_service");
    expect(ids).toContain("auth_gateway"); // matched via id tokens even though the label says "IAM"
    expect(ids).not.toContain("hr_portal");
    expect(ids.some((id) => id.startsWith("filler_entity_"))).toBe(false);
  });

  it("is case- and punctuation-insensitive", async () => {
    __setDirectoryForTest(bigDirectory([billing]));
    const picked = await selectRelevantEntities("Migrating BILLING-SERVICE to the new stack.");
    expect(picked.map((e) => e.id)).toContain("billing_service");
  });

  it("a verbatim multi-word label outranks partial matches and k caps the list", async () => {
    const exact = ref("payment_flow", "Payment Flow");
    // Half-coverage partials ("payment" matches, "hubN" doesn't) — candidates, but weaker than exact.
    // id and label tokenize identically ([payment, hubN]) so coverage is exactly 1/2 = the threshold.
    const partials = Array.from({ length: 60 }, (_, i) => ref(`payment_hub${i}`, `Payment Hub${i}`));
    __setDirectoryForTest(bigDirectory([exact, ...partials]));
    const picked = await selectRelevantEntities("The payment flow changed again this week.", 10);
    expect(picked.length).toBe(10); // 61 candidates, k caps the list
    expect(picked[0].id).toBe("payment_flow"); // full coverage + verbatim bonus ranks first
  });

  it("returns nothing relevant for an unrelated document (new entities are genuinely new)", async () => {
    __setDirectoryForTest(bigDirectory([billing, gateway]));
    const picked = await selectRelevantEntities("The weather was pleasant and the team enjoyed lunch.");
    expect(picked).toEqual([]);
  });

  it("stopwords alone never link ('the', 'of' carry no signal)", async () => {
    const degenerate = ref("weird_node", "The Of And");
    __setDirectoryForTest(bigDirectory([degenerate]));
    const picked = await selectRelevantEntities("The cost of the new plan, and the timeline.");
    expect(picked.map((e) => e.id)).not.toContain("weird_node");
  });
});

describe("full-list mode at small scale (pure, injected directory)", () => {
  it("at or below linkFullListMax every entity is returned regardless of relevance", async () => {
    const entities = [ref("billing_service", "Billing Service"), ref("hr_portal", "HR Portal")];
    __setDirectoryForTest(entities);
    const picked = await selectRelevantEntities("Totally unrelated text.");
    expect(picked.map((e) => e.id).sort()).toEqual(["billing_service", "hr_portal"]);
  });

  it("stats distinguish full-list from top-k selections", async () => {
    const before = entityLinkingStats();
    __setDirectoryForTest([ref("a", "Alpha")]);
    await selectRelevantEntities("alpha");
    const afterSmall = entityLinkingStats();
    expect(afterSmall.fullListServed).toBe(before.fullListServed + 1);

    __setDirectoryForTest(bigDirectory([ref("a", "Alpha")]));
    await selectRelevantEntities("alpha");
    const afterBig = entityLinkingStats();
    expect(afterBig.topKServed).toBe(afterSmall.topKServed + 1);
  });
});

describe.skipIf(!runDb)("entity directory (integration)", () => {
  async function cleanup(): Promise<void> {
    await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_link' DETACH DELETE n`));
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();
    resetEntityDirectory();
  });

  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("warms from the graph and refreshes after a graph-mutation event", async () => {
    await withSession((s) =>
      s.run(`CREATE (:LatticeNode { id: 'test_link_a', type: 'System', label: 'Test Link Alpha', status: 'active' })`)
    );
    resetEntityDirectory();
    let picked = await selectRelevantEntities("test link alpha");
    expect(picked.map((e) => e.id)).toContain("test_link_a");

    // A new entity + the commit event -> the next selection sees it without a TTL wait.
    await withSession((s) =>
      s.run(`CREATE (:LatticeNode { id: 'test_link_b', type: 'System', label: 'Test Link Beta', status: 'active' })`)
    );
    emitGraphMutation("test");
    picked = await selectRelevantEntities("test link beta");
    expect(picked.map((e) => e.id)).toContain("test_link_b");
  });

  it("tombstoned entities drop out of the directory on refresh", async () => {
    await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'test_link_b' }) SET n.status = 'tombstoned'`));
    emitGraphMutation("test");
    const picked = await selectRelevantEntities("test link beta");
    expect(picked.map((e) => e.id)).not.toContain("test_link_b");
  });
});
