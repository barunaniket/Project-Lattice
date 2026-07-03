import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { getGraphView } from "../src/graph-view.js";
import { config } from "../src/config.js";

/**
 * /graph payload cap (scale/foundation) — the freshest-first node slice + induced edges + total
 * counts, so a 100k-node graph can never blow up the 3s frontend poll. DB-gated; no LLM.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("getGraphView payload cap (integration)", () => {
  async function wipe(): Promise<void> {
    await withSession((s) => s.run(`MATCH (n) DETACH DELETE n`));
  }

  beforeAll(async () => {
    await initSchema();
    await wipe();
  });

  afterAll(async () => {
    await wipe();
    await closeDriver();
  });

  it("caps returned nodes at graphViewMaxNodes, reports totals, and returns only induced edges", async () => {
    const cap = config.graphViewMaxNodes;
    const total = cap + 25;
    // Nodes with increasing last_seen so the freshest `cap` are deterministic; chain edges between
    // consecutive nodes (so many edges cross the cap boundary and must be excluded from the slice).
    // range() bounds must be integer LITERALS (the driver sends JS numbers as floats — same class as
    // the Memgraph LIMIT gotcha). `total` is a trusted test int, so inline it.
    await withSession((s) =>
      s.run(
        `UNWIND range(0, ${total - 1}) AS i
         CREATE (:LatticeNode { id: 'cap_' + toString(i), type: 'System', label: 'N' + toString(i),
                                status: 'active', last_seen: i })`
      )
    );
    await withSession((s) =>
      s.run(
        `UNWIND range(0, ${total - 2}) AS i
         MATCH (a:LatticeNode { id: 'cap_' + toString(i) }), (b:LatticeNode { id: 'cap_' + toString(i + 1) })
         CREATE (a)-[:CONNECTION { type: 'DEPENDS_ON', valid_from: '2026-01-01', valid_to: $inf }]->(b)`,
        { inf: config.validToInfinity }
      )
    );

    const view = await getGraphView(25, null);
    expect(view.nodes.length).toBe(cap);
    expect(view.totalNodes).toBe(total);
    expect(view.totalEdges).toBe(total - 1);
    expect(view.truncated).toBe(true);

    // Every returned edge has both endpoints in the returned node set (induced subgraph).
    const ids = new Set(view.nodes.map((n) => n.id));
    expect(view.edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
    // Freshest-first: the very newest node (highest last_seen) is present; the oldest is not.
    expect(ids.has(`cap_${total - 1}`)).toBe(true);
    expect(ids.has("cap_0")).toBe(false);
  });

  it("small graphs are returned whole and not marked truncated", async () => {
    await wipe();
    await withSession((s) =>
      s.run(`CREATE (:LatticeNode { id: 's1', type: 'System', label: 'S1', status: 'active' })
             CREATE (:LatticeNode { id: 's2', type: 'System', label: 'S2', status: 'active' })`)
    );
    const view = await getGraphView(25, null);
    expect(view.totalNodes).toBe(2);
    expect(view.truncated).toBe(false);
    expect(view.nodes.length).toBe(2);
  });
});
