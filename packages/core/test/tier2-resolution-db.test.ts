import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";

// Mock ONLY the Tier-2 judge; every other llm export (cosineSimilarity, embed, judgeDuplicate…) stays
// real via importActual. Deterministic + zero API cost, as the brief requires for the merge path.
const { judgeMock } = vi.hoisted(() => ({ judgeMock: vi.fn() }));
vi.mock("../src/llm.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/llm.js")>();
  return { ...actual, judgeSameEntity: (...args: unknown[]) => judgeMock(...args) };
});

import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { runResolvePass } from "../src/resolve-worker.js";
import { mentionQueueCounts } from "../src/mentions.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * DB-backed proof of Tier-2 async judge-gated SAME_AS (Rudolfo §3.4, P0 Phase B). Gated behind
 * LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph). The judge is mocked so the MATCH/DISTINCT/error paths are
 * exercised deterministically; the merge itself runs against the real graph machinery.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const emb = (labels: string[]): Map<string, number[]> => new Map(labels.map((l) => [l, [0.1, 0.2, 0.3]]));
const MATCH = { verdict: true, confidence: 0.95, reasoning: "same person", alternatives: [] };
const DISTINCT = { verdict: false, confidence: 0.9, reasoning: "different people", alternatives: [] };

/** Commit a single Person with no strong anchor (a weak-signal entity → gets a pending mention). */
async function commitPerson(id: string, label: string, source: string, date = "2026-06-01"): Promise<void> {
  await reconcileAndCommitGraph(
    { document_date: date, nodes: [{ id, type: "Person", label }], edges: [] } as unknown as GraphFragment,
    provenanceFor("comms", source),
    emb([label])
  );
}

async function commitPersonWithEmail(id: string, label: string, email: string, source: string): Promise<void> {
  await reconcileAndCommitGraph(
    { document_date: "2026-06-01", nodes: [{ id, type: "Person", label, external_refs: [`email:${email}`] }], edges: [] } as unknown as GraphFragment,
    provenanceFor("structured", source),
    emb([label])
  );
}

async function nodeStatus(id: string): Promise<string | null> {
  const r = await withSession((s) => s.run(`MATCH (n:LatticeNode { id: $id }) RETURN n.status AS s`, { id }));
  return (r.records[0]?.get("s") as string) ?? null;
}

async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (m:Mention) WHERE m.source_id CONTAINS 'test' DETACH DELETE m`));
  await withSession((s) => s.run(`MATCH (x:ExternalRef) WHERE x.key CONTAINS 'test' DETACH DELETE x`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
  await withSession((s) => s.run(`MATCH (p:SameEntityPair) DETACH DELETE p`)); // throwaway DB — clean slate
  await withSession((s) => s.run(`MATCH (a:EntityAlias) WHERE a.canonical_id STARTS WITH 'test_' DETACH DELETE a`));
}

describe.skipIf(!runDb)("tier-2 resolution (integration)", () => {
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

  it("mints a pending :Mention for a committed weak-signal entity (no anchor)", async () => {
    await commitPerson("test_rs", "Robert Smith", "test_src1");
    const m = await withSession((s) =>
      s.run(`MATCH (m:Mention)-[:MENTIONS]->(:LatticeNode { id: 'test_rs' }) RETURN m.status AS status, m.display_name AS name`)
    );
    expect(m.records[0].get("status")).toBe("pending");
    expect(m.records[0].get("name")).toBe("Robert Smith");
  });

  it("confirmed MATCH merges the weak-signal duplicate via SAME_AS + resolves the mention", async () => {
    judgeMock.mockResolvedValue(MATCH);
    await commitPerson("test_bob", "Bob Smith", "test_src2");
    await commitPerson("test_robert", "Robert Smith", "test_src3");

    const processed = await runResolvePass();
    expect(processed).toBeGreaterThanOrEqual(1);

    // Exactly one of the pair survives; the other is tombstoned (merged).
    const [bob, robert] = [await nodeStatus("test_bob"), await nodeStatus("test_robert")];
    const tombstoned = [bob, robert].filter((s) => s === "tombstoned");
    const active = [bob, robert].filter((s) => s === "active");
    expect(tombstoned).toHaveLength(1);
    expect(active).toHaveLength(1);

    // A bitemporal SAME_AS record links duplicate → survivor (created already-retired: valid_from=valid_to).
    const sa = await withSession((s) =>
      s.run(
        `MATCH (d:LatticeNode)-[r:SAME_AS]->(sv:LatticeNode)
         WHERE d.id IN ['test_bob','test_robert'] RETURN r.confidence AS conf, r.valid_from AS vf, r.valid_to AS vt`
      )
    );
    expect(sa.records).toHaveLength(1);
    expect(Number(sa.records[0].get("conf"))).toBeGreaterThan(0.9);
    expect(sa.records[0].get("vf")).toBe(sa.records[0].get("vt")); // retired on creation

    // Both mentions end resolved (one merged, one already-resolved) — nothing left pending.
    const counts = await mentionQueueCounts();
    expect(counts.pending).toBe(0);
    expect(counts.resolved).toBeGreaterThanOrEqual(2);
  });

  it("DISTINCT verdict keeps both entities, memoizes, resolves the mention to itself", async () => {
    judgeMock.mockResolvedValue(DISTINCT);
    await commitPerson("test_amy", "Amy Smith", "test_src4");
    await commitPerson("test_ann", "Ann Smith", "test_src5");

    await runResolvePass();

    expect(await nodeStatus("test_amy")).toBe("active");
    expect(await nodeStatus("test_ann")).toBe("active");
    // A settled DISTINCT is memoized so the pair isn't re-judged.
    const memo = await withSession((s) => s.run(`MATCH (p:SameEntityPair) RETURN count(p) AS n`));
    expect(Number(memo.records[0].get("n"))).toBeGreaterThanOrEqual(1);
  });

  it("never merges across CONFLICTING strong anchors — the pair is dropped, never judged (§3.3)", async () => {
    judgeMock.mockResolvedValue(MATCH); // even a MATCH mock must not merge them
    await commitPersonWithEmail("test_j1", "Jordan Lee", "test_j1@test.co", "test_src6");
    await commitPersonWithEmail("test_j2", "Jordan Lee", "test_j2@test.co", "test_src7");

    await runResolvePass();

    // Same name, DIFFERENT emails ⇒ different people; both stay active and the judge was never consulted.
    expect(await nodeStatus("test_j1")).toBe("active");
    expect(await nodeStatus("test_j2")).toBe("active");
    expect(judgeMock).not.toHaveBeenCalled();
  });

  it("judge error leaves the mention pending (fail-safe — commits/reads never blocked)", async () => {
    judgeMock.mockRejectedValue(new Error("judge lane down"));
    await commitPerson("test_cara", "Cara Vaughn", "test_src8");
    await commitPerson("test_kara", "Kara Vaughn", "test_src9");

    await runResolvePass();

    // No merge; both active. Mentions are NOT resolved (stay pending/failed for retry) — never silently lost.
    expect(await nodeStatus("test_cara")).toBe("active");
    expect(await nodeStatus("test_kara")).toBe("active");
    const counts = await mentionQueueCounts();
    expect(counts.resolved).toBe(0);
  });
});
