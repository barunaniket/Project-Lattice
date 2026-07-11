import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { runResolvePass, actOnDeferredMention } from "../src/resolve-worker.js";
import { listMentions } from "../src/mentions.js";
import type { GraphFragment } from "../src/extractor.js";

/**
 * DB-backed proof of Tier-3 human-defer (Rudolfo §3.4, P0 Phase C). A gray-zone candidate (embedding in
 * [deferThreshold, simThreshold): too weak to auto-judge, too strong to ignore) DEFERS the mention rather
 * than guessing. The queue surfaces it and a human confirm/reject resolves it — no judge call on any of
 * these paths, so this needs no mock and no live LLM. Gated behind LATTICE_RUN_DB_TESTS=1.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

// cosine([1,0,0], [0.78, 0.6258, 0]) = 0.78 — inside the [0.72, 0.85) defer band. The two labels share
// the "gray" token so the candidate blocking finds the pair.
const V_A = [1, 0, 0];
const V_B = [0.78, 0.6258, 0];

async function commitPerson(id: string, label: string, source: string, vec: number[]): Promise<void> {
  await reconcileAndCommitGraph(
    { document_date: "2026-06-01", nodes: [{ id, type: "Person", label }], edges: [] } as unknown as GraphFragment,
    provenanceFor("comms", source),
    new Map([[label, vec]])
  );
}
async function status(id: string): Promise<string | null> {
  const r = await withSession((s) => s.run(`MATCH (n:LatticeNode { id: $id }) RETURN n.status AS s`, { id }));
  return (r.records[0]?.get("s") as string) ?? null;
}
async function seedGrayPair(): Promise<void> {
  await commitPerson("test_ga", "Gray Alpha", "test_g1", V_A);
  await commitPerson("test_gb", "Gray Beta", "test_g2", V_B);
  await runResolvePass();
}
async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (m:Mention) WHERE m.source_id CONTAINS 'test' DETACH DELETE m`));
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
  await withSession((s) => s.run(`MATCH (e:HealEvent) WHERE e.target_ref CONTAINS 'test_' DETACH DELETE e`));
  await withSession((s) => s.run(`MATCH (p:SameEntityPair) DETACH DELETE p`));
  await withSession((s) => s.run(`MATCH (a:EntityAlias) WHERE a.canonical_id STARTS WITH 'test_' DETACH DELETE a`));
}

describe.skipIf(!runDb)("tier-3 human-defer (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("a gray-zone candidate DEFERS the mention onto the queue (never auto-guessed)", async () => {
    await seedGrayPair();
    const deferred = (await listMentions("deferred", 50)).filter((m) => ["test_ga", "test_gb"].includes(m.entityId));
    expect(deferred.length).toBeGreaterThanOrEqual(1);
    // The queued mention carries the proposed candidate a human can act on.
    const m = deferred.find((x) => x.entityId === "test_ga")!;
    expect(m.candidateId).toBe("test_gb");
    expect(m.candidateScore).toBeGreaterThanOrEqual(0.72);
    expect(m.candidateScore).toBeLessThan(0.85);
    // Neither entity was merged — both still active.
    expect(await status("test_ga")).toBe("active");
    expect(await status("test_gb")).toBe("active");
  });

  it("a human CONFIRM merges the pair through the reversible machinery", async () => {
    await seedGrayPair();
    const m = (await listMentions("deferred", 50)).find((x) => x.entityId === "test_ga")!;
    const result = await actOnDeferredMention(m.id, "confirm", "tester");
    expect(result.ok).toBe(true);
    expect(result.merged).toBe(true);
    const active = [await status("test_ga"), await status("test_gb")].filter((s) => s === "active");
    expect(active).toHaveLength(1); // one survivor, one tombstoned
    const sa = await withSession((s) =>
      s.run(`MATCH (:LatticeNode)-[r:SAME_AS]->(:LatticeNode) WHERE r.method = 'tier3-human' RETURN count(r) AS n`)
    );
    expect(Number(sa.records[0].get("n"))).toBe(1);
  });

  it("a human REJECT keeps both entities and memoizes the pair as distinct", async () => {
    await seedGrayPair();
    const m = (await listMentions("deferred", 50)).find((x) => x.entityId === "test_ga")!;
    const result = await actOnDeferredMention(m.id, "reject", "tester");
    expect(result.ok).toBe(true);
    expect(result.merged).toBe(false);
    expect(await status("test_ga")).toBe("active");
    expect(await status("test_gb")).toBe("active");
    const memo = await withSession((s) => s.run(`MATCH (p:SameEntityPair) RETURN count(p) AS n`));
    expect(Number(memo.records[0].get("n"))).toBeGreaterThanOrEqual(1);
  });
});
