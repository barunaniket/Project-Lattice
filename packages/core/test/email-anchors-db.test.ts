import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { commitSenderAnchors } from "../src/ingest-anchors.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { graphMutationLock } from "../src/lock.js";
import { getRecentResolveEvents } from "../src/resolve-audit.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * DB-backed proof that the email connector's sender anchors fire Tier-1 resolution (Rudolfo §3.3–§4.2).
 * Gated behind LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph). Offline: dummy embeddings on the structured
 * side; the commitSenderAnchors embed fail-safes (Tier 1 is anchor-based, not vector-based).
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";
const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));

async function anchorNodeIds(key: string): Promise<string[]> {
  const r = await withSession((s) =>
    s.run(`MATCH (x:ExternalRef { key: $k })-[:IDENTIFIES]->(n:LatticeNode) WHERE n.status='active' RETURN collect(n.id) AS ids`, { k: key })
  );
  return (r.records[0]?.get("ids") as string[]) ?? [];
}
async function cleanup(): Promise<void> {
  await withSession((s) => s.run("MATCH (n) DETACH DELETE n"));
}

describe.skipIf(!runDb)("email sender anchors (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("mints one Person per unique sender address (case/dupe-folded); re-import is a no-op", async () => {
    const r1 = await commitSenderAnchors(
      [
        { email: "Jeff.Skilling@enron.com", displayName: "Jeff Skilling" },
        { email: "jeff.skilling@enron.com" }, // same address, different case → deduped
        { email: "louise@enron.com", displayName: "Louise" },
      ],
      { sourceRef: "email:import:test" }
    );
    expect(r1.anchored).toBe(2);
    expect(await anchorNodeIds("email:jeff.skilling@enron.com")).toHaveLength(1);
    expect(await anchorNodeIds("email:louise@enron.com")).toHaveLength(1);

    // Re-import → MERGE + unique anchor index make it a no-op (still ONE node).
    await commitSenderAnchors([{ email: "jeff.skilling@enron.com", displayName: "Jeff Skilling" }], { sourceRef: "email:import:test" });
    expect(await anchorNodeIds("email:jeff.skilling@enron.com")).toHaveLength(1);
  });

  it("cross-source join: email sender + structured row with the SAME email → ONE node, :ResolveEvent recorded", async () => {
    await commitSenderAnchors([{ email: "x@corp.co", displayName: "X (email)" }], { sourceRef: "email:import:test" });
    const emailNode = (await anchorNodeIds("email:x@corp.co"))[0];
    expect(emailNode).toBeDefined();

    // A CRM CSV row: a Person with a DIFFERENT id but the SAME email anchor (what ingest-structured emits).
    const frag = {
      document_date: "2026-06-01",
      nodes: [{ id: "test_crm_person_1", type: "Person", label: "X (CRM)", external_refs: ["email:x@corp.co"] }],
      edges: [],
    } as unknown as GraphFragment;
    await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(frag, provenanceFor("structured", "test_crm"), emb(["X (CRM)"])));

    // Collapsed to ONE node (the email sender) via the shared anchor; the CRM fragment id resolved away.
    expect(await anchorNodeIds("email:x@corp.co")).toEqual([emailNode]);
    const crm = Number(
      (await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'test_crm_person_1' }) RETURN count(n) AS c`))).records[0].get("c")
    );
    expect(crm).toBe(0);

    const ev = (await getRecentResolveEvents(20)).find((e) => e.sourceRef === "test_crm");
    expect(ev).toBeDefined();
    expect(ev!.resolved).toBe(1);
  });

  it("two DIFFERENT senders never merge", async () => {
    await commitSenderAnchors(
      [{ email: "alice@a.com", displayName: "Alice" }, { email: "bob@b.com", displayName: "Bob" }],
      { sourceRef: "email:import:test" }
    );
    const distinct = Number(
      (await withSession((s) =>
        s.run(`MATCH (x:ExternalRef)-[:IDENTIFIES]->(n:LatticeNode) WHERE x.key IN ['email:alice@a.com','email:bob@b.com'] RETURN count(DISTINCT n) AS c`)
      )).records[0].get("c")
    );
    expect(distinct).toBe(2);
  });

  it("malformed addresses are skipped, not anchored — never blocks the valid ones", async () => {
    const r = await commitSenderAnchors(
      [{ email: "not-an-address" }, { email: "" }, { email: "valid@ok.co", displayName: "Valid" }],
      { sourceRef: "email:import:test" }
    );
    expect(r.anchored).toBe(1);
    expect(r.skipped).toBe(2);
    expect(await anchorNodeIds("email:valid@ok.co")).toHaveLength(1);
  });
});
