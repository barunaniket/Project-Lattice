import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import {
  contradictionAction,
  contradictionPairKey,
  linkContradiction,
  sweepStatedContradictions,
  autoResolveSettled,
  resolveContradiction,
  listContradictions,
  openContradictionCount,
  loadOpenContradictionKeys,
} from "../src/contradictions.js";
import { revertHeal, getHealsForEdge } from "../src/heal-audit.js";
import { ALLOWED_EDGE_TYPES } from "../src/extractor.js";
import { config } from "../src/config.js";
import type { JudgeVerdict } from "../src/llm.js";

/**
 * §2.2 argumentation layer. Pure-logic tests run everywhere; the DB-backed suite is gated behind
 * LATTICE_RUN_DB_TESTS=1 (throwaway Memgraph — see integration.test.ts). None of these call an LLM:
 * linkContradiction takes an already-confirmed judge trace, and resolution/sweeps are judge-free.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

const TRACE: JudgeVerdict = {
  verdict: true,
  confidence: 0.9,
  reasoning: "Mutual OVERRIDES cannot both hold.",
  alternatives: ["COEXIST rejected: the relation is asymmetric"],
};

describe("argumentation (pure logic)", () => {
  it("links when authorities are close, retires on a clear gap", () => {
    expect(contradictionAction(0.5, 0.5)).toBe("link");
    expect(contradictionAction(0.5, 0.6)).toBe("link"); // gap 0.1 < default 0.2
    expect(contradictionAction(0.9, 0.4)).toBe("retire"); // gap 0.5
    expect(contradictionAction(0.3, 0.9)).toBe("retire"); // direction-independent
  });

  it("treats unknown authority as the midpoint", () => {
    expect(contradictionAction(null, null)).toBe("link"); // 0.5 vs 0.5
    expect(contradictionAction(null, 0.9)).toBe("retire"); // 0.5 vs 0.9 -> gap 0.4
    expect(contradictionAction(0.55, null)).toBe("link"); // gap 0.05
  });

  it("pair key is order-independent and matches the healer's memo format", () => {
    const k1 = contradictionPairKey("a", "OVERRIDES", "b");
    const k2 = contradictionPairKey("b", "OVERRIDES", "a");
    expect(k1).toBe(k2);
    expect(k1).toBe("a|OVERRIDES|b::b|OVERRIDES|a");
  });

  it("CONTRADICTS is an allowed edge type the extractor can emit", () => {
    expect(ALLOWED_EDGE_TYPES.options).toContain("CONTRADICTS");
  });
});

describe.skipIf(!runDb)("argumentation (integration)", () => {
  const A = "test_contra_a";
  const B = "test_contra_b";

  async function cleanup(): Promise<void> {
    await withSession((s) =>
      s.run(`MATCH (n:LatticeNode) WHERE n.id STARTS WITH 'test_contra' DETACH DELETE n`)
    );
    await withSession((s) =>
      s.run(`MATCH (c:Contradiction) WHERE c.a_id STARTS WITH 'test_contra'
             OPTIONAL MATCH (c)-[:HAS_ARGUMENT]->(arg:Argument) DETACH DELETE c, arg`)
    );
    await withSession((s) => s.run(`MATCH (e:HealEvent) WHERE e.target_ref CONTAINS 'test_contra' DELETE e`));
    await withSession((s) => s.run(`MATCH (p:CoexistEdgePair) WHERE p.key CONTAINS 'test_contra' DELETE p`));
    await withSession((s) => s.run(`MATCH (rl:RevertLesson) WHERE rl.target_ref CONTAINS 'test_contra' DELETE rl`));
  }

  /** Reciprocal OVERRIDES conflict between A and B (the healer's structural trigger). */
  async function seedReciprocal(aId = A, bId = B): Promise<void> {
    await withSession((s) =>
      s.run(
        `
        MERGE (a:LatticeNode { id: $aId }) SET a.type='Policy', a.label='REST Standard', a.status='active'
        MERGE (b:LatticeNode { id: $bId }) SET b.type='Policy', b.label='gRPC Standard', b.status='active'
        MERGE (a)-[r1:CONNECTION { type: 'OVERRIDES' }]->(b)
          SET r1.valid_from='2026-06-01', r1.valid_to=$inf, r1.document_date='2026-06-01',
              r1.doc_ts=1, r1.description='Eng says REST replaces gRPC', r1.source_authority=0.5
        MERGE (b)-[r2:CONNECTION { type: 'OVERRIDES' }]->(a)
          SET r2.valid_from='2026-06-02', r2.valid_to=$inf, r2.document_date='2026-06-02',
              r2.doc_ts=2, r2.description='Platform says gRPC replaces REST', r2.source_authority=0.5
        `,
        { aId, bId, inf: config.validToInfinity }
      )
    );
  }

  function linkInput(aId = A, bId = B) {
    return {
      aId,
      aLabel: "REST Standard",
      bId,
      bLabel: "gRPC Standard",
      type: "OVERRIDES",
      positionA: `"REST Standard" -[OVERRIDES]-> "gRPC Standard": Eng says REST replaces gRPC`,
      reasoningA: "Eng says REST replaces gRPC",
      authorityA: 0.5,
      dateA: "2026-06-01",
      positionB: `"gRPC Standard" -[OVERRIDES]-> "REST Standard": Platform says gRPC replaces REST`,
      reasoningB: "Platform says gRPC replaces REST",
      authorityB: 0.5,
      dateB: "2026-06-02",
      trace: TRACE,
    };
  }

  beforeAll(async () => {
    await initSchema();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await closeDriver();
  });

  it("link-and-flag keeps BOTH facts and is idempotent, audited, and listable", async () => {
    await seedReciprocal();
    const cid = await linkContradiction(linkInput());
    expect(cid).not.toBeNull();

    // Both underlying edges are still active — nothing was retired.
    const active = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (:LatticeNode { id: $a })-[r1:CONNECTION { type: 'OVERRIDES' }]->(:LatticeNode { id: $b }),
               (:LatticeNode { id: $b })-[r2:CONNECTION { type: 'OVERRIDES' }]->(:LatticeNode { id: $a })
         WHERE r1.valid_to = $inf AND r2.valid_to = $inf RETURN count(*) AS n`,
        { a: A, b: B, inf: config.validToInfinity }
      );
      return Number(r.records[0].get("n"));
    });
    expect(active).toBe(1);

    // The marker edge exists, is derived, and points at the record.
    const marker = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (:LatticeNode { id: $a })-[m:CONNECTION { type: 'CONTRADICTS' }]->(:LatticeNode { id: $b })
         RETURN m.inferred AS inferred, m.contradiction_id AS cid, m.valid_to AS validTo`,
        { a: A, b: B }
      );
      return r.records[0];
    });
    expect(marker.get("inferred")).toBe(true);
    expect(marker.get("cid")).toBe(cid);
    expect(marker.get("validTo")).toBe(config.validToInfinity);

    // Audited: a contradiction_link heal event on the marker ref, carrying the judge trace.
    const heals = await getHealsForEdge(A, "CONTRADICTS", B);
    expect(heals.length).toBeGreaterThan(0);
    expect(heals[0].kind).toBe("contradiction_link");
    expect(heals[0].reasoning?.reasoning).toBe(TRACE.reasoning);

    // Listable with both sides' arguments; counted; skip-set contains the pair.
    const open = await listContradictions("open");
    const rec = open.find((c) => c.id === cid);
    expect(rec).toBeDefined();
    expect(rec!.arguments.map((x) => x.side).sort()).toEqual(["a", "b"]);
    expect(await openContradictionCount()).toBeGreaterThan(0);
    expect((await loadOpenContradictionKeys()).has(contradictionPairKey(A, "OVERRIDES", B))).toBe(true);

    // Idempotent: linking the same open pair again writes nothing.
    expect(await linkContradiction(linkInput())).toBeNull();
  });

  it("human resolution 'a' retires the losing edge (audited) and closes the record", async () => {
    const open = await listContradictions("open");
    const rec = open.find((c) => c.aId === A);
    expect(rec).toBeDefined();

    expect(await resolveContradiction(rec!.id, "a", "tester")).toBe(true);

    // Side a won -> the b->a edge was retired; a->b survives.
    const after = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (:LatticeNode { id: $b })-[r2:CONNECTION { type: 'OVERRIDES' }]->(:LatticeNode { id: $a })
         RETURN r2.valid_to AS loserValidTo`,
        { a: A, b: B }
      );
      return r.records[0];
    });
    expect(after.get("loserValidTo")).not.toBe(config.validToInfinity);

    // The record is closed and the marker retired; resolving again is a no-op.
    const resolved = await listContradictions("resolved");
    const closed = resolved.find((c) => c.id === rec!.id);
    expect(closed?.resolution).toBe("a");
    expect(closed?.resolvedBy).toBe("tester");
    expect(await resolveContradiction(rec!.id, "b")).toBe(false);

    // The retirement is a normal 'contradiction' heal — reversible via the existing path.
    const loserHeals = await getHealsForEdge(B, "OVERRIDES", A);
    expect(loserHeals.some((h) => h.kind === "contradiction")).toBe(true);
  });

  it("reverting a contradiction_link deletes the marker and the record", async () => {
    const A2 = "test_contra_c";
    const B2 = "test_contra_d";
    await seedReciprocal(A2, B2);
    const cid = await linkContradiction({ ...linkInput(A2, B2) });
    expect(cid).not.toBeNull();

    const heals = await getHealsForEdge(A2, "CONTRADICTS", B2);
    const linkEvent = heals.find((h) => h.kind === "contradiction_link");
    expect(linkEvent).toBeDefined();
    expect(await revertHeal(linkEvent!.id)).toBe(true);

    const gone = await withSession(async (s) => {
      const r = await s.run(
        `OPTIONAL MATCH (:LatticeNode { id: $a })-[m:CONNECTION { type: 'CONTRADICTS' }]->(:LatticeNode { id: $b })
         OPTIONAL MATCH (c:Contradiction { id: $cid })
         RETURN m IS NULL AS noMarker, c IS NULL AS noRecord`,
        { a: A2, b: B2, cid }
      );
      return r.records[0];
    });
    expect(gone.get("noMarker")).toBe(true);
    expect(gone.get("noRecord")).toBe(true);
  });

  it("auto-resolves a record once a later change settles the conflict", async () => {
    const A3 = "test_contra_e";
    const B3 = "test_contra_f";
    await seedReciprocal(A3, B3);
    const cid = await linkContradiction({ ...linkInput(A3, B3) });
    expect(cid).not.toBeNull();

    // A later supersession retires one side out from under the record.
    await withSession((s) =>
      s.run(
        `MATCH (:LatticeNode { id: $b })-[r:CONNECTION { type: 'OVERRIDES' }]->(:LatticeNode { id: $a })
         SET r.valid_to = '2026-07-01'`,
        { a: A3, b: B3 }
      )
    );
    expect(await autoResolveSettled()).toBeGreaterThan(0);

    const all = await listContradictions("all");
    const rec = all.find((c) => c.id === cid);
    expect(rec?.status).toBe("resolved");
    expect(rec?.resolution).toBe("superseded");
  });

  it("materializes records for extractor-stated CONTRADICTS edges (swept once)", async () => {
    const A4 = "test_contra_g";
    const B4 = "test_contra_h";
    await withSession((s) =>
      s.run(
        `
        MERGE (a:LatticeNode { id: $a }) SET a.type='Policy', a.label='Wiki Refund Policy', a.status='active'
        MERGE (b:LatticeNode { id: $b }) SET b.type='Policy', b.label='Slack Refund Policy', b.status='active'
        MERGE (a)-[r:CONNECTION { type: 'CONTRADICTS' }]->(b)
          SET r.valid_from='2026-06-20', r.valid_to=$inf, r.document_date='2026-06-20', r.doc_ts=3,
              r.description='Wiki says $10k needs VP approval; Slack thread says the threshold dropped to $5k'
        `,
        { a: A4, b: B4, inf: config.validToInfinity }
      )
    );
    expect(await sweepStatedContradictions()).toBeGreaterThan(0);
    expect(await sweepStatedContradictions()).toBe(0); // stamped — never swept twice

    const open = await listContradictions("open");
    const rec = open.find((c) => c.aId === A4);
    expect(rec?.kind).toBe("stated");
    expect(rec?.arguments.length).toBe(2);

    // Resolving a stated record retires the stated CONTRADICTS edge itself.
    expect(await resolveContradiction(rec!.id, "coexist", "tester")).toBe(true);
    const edge = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (:LatticeNode { id: $a })-[m:CONNECTION { type: 'CONTRADICTS' }]->(:LatticeNode { id: $b })
         RETURN m.valid_to AS validTo`,
        { a: A4, b: B4 }
      );
      return r.records[0];
    });
    expect(edge.get("validTo")).not.toBe(config.validToInfinity);
  });
});
