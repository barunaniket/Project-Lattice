import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { graphContextMultiHop } from "../src/rag/retrieve.js";
import { config } from "../src/config.js";

/**
 * The single-round-trip multi-hop context query (was ~4 sequential Cypher calls per /ask).
 * DB-gated: exercises Memgraph's *BFS expansion semantics for real — hop distances, the closest-first
 * node cap, active-only traversal, induced edges, and the point-in-time filter.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("multi-hop retrieval (integration)", () => {
  async function cleanup(): Promise<void> {
    await withSession((s) =>
      s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_mh_' DETACH DELETE n`)
    );
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();
    // Chain a -> b -> c -> d (+ tombstoned t off a; + retired edge a -> r).
    await withSession((s) =>
      s.run(
        `
        CREATE (a:LatticeNode { id: 'test_mh_a', type: 'System', label: 'A', status: 'active' })
        CREATE (b:LatticeNode { id: 'test_mh_b', type: 'System', label: 'B', status: 'active' })
        CREATE (c:LatticeNode { id: 'test_mh_c', type: 'System', label: 'C', status: 'active' })
        CREATE (d:LatticeNode { id: 'test_mh_d', type: 'System', label: 'D', status: 'active' })
        CREATE (t:LatticeNode { id: 'test_mh_t', type: 'System', label: 'T', status: 'tombstoned' })
        CREATE (rr:LatticeNode { id: 'test_mh_r', type: 'System', label: 'R', status: 'active' })
        CREATE (a)-[:CONNECTION { type: 'DEPENDS_ON', description: 'a->b', valid_from: '2026-01-01', valid_to: $inf, document_date: '2026-01-01' }]->(b)
        CREATE (b)-[:CONNECTION { type: 'DEPENDS_ON', description: 'b->c', valid_from: '2026-01-01', valid_to: $inf, document_date: '2026-01-01' }]->(c)
        CREATE (c)-[:CONNECTION { type: 'DEPENDS_ON', description: 'c->d', valid_from: '2026-01-01', valid_to: $inf, document_date: '2026-01-01' }]->(d)
        CREATE (a)-[:CONNECTION { type: 'TRIGGERS', description: 'a->t', valid_from: '2026-01-01', valid_to: $inf, document_date: '2026-01-01' }]->(t)
        CREATE (a)-[:CONNECTION { type: 'TRIGGERS', description: 'a->r retired', valid_from: '2026-01-01', valid_to: '2026-05-01', document_date: '2026-01-01' }]->(rr)
        `,
        { inf: config.validToInfinity }
      )
    );
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("collects hop-distanced entities and the induced edges in one round trip", async () => {
    const ctx = await graphContextMultiHop(["test_mh_a"], 2, 50);
    const hopOf = Object.fromEntries(ctx.entities.map((e) => [e.id, e.hops]));
    expect(hopOf["test_mh_a"]).toBe(0);
    expect(hopOf["test_mh_b"]).toBe(1);
    expect(hopOf["test_mh_c"]).toBe(2);
    expect(hopOf["test_mh_d"]).toBeUndefined(); // hop 3 > bound 2
    expect(hopOf["test_mh_t"]).toBeUndefined(); // tombstoned — never traversed
    expect(hopOf["test_mh_r"]).toBe(1); // retired EDGE still connects (edge validity ≠ traversal)

    const descs = ctx.relationships.map((r) => r.description).sort();
    expect(descs).toContain("a->b");
    expect(descs).toContain("b->c");
    expect(descs).not.toContain("c->d"); // d not in the kept set
    const retired = ctx.relationships.find((r) => r.description === "a->r retired");
    expect(retired?.active).toBe(false); // included live, but flagged inactive
  });

  it("caps the context closest-first", async () => {
    const ctx = await graphContextMultiHop(["test_mh_a"], 2, 2);
    expect(ctx.entities.length).toBe(2);
    expect(ctx.entities.some((e) => e.id === "test_mh_a" && e.hops === 0)).toBe(true);
    expect(ctx.entities.every((e) => e.hops <= 1)).toBe(true); // never keeps hop-2 over hop-1
  });

  it("applies the point-in-time filter to induced edges", async () => {
    const before = await graphContextMultiHop(["test_mh_a"], 1, 50, "2026-03-01");
    expect(before.relationships.some((r) => r.description === "a->r retired")).toBe(true);
    const after = await graphContextMultiHop(["test_mh_a"], 1, 50, "2026-06-01");
    expect(after.relationships.some((r) => r.description === "a->r retired")).toBe(false);
    expect(after.relationships.some((r) => r.description === "a->b")).toBe(true);
  });

  it("returns empty context for no seeds or unknown seeds", async () => {
    expect(await graphContextMultiHop([], 2, 50)).toEqual({ entities: [], relationships: [] });
    const ctx = await graphContextMultiHop(["test_mh_nope"], 2, 50);
    expect(ctx.entities).toEqual([]);
    expect(ctx.relationships).toEqual([]);
  });
});
