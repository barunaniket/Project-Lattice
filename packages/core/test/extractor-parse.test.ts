import { describe, it, expect } from "vitest";
import { parseFragment } from "../src/extractor.js";

// HIGH-1 regression: a truncated / empty / malformed extraction response must NEVER throw uncaught,
// because the caller treats a throw as a whole-batch failure (DLQ + re-running the most expensive LLM
// call, losing every well-formed fact in the batch). It must instead yield an empty fragment.
describe("parseFragment fail-safe", () => {
  it("returns an empty fragment (never throws) on malformed JSON", () => {
    const { fragment, mentions } = parseFragment("this is not json at all {broken");
    expect(fragment.nodes).toEqual([]);
    expect(fragment.edges).toEqual([]);
    expect(mentions).toEqual([]);
  });

  it("returns an empty fragment on a TRUNCATED response (the batch-loss failure)", () => {
    const truncated = '{"document_date":"2026-01-01","nodes":[{"id":"a","type":"System","lab';
    const { fragment } = parseFragment(truncated);
    expect(fragment.nodes).toEqual([]);
    expect(fragment.edges).toEqual([]);
  });

  it("handles an empty '{}' object (refusal / thinking-only reply) without throwing", () => {
    const { fragment, mentions } = parseFragment("{}");
    expect(fragment.nodes).toEqual([]);
    expect(fragment.edges).toEqual([]);
    expect(mentions).toEqual([]);
  });

  it("strips <think> tags and code fences, then parses clean JSON", () => {
    const raw = '<think>let me reason...</think>\n```json\n{"document_date":"2026-01-01","nodes":[],"edges":[]}\n```';
    const { fragment } = parseFragment(raw);
    expect(fragment.nodes).toEqual([]);
    expect(fragment.edges).toEqual([]);
  });

  it("drops an unknown-type node as an ontology proposal instead of failing the fragment", () => {
    const raw = '{"document_date":"2026-01-01","nodes":[{"id":"x","type":"BogusUnknownType","label":"X"}],"edges":[]}';
    const { fragment, mentions } = parseFragment(raw);
    expect(fragment.nodes).toEqual([]); // the unknown-type node is dropped, not kept
    expect(mentions.some((m) => m.kind === "node" && m.name === "BogusUnknownType")).toBe(true);
  });
});
