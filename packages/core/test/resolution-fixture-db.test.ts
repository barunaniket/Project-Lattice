import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";

// Mock ONLY the Tier-2 judge (importActual keeps cosineSimilarity/embed/etc. real). The merge itself
// runs against the real graph machinery — deterministic, zero API cost, as the brief requires.
const { judgeMock } = vi.hoisted(() => ({ judgeMock: vi.fn() }));
vi.mock("../src/llm.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/llm.js")>();
  return { ...actual, judgeSameEntity: (...args: unknown[]) => judgeMock(...args) };
});

import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { runResolvePass } from "../src/resolve-worker.js";
import { revertHeal } from "../src/heal-audit.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * THE MULTI-SOURCE IDENTITY-SPINE PROOF (Rudolfo Ceze §3, P0). Gated behind LATTICE_RUN_DB_TESTS=1
 * (throwaway Memgraph). One fixture exercises all three tiers + reversibility:
 *   (1) the same person across a "CRM" and an "HRIS" export (shared email) → ONE node via Tier 1;
 *   (2) a weak-signal duplicate (no shared anchor) → merged only via the Tier-2 judge (mocked);
 *   (3) two DIFFERENT people with similar names + CONFLICTING strong anchors → never merged (§3.3);
 *   (4) an un-merge drill proving the Tier-2 merge is fully reversible.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";
const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));
const MATCH = { verdict: true, confidence: 0.96, reasoning: "same person", alternatives: [] };

async function commit(frag: object, sourceClass: "structured" | "comms", ref: string, labels: string[]): Promise<void> {
  await reconcileAndCommitGraph(frag as unknown as GraphFragment, provenanceFor(sourceClass, ref), emb(labels));
}
async function status(id: string): Promise<string | null> {
  const r = await withSession((s) => s.run(`MATCH (n:LatticeNode { id: $id }) RETURN n.status AS s`, { id }));
  return (r.records[0]?.get("s") as string) ?? null;
}
async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (m:Mention) WHERE m.source_id CONTAINS 'test' DETACH DELETE m`));
  await withSession((s) => s.run(`MATCH (x:ExternalRef) WHERE x.key CONTAINS 'test' DETACH DELETE x`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
  await withSession((s) => s.run(`MATCH (e:HealEvent) WHERE e.target_ref CONTAINS 'test_' DETACH DELETE e`));
  await withSession((s) => s.run(`MATCH (rl:RevertLesson) WHERE rl.target_ref CONTAINS 'test_' DETACH DELETE rl`));
  await withSession((s) => s.run(`MATCH (p:SameEntityPair) DETACH DELETE p`)); // throwaway DB — clean slate
  await withSession((s) => s.run(`MATCH (a:EntityAlias) WHERE a.canonical_id STARTS WITH 'test_' DETACH DELETE a`));
}

describe.skipIf(!runDb)("resolution multi-source fixture (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  beforeEach(async () => {
    judgeMock.mockReset();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("(1) same person across CRM + HRIS exports collapses to ONE node via Tier-1 anchors", async () => {
    // CRM: crm_id + email. HRIS: employee_id + the SAME email. The shared email is the identity bridge.
    await commit(
      { document_date: "2026-05-01", nodes: [{ id: "test_john_crm", type: "Person", label: "John Q", external_refs: ["email:john@test.co", "crm_id:test_c1"] }], edges: [] },
      "structured", "test_crm", ["John Q"]
    );
    await commit(
      { document_date: "2026-05-02", nodes: [{ id: "test_john_hris", type: "Person", label: "John Quincy", external_refs: ["email:john@test.co", "employee_id:test_e1"] }], edges: [] },
      "structured", "test_hris", ["John Quincy"]
    );

    // Exactly ONE entity carries all three anchors; the HRIS fragment id was resolved away pre-commit.
    const distinct = Number(
      (await withSession((s) =>
        s.run(
          `MATCH (x:ExternalRef)-[:IDENTIFIES]->(n:LatticeNode)
           WHERE x.key IN ['email:john@test.co','crm_id:test_c1','employee_id:test_e1'] RETURN count(DISTINCT n) AS c`
        )
      )).records[0].get("c")
    );
    expect(distinct).toBe(1);
    expect(await status("test_john_hris")).toBeNull(); // never minted as its own node
    const refs = (await withSession((s) =>
      s.run(`MATCH (n:LatticeNode { id: 'test_john_crm' }) RETURN n.external_refs AS refs`)
    )).records[0].get("refs") as string[];
    expect(new Set(refs)).toEqual(new Set(["email:john@test.co", "crm_id:test_c1", "employee_id:test_e1"]));
  });

  it("(2) a weak-signal duplicate merges ONLY via the Tier-2 judge", async () => {
    judgeMock.mockResolvedValue(MATCH);
    await commit({ document_date: "2026-05-03", nodes: [{ id: "test_bob", type: "Person", label: "Bob Smith" }], edges: [] }, "comms", "test_c2", ["Bob Smith"]);
    await commit({ document_date: "2026-05-04", nodes: [{ id: "test_robert", type: "Person", label: "Robert Smith" }], edges: [] }, "comms", "test_c3", ["Robert Smith"]);

    await runResolvePass();

    expect(judgeMock).toHaveBeenCalled(); // no strong anchor — the judge is the ONLY path to a merge
    const active = [await status("test_bob"), await status("test_robert")].filter((s) => s === "active");
    expect(active).toHaveLength(1); // one survivor, one tombstoned
    const sa = await withSession((s) =>
      s.run(`MATCH (:LatticeNode)-[r:SAME_AS]->(:LatticeNode) WHERE r.method = 'tier2-same-entity' RETURN count(r) AS n`)
    );
    expect(Number(sa.records[0].get("n"))).toBe(1);
  });

  it("(3) different people with similar names + CONFLICTING anchors are NEVER merged (§3.3)", async () => {
    judgeMock.mockResolvedValue(MATCH); // even if the judge would say yes, the guard blocks it first
    await commit({ document_date: "2026-05-05", nodes: [{ id: "test_kim1", type: "Person", label: "Kim Park", external_refs: ["email:kim1@test.co"] }], edges: [] }, "structured", "test_c4", ["Kim Park"]);
    await commit({ document_date: "2026-05-06", nodes: [{ id: "test_kim2", type: "Person", label: "Kim Park", external_refs: ["email:kim2@test.co"] }], edges: [] }, "structured", "test_c5", ["Kim Park"]);

    await runResolvePass();

    expect(await status("test_kim1")).toBe("active");
    expect(await status("test_kim2")).toBe("active");
    expect(judgeMock).not.toHaveBeenCalled(); // the conflicting-anchor guard drops the pair pre-judge
  });

  it("(4) a Tier-2 merge is fully reversible — un-merge restores the entity, its edge, and drops SAME_AS", async () => {
    judgeMock.mockResolvedValue(MATCH);
    // Bob first (older ⇒ survivor); Robert carries an edge so the un-merge has something to restore.
    await commit({ document_date: "2026-05-07", nodes: [{ id: "test_bob2", type: "Person", label: "Bob Stone" }], edges: [] }, "comms", "test_c6", ["Bob Stone"]);
    await commit(
      {
        document_date: "2026-05-08",
        nodes: [
          { id: "test_robert2", type: "Person", label: "Robert Stone" },
          { id: "test_payroll", type: "System", label: "Payroll" },
        ],
        edges: [{ source: "test_robert2", target: "test_payroll", type: "RESPONSIBLE_FOR", description: "owns payroll" }],
      },
      "comms", "test_c7", ["Robert Stone", "Payroll"]
    );

    await runResolvePass();
    expect(await status("test_robert2")).toBe("tombstoned"); // merged into Bob

    // Find + revert the merge heal event (target_ref = `${duplicate}->${survivor}`).
    const healId = (await withSession((s) =>
      s.run(`MATCH (e:HealEvent { kind: 'dedup' }) WHERE e.target_ref CONTAINS 'test_robert2' RETURN e.id AS id ORDER BY e.ts DESC LIMIT 1`)
    )).records[0].get("id") as string;
    expect(await revertHeal(healId)).toBe(true);

    // Un-merged: both active again, the SAME_AS record is gone, and Robert owns Payroll once more.
    expect(await status("test_bob2")).toBe("active");
    expect(await status("test_robert2")).toBe("active");
    const sa = await withSession((s) => s.run(`MATCH (:LatticeNode)-[r:SAME_AS]->(:LatticeNode) RETURN count(r) AS n`));
    expect(Number(sa.records[0].get("n"))).toBe(0);
    const edge = await withSession((s) =>
      s.run(`MATCH (:LatticeNode { id: 'test_robert2' })-[r:CONNECTION { type: 'RESPONSIBLE_FOR' }]->(:LatticeNode { id: 'test_payroll' }) RETURN count(r) AS n`)
    );
    expect(Number(edge.records[0].get("n"))).toBe(1);
  });
});
