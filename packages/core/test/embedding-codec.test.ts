import { describe, it, expect } from "vitest";
import { packEmbedding, unpackEmbedding } from "../src/embedding-codec.js";
import { cosineSimilarity } from "../src/llm.js";
import { buildCandidates, type NodeRow } from "../src/healers/dedup.js";
import { makeNodeRows } from "../eval/synthetic.js";

/**
 * Embedding storage codec (memory diet) — pure, no DB, no LLM. The load-bearing claim is
 * "identical dedup output": packing through Float32 must not change which pairs the pre-filter
 * produces. We verify cosine fidelity (< 1e-5) and candidate-set identity on synthetic data.
 */

describe("pack/unpack round-trip", () => {
  it("preserves length and values within Float32 precision", () => {
    const vec = Array.from({ length: 1024 }, (_, i) => Math.sin(i) * 0.5);
    const back = unpackEmbedding(packEmbedding(vec))!;
    expect(back).toHaveLength(1024);
    for (let i = 0; i < vec.length; i++) expect(back[i]).toBeCloseTo(vec[i], 5);
  });

  it("cosine of packed vectors matches float64 cosine to <1e-5", () => {
    const a = Array.from({ length: 512 }, (_, i) => Math.cos(i));
    const b = Array.from({ length: 512 }, (_, i) => Math.cos(i) + 0.01 * Math.sin(i));
    const exact = cosineSimilarity(a, b);
    const packed = cosineSimilarity(unpackEmbedding(packEmbedding(a))!, unpackEmbedding(packEmbedding(b))!);
    expect(Math.abs(exact - packed)).toBeLessThan(1e-5);
  });

  it("dual-format: accepts legacy number[], the packed string, empty, and garbage", () => {
    expect(unpackEmbedding([1, 2, 3])).toEqual([1, 2, 3]); // legacy passthrough
    expect(unpackEmbedding(null)).toBe(null);
    expect(unpackEmbedding("")).toBe(null);
    expect(unpackEmbedding("not-valid-base64-@@@")?.length ?? 0).toBeGreaterThanOrEqual(0); // never throws
    expect(unpackEmbedding(42)).toBe(null);
  });
});

describe("candidate-set identity through the real dedup pre-filter", () => {
  it("buildCandidates output is identical whether embeddings are raw or packed-round-tripped", () => {
    const raw: NodeRow[] = makeNodeRows(400, 256);
    const roundTripped: NodeRow[] = raw.map((n) => ({
      ...n,
      embedding: n.embedding ? unpackEmbedding(packEmbedding(n.embedding)) : null,
    }));

    const key = (c: { a: { id: string }; b: { id: string } }) =>
      c.a.id < c.b.id ? `${c.a.id}|${c.b.id}` : `${c.b.id}|${c.a.id}`;
    const before = new Set(buildCandidates(raw, null).map(key));
    const after = new Set(buildCandidates(roundTripped, null).map(key));

    expect(after.size).toBe(before.size);
    for (const k of before) expect(after.has(k)).toBe(true);
  });
});
