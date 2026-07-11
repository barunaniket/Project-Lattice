import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * DB-backed proof that deterministic Entity Resolution collapses one real entity to ONE node across
 * sources (Rudolfo Ceze §3 / invariant I6). Gated behind LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph).
 * Offline: dummy embeddings are passed so the commit never makes an embedding network call.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

/** Dummy embeddings keyed by label so reconcileAndCommitGraph uses the cache (no network). */
const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));

async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (x:ExternalRef) WHERE x.key CONTAINS 'test' DETACH DELETE x`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
}

describe.skipIf(!runDb)("entity resolution (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("collapses one real entity to ONE node across sources via a shared strong anchor", async () => {
    // Source A — "CRM" (structured, authoritative): John, anchored by email + crm_id, owns billing.
    const fragA = {
      document_date: "2026-06-01",
      nodes: [
        { id: "test_john_crm", type: "Person", label: "John Doe", external_refs: ["email:john@test.co", "crm_id:test_c1"] },
        { id: "test_billing", type: "System", label: "Billing" },
      ],
      edges: [{ source: "test_john_crm", target: "test_billing", type: "RESPONSIBLE_FOR", description: "owns billing" }],
    } as unknown as GraphFragment;
    await reconcileAndCommitGraph(fragA, provenanceFor("structured", "test_crm"), emb(["John Doe", "Billing"]));

    // Source B — "comms": a DIFFERENT fragment id for John, anchored only by the SHARED email, owns reports.
    const fragB = {
      document_date: "2026-06-05",
      nodes: [
        { id: "test_john_slack", type: "Person", label: "John (Slack)", external_refs: ["email:john@test.co"] },
        { id: "test_reports", type: "System", label: "Reports" },
      ],
      edges: [{ source: "test_john_slack", target: "test_reports", type: "RESPONSIBLE_FOR", description: "owns reports" }],
    } as unknown as GraphFragment;
    await reconcileAndCommitGraph(fragB, provenanceFor("comms", "test_slack"), emb(["John (Slack)", "Reports"]));

    // The two John mentions collapsed to exactly ONE canonical entity (the CRM node), not two.
    const johnIds = (
      await withSession((s) =>
        s.run(`MATCH (x:ExternalRef { key: 'email:john@test.co' })-[:IDENTIFIES]->(n:LatticeNode) RETURN collect(n.id) AS ids`)
      )
    ).records[0].get("ids") as string[];
    expect(johnIds).toEqual(["test_john_crm"]);

    // The second-source fragment id must NOT survive as its own node — it was resolved away pre-commit.
    const slackCount = Number(
      (await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'test_john_slack' }) RETURN count(n) AS c`))).records[0].get("c")
    );
    expect(slackCount).toBe(0);

    // The one canonical John owns BOTH systems (both edges landed on the same entity).
    const owns = (
      await withSession((s) =>
        s.run(
          `MATCH (:LatticeNode { id: 'test_john_crm' })-[r:CONNECTION { type: 'RESPONSIBLE_FOR' }]->(t)
           WHERE r.valid_to = 'Infinity' RETURN collect(t.id) AS ids`
        )
      )
    ).records[0].get("ids") as string[];
    expect(new Set(owns)).toEqual(new Set(["test_billing", "test_reports"]));

    // external_refs union preserved on the canonical node.
    const refs = (
      await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'test_john_crm' }) RETURN n.external_refs AS refs`))
    ).records[0].get("refs") as string[];
    expect(new Set(refs)).toEqual(new Set(["email:john@test.co", "crm_id:test_c1"]));
  });

  it("does NOT merge distinct people (different anchors stay separate)", async () => {
    const fragJane = {
      document_date: "2026-06-06",
      nodes: [{ id: "test_jane", type: "Person", label: "Jane Roe", external_refs: ["email:jane@test.co"] }],
      edges: [],
    } as unknown as GraphFragment;
    await reconcileAndCommitGraph(fragJane, provenanceFor("comms", "test_slack2"), emb(["Jane Roe"]));

    // John and Jane are two DISTINCT entities (no shared anchor → no merge).
    const distinct = Number(
      (
        await withSession((s) =>
          s.run(
            `MATCH (x:ExternalRef)-[:IDENTIFIES]->(n:LatticeNode)
             WHERE x.key IN ['email:john@test.co','email:jane@test.co'] RETURN count(DISTINCT n) AS c`
          )
        )
      ).records[0].get("c")
    );
    expect(distinct).toBe(2);
  });
});
