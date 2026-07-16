import { describe, it, expect } from "vitest";
import { senderLabel } from "../src/ingest-anchors.js";
import { RawFragmentSchema } from "../src/extractor.js";

describe("ingest-anchors — senderLabel (display name, else local-part)", () => {
  it("uses the display name when present", () => {
    expect(senderLabel("Jeff Skilling", "jeff.skilling@enron.com")).toBe("Jeff Skilling");
  });
  it("falls back to the address local-part when no display name", () => {
    expect(senderLabel(undefined, "jeff.skilling@enron.com")).toBe("jeff.skilling");
    expect(senderLabel("   ", "a.b.c@d.com")).toBe("a.b.c"); // whitespace-only name -> local-part
  });
  it("never returns empty/garbage", () => {
    expect(senderLabel("", "x@y.com")).toBe("x");
    expect(senderLabel("  Ada  Lovelace ", "a@b.com")).toBe("Ada Lovelace"); // collapsed
  });
});

describe("the extraction path can NEVER mint an identity anchor (invariant — do not weaken)", () => {
  it("RawFragmentSchema (the LLM-output schema) has no external_refs field — a body-claimed anchor is stripped", () => {
    const parsed = RawFragmentSchema.parse({
      document_date: "2026-01-01",
      nodes: [{ id: "n1", type: "Person", label: "Mallory", external_refs: ["email:mallory@evil.com"] }],
      edges: [],
    });
    // Zod strips unknown keys by default — so an LLM claiming external_refs in body extraction can't
    // reach Entity Resolution. Only connectors (the deterministic side-commit) mint anchors.
    expect("external_refs" in (parsed.nodes[0] as Record<string, unknown>)).toBe(false);
  });
});
