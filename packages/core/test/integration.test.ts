import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { runTimelineHealer } from "../src/healers/timeline.js";
import { runIntegrityHealer } from "../src/healers/integrity.js";
import { revertHeal } from "../src/heal-audit.js";

/**
 * DB-backed tests. Gated behind LATTICE_RUN_DB_TESTS=1 (needs a live throwaway Memgraph).
 * These are network-free w.r.t. *intended* behavior: the timeline test asserts the LLM-gated
 * healer FAILS SAFE (no mutation) when the judge is unreachable (dummy key), and the integrity
 * + revert tests don't call the LLM at all.
 *
 * NOTE: heal passes run over the WHOLE graph — point this at a throwaway instance.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";
const ms = (iso: string) => Date.parse(iso);

async function cleanup(): Promise<void> {
  await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_' DETACH DELETE n`));
  await withSession((s) => s.run(`MATCH (e:HealEvent) WHERE e.target_ref CONTAINS 'test_' DELETE e`));
  await withSession((s) => s.run(`MATCH (p:CoexistPair) DELETE p`));
}

describe.skipIf(!runDb)("healers (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("timeline healer FAILS SAFE: no retirement when the supersession judge is unreachable", async () => {
    // A genuine multi-valued candidate (same source+type, two targets, older vs newer).
    await withSession((s) =>
      s.run(
        `
        MERGE (src:LatticeNode { id: 'test_src' }) SET src.type='System', src.label='Gateway', src.status='active', src.created_at=1
        MERGE (oldt:LatticeNode { id: 'test_old' }) SET oldt.type='Process', oldt.label='Logs', oldt.status='active', oldt.created_at=1
        MERGE (newt:LatticeNode { id: 'test_new' }) SET newt.type='Condition', newt.label='Token', newt.status='active', newt.created_at=1
        MERGE (src)-[r1:CONNECTION { type: 'TRIGGERS' }]->(oldt)
          SET r1.valid_from='2026-06-01', r1.valid_to='Infinity', r1.document_date='2026-06-01', r1.doc_ts=$oldTs, r1.description='emits logs'
        MERGE (src)-[r2:CONNECTION { type: 'TRIGGERS' }]->(newt)
          SET r2.valid_from='2026-06-10', r2.valid_to='Infinity', r2.document_date='2026-06-10', r2.doc_ts=$newTs, r2.description='issues token'
        `,
        { oldTs: ms("2026-06-01"), newTs: ms("2026-06-10") }
      )
    );

    const retired = await runTimelineHealer();
    expect(retired).toBe(0); // judge unreachable -> never retires (safety)

    const both = await withSession((s) =>
      s.run(`MATCH (:LatticeNode { id:'test_src' })-[r:CONNECTION]->() RETURN r.valid_to AS validTo`)
    );
    expect(both.records.every((r) => r.get("validTo") === "Infinity")).toBe(true);
  });

  it("revertHeal re-opens a retired edge (timeline revert path, no LLM)", async () => {
    // Seed an already-retired edge + its audit event, then revert it.
    const before = JSON.stringify({
      source: "test_rsrc",
      target: "test_rdst",
      type: "TRIGGERS",
      document_date: "2026-06-01",
      prevValidTo: "Infinity",
    });
    await withSession((s) =>
      s.run(
        `
        MERGE (a:LatticeNode { id: 'test_rsrc' }) SET a.status='active', a.created_at=1
        MERGE (b:LatticeNode { id: 'test_rdst' }) SET b.status='active', b.created_at=1
        MERGE (a)-[r:CONNECTION { type:'TRIGGERS' }]->(b)
          SET r.valid_to='2026-06-10', r.document_date='2026-06-01', r.valid_from='2026-06-01'
        CREATE (e:HealEvent { id:'test_heal_rev', kind:'timeline',
          target_ref:'test_rsrc-[TRIGGERS]->test_rdst', actor:'test', ts:1,
          before_json:$before, after_json:'{}', reverted:false })
        `,
        { before }
      )
    );

    const ok = await revertHeal("test_heal_rev");
    expect(ok).toBe(true);

    const res = await withSession((s) =>
      s.run(`MATCH (:LatticeNode { id:'test_rsrc' })-[r:CONNECTION]->(:LatticeNode { id:'test_rdst' }) RETURN r.valid_to AS validTo`)
    );
    expect(res.records[0].get("validTo")).toBe("Infinity");
  });

  it("integrity healer removes a self-loop and revert restores it", async () => {
    await withSession((s) =>
      s.run(
        `MERGE (n:LatticeNode { id: 'test_loop' }) SET n.type='System', n.label='loop', n.status='active', n.created_at=1
         MERGE (n)-[r:CONNECTION { type:'DEPENDS_ON' }]->(n)
           SET r.valid_from='2026-06-01', r.valid_to='Infinity', r.document_date='2026-06-01', r.doc_ts=$ts`,
        { ts: ms("2026-06-01") }
      )
    );

    const repaired = await runIntegrityHealer();
    expect(repaired).toBeGreaterThanOrEqual(1);

    const gone = await withSession((s) =>
      s.run(`MATCH (n:LatticeNode { id:'test_loop' })-[r:CONNECTION]->(n) RETURN count(r) AS n`)
    );
    expect(Number(gone.records[0].get("n"))).toBe(0);

    const ev = await withSession((s) =>
      s.run(`MATCH (e:HealEvent { kind:'integrity' }) WHERE e.target_ref CONTAINS 'test_loop' RETURN e.id AS id`)
    );
    await revertHeal(ev.records[0].get("id") as string);

    const restored = await withSession((s) =>
      s.run(`MATCH (n:LatticeNode { id:'test_loop' })-[r:CONNECTION]->(n) RETURN count(r) AS n`)
    );
    expect(Number(restored.records[0].get("n"))).toBe(1);
  });
});
