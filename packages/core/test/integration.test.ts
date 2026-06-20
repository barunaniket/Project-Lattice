import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { runTimelineHealer } from "../src/healers/timeline.js";
import { runIntegrityHealer } from "../src/healers/integrity.js";
import { mergeNodes } from "../src/healers/dedup.js";
import { revertHeal } from "../src/heal-audit.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";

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

  it("dedup mergeNodes remaps edges + tombstones without violating the unique-id constraint", async () => {
    // Regression for the bug where MERGE bound the survivor inline and created a duplicate node.
    await withSession((s) =>
      s.run(`
        MERGE (surv:LatticeNode { id: 'test_surv' }) SET surv.type='System', surv.label='Survivor', surv.status='active', surv.created_at=1
        MERGE (dup:LatticeNode { id: 'test_dup' })  SET dup.type='System',  dup.label='Duplicate', dup.status='active', dup.created_at=2
        MERGE (inn:LatticeNode { id: 'test_in' })   SET inn.type='Person',  inn.label='Inbound',   inn.status='active', inn.created_at=1
        MERGE (out:LatticeNode { id: 'test_out' })  SET out.type='System',  out.label='Outbound',  out.status='active', out.created_at=1
        MERGE (inn)-[:CONNECTION { type:'RESPONSIBLE_FOR' }]->(dup)
        MERGE (dup)-[:CONNECTION { type:'DEPENDS_ON' }]->(out)
      `)
    );

    const row = (id: string) => ({ id, type: "System", label: id, embedding: null, createdAt: 1 });
    await expect(mergeNodes(row("test_surv"), row("test_dup"))).resolves.toBeUndefined();

    const res = await withSession(async (s) => {
      const dup = await s.run(`MATCH (d:LatticeNode { id:'test_dup' }) RETURN coalesce(d.status,'active') AS status, d.merged_into AS into`);
      const inbound = await s.run(`MATCH (:LatticeNode { id:'test_in' })-[r:CONNECTION]->(t:LatticeNode) RETURN t.id AS to`);
      const outbound = await s.run(`MATCH (s:LatticeNode)-[r:CONNECTION]->(:LatticeNode { id:'test_out' }) RETURN s.id AS from`);
      const survCount = await s.run(`MATCH (n:LatticeNode { id:'test_surv' }) RETURN count(n) AS n`);
      return {
        dupStatus: dup.records[0].get("status"),
        dupInto: dup.records[0].get("into"),
        inboundTo: inbound.records.map((r) => r.get("to")),
        outboundFrom: outbound.records.map((r) => r.get("from")),
        survCount: Number(survCount.records[0].get("n")),
      };
    });

    expect(res.survCount).toBe(1); // no duplicate survivor node was created
    expect(res.dupStatus).toBe("tombstoned");
    expect(res.dupInto).toBe("test_surv");
    expect(res.inboundTo).toContain("test_surv"); // inbound edge remapped to survivor
    expect(res.outboundFrom).toContain("test_surv"); // outbound edge remapped to survivor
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

  it("provenance: best-source-wins on re-assert (both commit orderings) for nodes AND edges", async () => {
    // A fragment asserting one node, plus an edge to a second node (so we test edge provenance too).
    const frag = (id: string): any => ({
      document_date: "2026-06-01",
      nodes: [
        { id, type: "System", label: id },
        { id: `${id}_t`, type: "System", label: `${id}_t` },
      ],
      edges: [{ source: id, target: `${id}_t`, type: "DEPENDS_ON", description: "x" }],
    });

    // 1. comms (0.4) FIRST, then doc (0.8) -> must UPGRADE to doc/0.8.
    await reconcileAndCommitGraph(frag("test_bsw_up"), provenanceFor("comms", "chan-1"));
    await reconcileAndCommitGraph(frag("test_bsw_up"), provenanceFor("doc", "handbook"));
    // 2. doc (0.8) FIRST, then comms (0.4) -> must NOT downgrade.
    await reconcileAndCommitGraph(frag("test_bsw_keep"), provenanceFor("doc", "handbook"));
    await reconcileAndCommitGraph(frag("test_bsw_keep"), provenanceFor("comms", "chan-1"));
    // 3. comms only -> stays 0.4.
    await reconcileAndCommitGraph(frag("test_bsw_comms"), provenanceFor("comms", "chan-1"));

    const node = (id: string) =>
      withSession((s) =>
        s.run(`MATCH (n:LatticeNode { id: $id }) RETURN n.source_class AS sc, n.source_authority AS sa, n.source_ref AS ref`, { id })
      );
    const edge = (id: string) =>
      withSession((s) =>
        s.run(`MATCH (:LatticeNode { id: $id })-[r:CONNECTION]->() RETURN r.source_class AS sc, r.source_authority AS sa`, { id })
      );

    const up = (await node("test_bsw_up")).records[0];
    const upEdge = (await edge("test_bsw_up")).records[0];
    const keep = (await node("test_bsw_keep")).records[0];
    const comms = (await node("test_bsw_comms")).records[0];

    // comms-first then doc -> upgraded (node + edge), and source_ref switched to the doc's.
    expect(up.get("sc")).toBe("doc");
    expect(Number(up.get("sa"))).toBeCloseTo(0.8);
    expect(up.get("ref")).toBe("handbook");
    expect(upEdge.get("sc")).toBe("doc");
    expect(Number(upEdge.get("sa"))).toBeCloseTo(0.8);

    // doc-first then comms -> NOT downgraded.
    expect(keep.get("sc")).toBe("doc");
    expect(Number(keep.get("sa"))).toBeCloseTo(0.8);

    // comms only -> stays 0.4.
    expect(comms.get("sc")).toBe("comms");
    expect(Number(comms.get("sa"))).toBeCloseTo(0.4);
  });
});
