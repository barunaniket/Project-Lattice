import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { anchorsFor, mapRowsToFragment, type StructuredMapping } from "../src/ingest-structured.js";
import { sanitizeFragment } from "../src/extractor.js";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";

// --- pure unit: the mapping attaches identity anchors correctly ---
describe("structured adapter — identity anchors (mapping)", () => {
  it("anchorsFor maps { refType: column } -> normalized keys, dropping blanks + non-whitelisted types", () => {
    const nd = { key: "p", id: "cid", type: "Person", refs: { email: "email", crm_id: "cid", nickname: "nick" } };
    expect(anchorsFor(nd, { cid: "C1", email: "John@X.io", nick: "jd" }).sort()).toEqual([
      "crm_id:c1",
      "email:john@x.io",
    ]); // nickname is not a strong anchor type -> ignored
    expect(anchorsFor(nd, { cid: "", email: "" })).toEqual([]); // blank cells -> no anchors
    expect(anchorsFor({ key: "p", id: "cid", type: "Person" }, { cid: "C1" })).toEqual([]); // no refs spec
  });

  it("mapRowsToFragment attaches external_refs and unions across rows for the same node", () => {
    const mapping: StructuredMapping = {
      nodes: [{ key: "p", id: "cid", type: "Person", label: "name", refs: { email: "email", crm_id: "cid" } }],
    };
    const frag = mapRowsToFragment(
      [
        { cid: "C1", name: "John", email: "john@x.io" },
        { cid: "C1", name: "John", email: "" }, // same node, no new anchor
      ],
      mapping,
      "2026-01-01"
    );
    expect(frag.nodes.length).toBe(1);
    expect(new Set((frag.nodes[0] as { external_refs?: string[] }).external_refs)).toEqual(
      new Set(["crm_id:c1", "email:john@x.io"])
    );
  });

  it("nodes without a refs spec carry no external_refs (behavior-preserving)", () => {
    const mapping: StructuredMapping = { nodes: [{ key: "s", id: "sid", type: "System", label: "name" }] };
    const frag = mapRowsToFragment([{ sid: "S1", name: "Billing" }], mapping, "2026-01-01");
    expect((frag.nodes[0] as { external_refs?: string[] }).external_refs).toBeUndefined();
  });
});

// --- gated DB: two structured sources unify one person via the shared email anchor ---
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";
const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));

async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (x:ExternalRef) WHERE x.key CONTAINS 'test' DETACH DELETE x`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id CONTAINS 'test' DETACH DELETE n`));
}

describe.skipIf(!runDb)("structured adapter — cross-source unify (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("unifies a person across a CRM and an HRIS export via the shared email anchor", async () => {
    const commit = async (rows: Record<string, string>[], mapping: StructuredMapping, date: string, ref: string) => {
      const { fragment } = sanitizeFragment(mapRowsToFragment(rows, mapping, date));
      await reconcileAndCommitGraph(fragment, provenanceFor("structured", ref), emb(fragment.nodes.map((n) => n.label)));
    };

    // CRM export — John keyed by contact_id, anchored by email + crm_id.
    await commit(
      [{ contact_id: "test_c1", name: "John Doe", email: "john@test.co" }],
      { nodes: [{ key: "p", id: "contact_id", type: "Person", label: "name", refs: { email: "email", crm_id: "contact_id" } }] },
      "2026-06-01",
      "test_crm"
    );
    // HRIS export — the SAME John, a DIFFERENT native id (employee_id), the SAME email.
    await commit(
      [{ employee_id: "test_e1", name: "Johnathan Doe", email: "john@test.co" }],
      { nodes: [{ key: "p", id: "employee_id", type: "Person", label: "name", refs: { email: "email", employee_id: "employee_id" } }] },
      "2026-06-02",
      "test_hris"
    );

    // Exactly ONE canonical John (the CRM node) — unified across sources by the shared email.
    const ids = (
      await withSession((s) =>
        s.run(`MATCH (x:ExternalRef { key: 'email:john@test.co' })-[:IDENTIFIES]->(n:LatticeNode) RETURN collect(n.id) AS ids`)
      )
    ).records[0].get("ids") as string[];
    expect(ids).toEqual(["person_test_c1"]);

    // The HRIS-native node id was resolved away (never its own entity).
    const hrisCount = Number(
      (await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'person_test_e1' }) RETURN count(n) AS c`))).records[0].get("c")
    );
    expect(hrisCount).toBe(0);

    // Both native ids + the email are registered as anchors on the one entity.
    const refs = (
      await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'person_test_c1' }) RETURN n.external_refs AS r`))
    ).records[0].get("r") as string[];
    expect(new Set(refs)).toEqual(new Set(["email:john@test.co", "crm_id:test_c1", "employee_id:test_e1"]));
  });
});
