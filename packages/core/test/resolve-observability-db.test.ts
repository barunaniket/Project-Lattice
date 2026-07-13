import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { getRecentResolveEvents, resolutionStats } from "../src/resolve-audit.js";
import { anchorDupCandidateCount } from "../src/healers/anchor-candidates.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * DB-backed proof of Phase A resolution OBSERVABILITY (Rudolfo Ceze §3, P0):
 *   - a :ResolveEvent is written for every identity DECISION (remap / ambiguity / anchor conflict);
 *   - the previously-silent anchor-conflict skip is surfaced + counted;
 *   - an ambiguous-anchor node hands its pair(s) to the dedup backstop as :AnchorDupCandidate rows.
 * Gated behind LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph). Offline: dummy embeddings ⇒ no network.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));

async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (x:ExternalRef) WHERE x.key CONTAINS 'test' DETACH DELETE x`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
  await withSession((s) => s.run(`MATCH (e:ResolveEvent) WHERE e.source_ref CONTAINS 'test' DETACH DELETE e`));
  await withSession((s) =>
    s.run(`MATCH (c:AnchorDupCandidate) WHERE c.a_id STARTS WITH 'test_' OR c.b_id STARTS WITH 'test_' DETACH DELETE c`)
  );
}

describe.skipIf(!runDb)("entity resolution — observability (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("writes a :ResolveEvent with remap detail when a fragment collapses onto an existing entity", async () => {
    // Establish the canonical entity (first sight of an anchor mints a new node — nothing to audit).
    await reconcileAndCommitGraph(
      {
        document_date: "2026-06-01",
        nodes: [{ id: "test_t1_canon", type: "Person", label: "Ada L", external_refs: ["email:t1@test.co"] }],
        edges: [],
      } as unknown as GraphFragment,
      provenanceFor("structured", "test_t1_crm"),
      emb(["Ada L"])
    );

    const before = resolutionStats().resolved;

    // A second source references the SAME person by the shared anchor under a different fragment id.
    await reconcileAndCommitGraph(
      {
        document_date: "2026-06-02",
        nodes: [{ id: "test_t1_slack", type: "Person", label: "Ada (Slack)", external_refs: ["email:t1@test.co"] }],
        edges: [],
      } as unknown as GraphFragment,
      provenanceFor("comms", "test_t1_slack"),
      emb(["Ada (Slack)"])
    );

    // The remap decision is audited: newest event for this source records resolved=1 + the mapping.
    const events = await getRecentResolveEvents(20);
    const ev = events.find((e) => e.sourceRef === "test_t1_slack");
    expect(ev).toBeDefined();
    expect(ev!.method).toBe("strong-anchor");
    expect(ev!.resolved).toBe(1);
    expect(ev!.remap).toEqual([
      { fragmentId: "test_t1_slack", canonicalId: "test_t1_canon", keys: ["email:t1@test.co"] },
    ]);
    // The in-memory /metrics counter advanced by exactly one remap.
    expect(resolutionStats().resolved).toBe(before + 1);
  });

  it("surfaces anchor conflicts + ambiguity and hands the pair to the dedup backstop", async () => {
    // Two DISTINCT entities, each with its OWN strong anchor.
    await reconcileAndCommitGraph(
      {
        document_date: "2026-06-03",
        nodes: [{ id: "test_t2_a", type: "Person", label: "Bob Byemail", external_refs: ["email:t2@test.co"] }],
        edges: [],
      } as unknown as GraphFragment,
      provenanceFor("structured", "test_t2_crm"),
      emb(["Bob Byemail"])
    );
    await reconcileAndCommitGraph(
      {
        document_date: "2026-06-03",
        nodes: [{ id: "test_t2_b", type: "Person", label: "Bob Byslack", external_refs: ["slack_uid:test_t2u"] }],
        edges: [],
      } as unknown as GraphFragment,
      provenanceFor("comms", "test_t2_slack"),
      emb(["Bob Byslack"])
    );

    const beforeAmbig = resolutionStats().ambiguous;
    const beforeConflicts = resolutionStats().conflicts;

    // A bridging mention carries BOTH anchors → matches two entities → ambiguous (never guessed).
    await reconcileAndCommitGraph(
      {
        document_date: "2026-06-04",
        nodes: [
          { id: "test_t2_bridge", type: "Person", label: "Bob", external_refs: ["email:t2@test.co", "slack_uid:test_t2u"] },
        ],
        edges: [],
      } as unknown as GraphFragment,
      provenanceFor("comms", "test_t2_bridge"),
      emb(["Bob"])
    );

    // The bridging node was NOT remapped (ambiguity is never guessed) — it survives as its own node.
    const bridgeCount = Number(
      (await withSession((s) => s.run(`MATCH (n:LatticeNode { id: 'test_t2_bridge' }) RETURN count(n) AS c`))).records[0].get("c")
    );
    expect(bridgeCount).toBe(1);

    // The event records the ambiguity AND both anchor conflicts (the previously-silent upsert skip).
    const ev = (await getRecentResolveEvents(20)).find((e) => e.sourceRef === "test_t2_bridge");
    expect(ev).toBeDefined();
    expect(ev!.ambiguous).toBe(1);
    expect(ev!.conflicts).toBe(2);
    expect(ev!.ambiguousGroups[0].nodeId).toBe("test_t2_bridge");
    expect(new Set(ev!.ambiguousGroups[0].entities)).toEqual(new Set(["test_t2_a", "test_t2_b"]));
    expect(new Set(ev!.conflictDetail.map((c) => c.ownerId))).toEqual(new Set(["test_t2_a", "test_t2_b"]));

    // Counters advanced; the dedup backstop received the anchor-corroborated pairs ({bridge,a,b} → 3).
    expect(resolutionStats().ambiguous).toBe(beforeAmbig + 1);
    expect(resolutionStats().conflicts).toBe(beforeConflicts + 2);
    expect(await anchorDupCandidateCount()).toBeGreaterThanOrEqual(3);
  });
});
