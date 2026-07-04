import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { backupGraph, restoreGraph } from "../src/backup.js";
import { config } from "../src/config.js";

/**
 * Backup / restore — the graph round-trip. DB-gated (throwaway Memgraph); no LLM. Qdrant snapshots
 * are best-effort and out of scope here (the graph is the irreplaceable part).
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("graph backup/restore (integration)", () => {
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

  it("round-trips nodes, edges, labels, and properties across a wipe", async () => {
    // A representative slice: world nodes, a bitemporal edge, and a non-LatticeNode audit label.
    await withSession((s) =>
      s.run(
        `CREATE (a:LatticeNode { id: 'bk_a', type: 'Person', label: 'Ada', status: 'active' })
         CREATE (b:LatticeNode { id: 'bk_b', type: 'System', label: 'Billing', status: 'active' })
         CREATE (a)-[:CONNECTION { type: 'RESPONSIBLE_FOR', valid_from: '2026-01-01', valid_to: $inf, corroboration: 2 }]->(b)
         CREATE (:HealEvent { id: 'bk_heal_1', kind: 'dedup', target_ref: 'bk_a' })`,
        { inf: config.validToInfinity }
      )
    );

    const backup = await backupGraph();
    expect(backup.nodes.length).toBe(3);
    expect(backup.rels.length).toBe(1);
    expect(backup.nodes.some((n) => n.labels.includes("HealEvent"))).toBe(true);

    // Restore fails closed on a non-empty graph...
    await expect(restoreGraph(backup)).rejects.toThrow(/not empty/);

    // ...then wipe + restore reproduces the graph exactly.
    await wipe();
    const result = await restoreGraph(backup, { wipe: true });
    expect(result).toEqual({ nodes: 3, rels: 1 });

    const check = await withSession(async (s) => {
      const nodes = await s.run(`MATCH (n:LatticeNode) RETURN n.id AS id, n.type AS type, n.label AS label ORDER BY id`);
      const edge = await s.run(
        `MATCH (a:LatticeNode { id: 'bk_a' })-[r:CONNECTION]->(b:LatticeNode { id: 'bk_b' })
         RETURN r.type AS type, r.valid_to AS validTo, r.corroboration AS corr`
      );
      const heal = await s.run(`MATCH (h:HealEvent { id: 'bk_heal_1' }) RETURN h.kind AS kind`);
      const scaffold = await s.run(`MATCH (n:__Restore) RETURN count(n) AS n`);
      return {
        nodeIds: nodes.records.map((r) => r.get("id")),
        edgeType: edge.records[0]?.get("type"),
        validTo: edge.records[0]?.get("validTo"),
        corr: Number(edge.records[0]?.get("corr")),
        healKind: heal.records[0]?.get("kind"),
        scaffold: Number(scaffold.records[0]?.get("n")),
      };
    });
    expect(check.nodeIds).toEqual(["bk_a", "bk_b"]);
    expect(check.edgeType).toBe("RESPONSIBLE_FOR");
    expect(check.validTo).toBe(config.validToInfinity);
    expect(check.corr).toBe(2); // properties preserved
    expect(check.healKind).toBe("dedup"); // non-world labels preserved
    expect(check.scaffold).toBe(0); // temporary :__Restore scaffolding fully stripped
  });

  it("rejects a backup carrying an unsafe label (defense against a tampered file)", async () => {
    await expect(
      restoreGraph({ version: 1, createdAt: 0, boltUrl: "", nodes: [{ idx: 0, labels: ["Bad-Label; DROP"], props: {} }], rels: [], qdrantSnapshots: {} }, { wipe: true })
    ).rejects.toThrow(/unsafe label/);
  });
});
