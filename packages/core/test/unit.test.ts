import { describe, it, expect } from "vitest";
import { cosineSimilarity } from "../src/llm.js";
import { Mutex } from "../src/lock.js";
import { chooseSurvivor, memoKey, buildCandidates, isAcronymPair, NodeRow } from "../src/healers/dedup.js";
import { GraphFragmentSchema } from "../src/extractor.js";

describe("cosineSimilarity", () => {
  it("is 1 for identical vectors and 0 for orthogonal", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });
  it("returns 0 for degenerate / mismatched input", () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
  });
});

describe("chooseSurvivor", () => {
  it("keeps the oldest node (smallest created_at)", () => {
    const a = { id: "long_id_a", createdAt: 100 };
    const b = { id: "b", createdAt: 200 };
    const { survivor, duplicate } = chooseSurvivor(a, b);
    expect(survivor.id).toBe("long_id_a");
    expect(duplicate.id).toBe("b");
  });
  it("tie-breaks on shorter id when created_at is equal", () => {
    const a = { id: "aaa", createdAt: 100 };
    const b = { id: "bb", createdAt: 100 };
    expect(chooseSurvivor(a, b).survivor.id).toBe("bb");
  });
  it("is deterministic regardless of argument order", () => {
    const a = { id: "x", createdAt: 100 };
    const b = { id: "y", createdAt: 200 };
    expect(chooseSurvivor(a, b).survivor.id).toBe(chooseSurvivor(b, a).survivor.id);
  });
});

describe("memoKey", () => {
  it("is order-independent", () => {
    const a = { id: "a", label: "Auth Gateway" };
    const b = { id: "b", label: "Authentication Gateway" };
    expect(memoKey(a, b)).toBe(memoKey(b, a));
  });
  it("changes when a label changes (so settled pairs get re-judged)", () => {
    const a = { id: "a", label: "Auth Gateway" };
    const b = { id: "b", label: "Authentication Gateway" };
    const before = memoKey(a, b);
    const after = memoKey({ ...a, label: "Auth Gateway v2" }, b);
    expect(after).not.toBe(before);
  });
});

describe("buildCandidates (embedding pre-filter)", () => {
  const node = (id: string, type: string, embedding: number[]): NodeRow => ({
    id,
    type,
    label: id,
    embedding,
    createdAt: 1,
  });

  it("pairs same-type nodes above threshold, and cross-type only when very similar", () => {
    // cross-type moderate similarity: cos([1,0],[0.88,0.4749]) ~= 0.88 (above same-type 0.86,
    // below cross-type 0.93) -> must NOT pair across types.
    const nodes: NodeRow[] = [
      node("a", "System", [1, 0, 0]),
      node("b", "System", [0.999, 0.001, 0]), // ~identical, same type -> candidate
      node("c", "System", [0, 1, 0]), // orthogonal -> filtered out
      node("d", "Person", [1, 0, 0]), // identical vector, different type -> NOW a candidate (>=0.93)
      node("g", "Person", [0.88, 0.4749, 0]), // ~0.88 vs a, different type -> below cross threshold
    ];
    const candidates = buildCandidates(nodes);
    const pairs = candidates.map((c) => [c.a.id, c.b.id].sort().join("-"));
    expect(pairs).toContain("a-b"); // same type, high sim
    expect(pairs).toContain("a-d"); // cross type, identical -> caught by stricter threshold
    expect(pairs).not.toContain("a-c"); // orthogonal
    expect(pairs).not.toContain("a-g"); // cross type but only ~0.88 < 0.93
  });

  it("proposes acronym/full-name pairs even when embeddings disagree", () => {
    // Orthogonal embeddings (cosine 0) would normally never be candidates...
    const nodes: NodeRow[] = [
      node("cis", "System", [1, 0, 0]),
      { id: "customer_identity_service", type: "System", label: "Customer Identity Service", embedding: [0, 1, 0], createdAt: 1 },
    ];
    // ...but "cis" is the initialism of "Customer Identity Service", so it must be a candidate.
    nodes[0].label = "CIS";
    const pairs = buildCandidates(nodes).map((c) => [c.a.id, c.b.id].sort().join("-"));
    expect(pairs).toContain("cis-customer_identity_service");
  });

  it("skips nodes without an embedding", () => {
    const nodes: NodeRow[] = [
      node("a", "System", [1, 0, 0]),
      { id: "x", type: "System", label: "x", embedding: null, createdAt: 1 },
    ];
    expect(buildCandidates(nodes)).toHaveLength(0);
  });
});

describe("isAcronymPair", () => {
  it("matches initialisms in either order", () => {
    expect(isAcronymPair("CIS", "Customer Identity Service")).toBe(true);
    expect(isAcronymPair("Customer Identity Service", "CIS")).toBe(true);
    expect(isAcronymPair("API Gateway", "AG")).toBe(true);
  });
  it("does not match unrelated or coincidental short strings", () => {
    expect(isAcronymPair("CIS", "Central Audit Ledger")).toBe(false);
    expect(isAcronymPair("Redis", "Customer Identity Service")).toBe(false);
    expect(isAcronymPair("Token Service", "Session Store")).toBe(false);
  });
});

describe("Mutex", () => {
  it("serializes critical sections (no interleaving)", async () => {
    const m = new Mutex();
    const events: string[] = [];
    const task = (name: string) =>
      m.runExclusive(async () => {
        events.push(`${name}-start`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`${name}-end`);
      });
    await Promise.all([task("A"), task("B"), task("C")]);
    // Every start must be immediately followed by its own end.
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i].replace("-start", "")).toBe(events[i + 1].replace("-end", ""));
    }
    expect(m.isLocked).toBe(false);
  });

  it("releases the lock even when the body throws", async () => {
    const m = new Mutex();
    await expect(m.runExclusive(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(m.isLocked).toBe(false);
    await expect(m.runExclusive(async () => 42)).resolves.toBe(42);
  });
});

describe("GraphFragmentSchema validation", () => {
  it("accepts a well-formed fragment", () => {
    const parsed = GraphFragmentSchema.parse({
      document_date: "2026-06-18",
      nodes: [{ id: "auth_gateway", type: "System", label: "IAM Auth Gateway" }],
      edges: [
        { source: "auth_gateway", target: "audit_ledger", type: "HAS_RULE", description: "routes logs" },
      ],
    });
    expect(parsed.nodes).toHaveLength(1);
  });
  it("rejects an invalid node type", () => {
    expect(() =>
      GraphFragmentSchema.parse({
        document_date: "2026-06-18",
        nodes: [{ id: "x", type: "NotAType", label: "x" }],
        edges: [],
      })
    ).toThrow();
  });
  it("defaults document_date when omitted", () => {
    const parsed = GraphFragmentSchema.parse({ nodes: [], edges: [] });
    expect(parsed.document_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
