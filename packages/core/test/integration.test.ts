import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { runTimelineHealer } from "../src/healers/timeline.js";
import { runIntegrityHealer } from "../src/healers/integrity.js";
import { reviseBeliefs } from "../src/healers/reasoner.js";
import { mergeNodes } from "../src/healers/dedup.js";
import { getActiveNodes, evictFromCache, resetDedupCache } from "../src/healers/dedup-cache.js";
import { revertHeal, recordHeal, getHealEvent, getHealsForEdge } from "../src/heal-audit.js";
import { reconcileAndCommitGraph } from "../src/database.js";
import { provenanceFor } from "../src/provenance.js";
import { reconstructTimeline, runDecayStats, loadDecayStats } from "../src/temporal.js";
import { runCausalAnalysis } from "../src/healers/causal.js";
import { computeImpact } from "../src/impact.js";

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
  await withSession((s) => s.run(`MATCH (d:DecayStat) WHERE d.key STARTS WITH 'TEST_' DELETE d`));
  await withSession((s) => s.run(`MATCH (p:NonCausalPair) WHERE p.key CONTAINS 'test_' DELETE p`));
  await withSession((s) => s.run(`MATCH (pr:Procedure) WHERE pr.name STARTS WITH 'test_' DETACH DELETE pr`));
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

  it("recordHeal persists the judge argument trace; getHealEvent + getHealsForEdge return it", async () => {
    const trace = {
      verdict: true,
      confidence: 0.83,
      reasoning: "the newer message reassigns ownership to Sam",
      alternatives: ["the two could coexist as co-owners"],
    };
    let id = "";
    await withSession((s) =>
      s.executeWrite(async (tx) => {
        id = await recordHeal(
          tx,
          "timeline",
          "test_exp_src-[RESPONSIBLE_FOR]->test_exp_tgt",
          { source: "test_exp_src" },
          { supersededBy: "Sam" },
          trace
        );
      })
    );

    const ev = await getHealEvent(id);
    expect(ev?.reasoning?.confidence).toBeCloseTo(0.83, 5);
    expect(ev?.reasoning?.reasoning).toContain("ownership");
    expect(ev?.reasoning?.alternatives).toHaveLength(1);

    // Look-up by edge (matches both target_ref shapes) — what /ask?explain=true uses.
    const byEdge = await getHealsForEdge("test_exp_src", "RESPONSIBLE_FOR", "test_exp_tgt", 1);
    expect(byEdge[0]?.reasoning?.verdict).toBe(true);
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

  it("integrity (scoped) catches a dangling edge iff the tombstoned endpoint is in scope", async () => {
    // The shape a dedup merge leaves behind: active A -> tombstoned B (a dangling edge). The
    // scope-before-load change pushes the dirty filter INTO Cypher, so this asserts (a) an
    // out-of-scope cycle does NOT touch the edge (the filter really filters), and (b) once the
    // tombstoned endpoint is in scope — which the merge guarantees by re-marking it dirty — the
    // dangling edge is still caught and removed (no leak).
    await withSession((s) =>
      s.run(`
        MERGE (a:LatticeNode { id:'test_dangle_a' }) SET a.type='System', a.label='A', a.status='active', a.created_at=1
        MERGE (b:LatticeNode { id:'test_dangle_b' }) SET b.type='System', b.label='B', b.status='tombstoned', b.created_at=1
        MERGE (a)-[r:CONNECTION { type:'DEPENDS_ON' }]->(b)
          SET r.valid_from='2026-06-01', r.valid_to='Infinity', r.document_date='2026-06-01'
      `)
    );

    const mkCtx = (scope: Set<string> | null) => ({
      scope,
      frozen: new Set<string>(),
      budget: 100,
      escalateSamples: 1,
      report: { candidates: 0, judgeCalls: 0, mutations: 0 },
    });
    const danglingCount = async () =>
      Number(
        (
          await withSession((s) =>
            s.run(
              `MATCH (:LatticeNode { id:'test_dangle_a' })-[r:CONNECTION]->(:LatticeNode { id:'test_dangle_b' }) RETURN count(r) AS n`
            )
          )
        ).records[0].get("n")
      );

    // Out-of-scope cycle: the Cypher scope filter must leave this edge untouched.
    const skipped = await runIntegrityHealer(mkCtx(new Set(["test_unrelated"])));
    expect(skipped).toBe(0);
    expect(await danglingCount()).toBe(1);

    // In-scope cycle (tombstoned endpoint is dirty): the dangling edge is caught and removed.
    const repaired = await runIntegrityHealer(mkCtx(new Set(["test_dangle_b"])));
    expect(repaired).toBeGreaterThanOrEqual(1);
    expect(await danglingCount()).toBe(0);
  });

  it("reviseBeliefs retires an inferred edge when a MIDDLE premise dies (batched premise-key lookup)", async () => {
    // Stated chain A->B->C plus the inferred transitive edge A->C derived from BOTH premises. This
    // exercises the case where the dying premise (B->C) shares no endpoint with the inferred edge
    // (A,C) — so the premise-key liveness check (not endpoint scoping) is what must catch it.
    await withSession((s) =>
      s.run(`
        MERGE (a:LatticeNode { id:'test_rb_a' }) SET a.type='System', a.label='A', a.status='active', a.created_at=1
        MERGE (b:LatticeNode { id:'test_rb_b' }) SET b.type='System', b.label='B', b.status='active', b.created_at=1
        MERGE (c:LatticeNode { id:'test_rb_c' }) SET c.type='System', c.label='C', c.status='active', c.created_at=1
        MERGE (a)-[r1:CONNECTION { type:'DEPENDS_ON' }]->(b) SET r1.valid_to='Infinity'
        MERGE (b)-[r2:CONNECTION { type:'DEPENDS_ON' }]->(c) SET r2.valid_to='Infinity'
        MERGE (a)-[ri:CONNECTION { type:'DEPENDS_ON' }]->(c)
          SET ri.valid_to='Infinity', ri.inferred=true,
              ri.derived_from=['test_rb_a|DEPENDS_ON|test_rb_b','test_rb_b|DEPENDS_ON|test_rb_c']
      `)
    );

    const inferredValidTo = async () =>
      (
        await withSession((s) =>
          s.run(
            `MATCH (:LatticeNode { id:'test_rb_a' })-[r:CONNECTION { type:'DEPENDS_ON' }]->(:LatticeNode { id:'test_rb_c' })
             WHERE coalesce(r.inferred,false)=true RETURN r.valid_to AS vt`
          )
        )
      ).records[0].get("vt");

    // All premises live -> the inference survives.
    expect(await reviseBeliefs()).toBe(0);
    expect(await inferredValidTo()).toBe("Infinity");

    // Retire the MIDDLE premise B->C -> the inferred A->C must be retired (a premise died).
    await withSession((s) =>
      s.run(
        `MATCH (:LatticeNode { id:'test_rb_b' })-[r:CONNECTION { type:'DEPENDS_ON' }]->(:LatticeNode { id:'test_rb_c' })
         SET r.valid_to='2026-06-15'`
      )
    );
    expect(await reviseBeliefs()).toBe(1);
    expect(await inferredValidTo()).not.toBe("Infinity");
  });

  it("dedup cache: warms, reflects an in-scope change, and drops tombstoned nodes (both eviction routes)", async () => {
    resetDedupCache();
    await withSession((s) =>
      s.run(`
        MERGE (a:LatticeNode { id:'test_dc_a' }) SET a.type='System', a.label='Alpha', a.status='active', a.created_at=1, a.embedding=[0.1,0.2]
        MERGE (b:LatticeNode { id:'test_dc_b' }) SET b.type='System', b.label='Beta',  b.status='active', b.created_at=2, b.embedding=[0.3,0.4]
      `)
    );
    const byId = (rows: { id: string; label: string }[]) => new Map(rows.map((n) => [n.id, n]));

    // Warm (scope === null = full read) sees both.
    let rows = byId(await getActiveNodes(null));
    expect(rows.get("test_dc_a")?.label).toBe("Alpha");
    expect(rows.get("test_dc_b")?.label).toBe("Beta");

    // A SCOPED refresh of {a} reflects a's DB change; b is served unchanged from memory.
    await withSession((s) => s.run(`MATCH (n:LatticeNode { id:'test_dc_a' }) SET n.label='Alpha Prime'`));
    rows = byId(await getActiveNodes(new Set(["test_dc_a"])));
    expect(rows.get("test_dc_a")?.label).toBe("Alpha Prime");
    expect(rows.get("test_dc_b")?.label).toBe("Beta");

    // Route 1 — explicit eviction (the merge path, duplicate may be out of scope).
    await withSession((s) => s.run(`MATCH (n:LatticeNode { id:'test_dc_b' }) SET n.status='tombstoned'`));
    evictFromCache(["test_dc_b"]);
    rows = byId(await getActiveNodes(new Set(["test_dc_a"])));
    expect(rows.has("test_dc_b")).toBe(false);

    // Route 2 — a tombstoned node that is IN scope is dropped by the scoped refresh, no explicit evict.
    await withSession((s) => s.run(`MATCH (n:LatticeNode { id:'test_dc_a' }) SET n.status='tombstoned'`));
    rows = byId(await getActiveNodes(new Set(["test_dc_a"])));
    expect(rows.has("test_dc_a")).toBe(false);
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

  it("reconstructTimeline returns the chronological asserted+retired events for an entity", async () => {
    // Billing owned by Priya (Jan), then retired and reassigned to Sam (March).
    await withSession((s) =>
      s.run(`
        MERGE (b:LatticeNode { id:'test_billing' }) SET b.type='System', b.label='Billing', b.status='active', b.created_at=1
        MERGE (p:LatticeNode { id:'test_priya' })   SET p.type='Person', p.label='Priya', p.status='active', p.created_at=1
        MERGE (sa:LatticeNode { id:'test_sam' })     SET sa.type='Person', sa.label='Sam', sa.status='active', sa.created_at=1
        MERGE (p)-[r1:CONNECTION { type:'RESPONSIBLE_FOR' }]->(b)
          SET r1.valid_from='2026-01-01', r1.valid_to='2026-03-01', r1.document_date='2026-01-01'
        MERGE (sa)-[r2:CONNECTION { type:'RESPONSIBLE_FOR' }]->(b)
          SET r2.valid_from='2026-03-01', r2.valid_to='Infinity', r2.document_date='2026-03-01'
      `)
    );

    const t = await reconstructTimeline("test_billing");
    // Events: Priya asserted (Jan), Priya retired (Mar), Sam asserted (Mar) — chronological.
    expect(t.events.length).toBeGreaterThanOrEqual(3);
    expect(t.events[0]).toMatchObject({ date: "2026-01-01", kind: "asserted", source: "test_priya" });
    const samCurrent = t.events.find((e) => e.source === "test_sam" && e.kind === "asserted");
    expect(samCurrent?.current).toBe(true);
    const priyaRetired = t.events.find((e) => e.source === "test_priya" && e.kind === "retired");
    expect(priyaRetired?.date).toBe("2026-03-01");
  });

  it("runDecayStats computes a median lifespan per (type, source class) from retired edges", async () => {
    // Five retired edges (decayMinSamples=5) with 10/15/20/25/30-day lifespans -> median 20.
    await withSession((s) =>
      s.run(`
        UNWIND [['2026-01-01','2026-01-11'],['2026-01-01','2026-01-16'],['2026-01-01','2026-01-21'],
                ['2026-01-01','2026-01-26'],['2026-01-01','2026-01-31']] AS span
        CREATE (a:LatticeNode { id: 'test_decay_a_' + span[1] })
        CREATE (b:LatticeNode { id: 'test_decay_b_' + span[1] })
        CREATE (a)-[r:CONNECTION { type:'TEST_DECAY' }]->(b)
        SET r.valid_from=span[0], r.valid_to=span[1], r.source_class='comms'
      `)
    );
    await runDecayStats();
    const stats = await loadDecayStats();
    const row = stats.find((x) => x.type === "TEST_DECAY" && x.sourceClass === "comms");
    expect(row).toBeDefined();
    expect(row?.medianDays).toBeCloseTo(20, 0);
    // cleanup the bespoke decay nodes/edges
    await withSession((s) => s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_decay_' DETACH DELETE n`));
    await withSession((s) => s.run(`MATCH (d:DecayStat { key:'TEST_DECAY|comms' }) DELETE d`));
  });

  it("causal healer FAILS SAFE: asserts no :CAUSES link when the causal judge is unreachable", async () => {
    // An intervention on X, a downstream dependent Y (Y DEPENDS_ON X), and a later change on Y in-window.
    await withSession((s) =>
      s.run(
        `
        MERGE (actor:LatticeNode { id:'test_cz_actor' }) SET actor.type='Person', actor.label='Lead', actor.status='active', actor.created_at=1
        MERGE (x:LatticeNode { id:'test_cz_x' }) SET x.type='System', x.label='Billing', x.status='active', x.created_at=1
        MERGE (y:LatticeNode { id:'test_cz_y' }) SET y.type='System', y.label='Checkout', y.status='active', y.created_at=1
        MERGE (w:LatticeNode { id:'test_cz_w' }) SET w.type='Process', w.label='Refund Flow', w.status='active', w.created_at=1
        MERGE (actor)-[iv:CONNECTION { type:'INTERVENTION' }]->(x)
          SET iv.valid_to='Infinity', iv.document_date='2026-02-01', iv.doc_ts=$ivTs, iv.description='migrated billing to Stripe'
        MERGE (y)-[dep:CONNECTION { type:'DEPENDS_ON' }]->(x)
          SET dep.valid_to='Infinity', dep.document_date='2026-01-01', dep.doc_ts=$depTs
        MERGE (y)-[chg:CONNECTION { type:'TRIGGERS' }]->(w)
          SET chg.valid_to='Infinity', chg.document_date='2026-02-10', chg.doc_ts=$chgTs, chg.description='new refund step'
        `,
        { ivTs: ms("2026-02-01"), depTs: ms("2026-01-01"), chgTs: ms("2026-02-10") }
      )
    );

    const linked = await runCausalAnalysis();
    expect(linked).toBe(0); // judge unreachable -> never asserts a causal link (safety)
    const causes = await withSession((s) => s.run(`MATCH (:LatticeNode { id:'test_cz_x' })-[r:CAUSES]->() RETURN count(r) AS n`));
    expect(Number(causes.records[0].get("n"))).toBe(0);
  });

  it("computeImpact returns the blast radius: dependents, owners, and referencing procedures", async () => {
    await withSession((s) =>
      s.run(`
        MERGE (x:LatticeNode { id:'test_im_x' }) SET x.type='System', x.label='LegacyAuth', x.status='active', x.created_at=1
        MERGE (y:LatticeNode { id:'test_im_y' }) SET y.type='System', y.label='Gateway', y.status='active', y.created_at=1
        MERGE (z:LatticeNode { id:'test_im_z' }) SET z.type='System', z.label='Portal', z.status='active', z.created_at=1
        MERGE (p:LatticeNode { id:'test_im_owner' }) SET p.type='Person', p.label='Dana', p.status='active', p.created_at=1
        MERGE (y)-[d1:CONNECTION { type:'DEPENDS_ON' }]->(x) SET d1.valid_to='Infinity'
        MERGE (z)-[d2:CONNECTION { type:'DEPENDS_ON' }]->(y) SET d2.valid_to='Infinity'
        MERGE (p)-[o:CONNECTION { type:'RESPONSIBLE_FOR' }]->(x) SET o.valid_to='Infinity'
        MERGE (pr:Procedure { name:'test_auth_rotation' })
          SET pr.status='confirmed', pr.trigger='when rotating LegacyAuth keys', pr.steps=['notify Dana'], pr.escalation='', pr.confidence=0.9
      `)
    );

    const impact = await computeImpact("test_im_x");
    expect(impact.label).toBe("LegacyAuth");
    // Gateway (1 hop) and Portal (2 hops, via Gateway) both depend on LegacyAuth transitively.
    const depIds = impact.dependents.map((d) => d.id);
    expect(depIds).toContain("test_im_y");
    expect(depIds).toContain("test_im_z");
    // Owner of the entity is in the blast radius.
    expect(impact.owners.map((o) => o.id)).toContain("test_im_owner");
    // The confirmed procedure that mentions "LegacyAuth" is surfaced.
    expect(impact.procedures.map((p) => p.name)).toContain("test_auth_rotation");
  });
});
