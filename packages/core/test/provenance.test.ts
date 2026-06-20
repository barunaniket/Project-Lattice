import { describe, it, expect } from "vitest";
import { provenanceFor, bestProvenance } from "../src/provenance.js";

describe("provenanceFor", () => {
  it("fills per-class default authority", () => {
    expect(provenanceFor("structured").sourceAuthority).toBe(1.0);
    expect(provenanceFor("doc").sourceAuthority).toBe(0.8);
    expect(provenanceFor("comms").sourceAuthority).toBe(0.4);
    expect(provenanceFor("external").sourceAuthority).toBe(0.2);
  });

  it("carries class + ref and respects an authority override", () => {
    const p = provenanceFor("comms", "#eng", 0.55);
    expect(p.sourceClass).toBe("comms");
    expect(p.sourceRef).toBe("#eng");
    expect(p.sourceAuthority).toBe(0.55);
  });

  it("defaults sourceRef to null when omitted", () => {
    expect(provenanceFor("doc").sourceRef).toBeNull();
  });
});

describe("bestProvenance", () => {
  it("keeps the higher-authority source (SOP beats Slack)", () => {
    const doc = provenanceFor("doc", "handbook"); // 0.8
    const comms = provenanceFor("comms", "#eng"); // 0.4
    expect(bestProvenance(comms, doc)?.sourceClass).toBe("doc");
    expect(bestProvenance(doc, comms)?.sourceClass).toBe("doc");
  });

  it("handles null operands", () => {
    const doc = provenanceFor("doc");
    expect(bestProvenance(null, doc)).toBe(doc);
    expect(bestProvenance(doc, null)).toBe(doc);
    expect(bestProvenance(null, null)).toBeNull();
  });
});
