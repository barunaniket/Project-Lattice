import { describe, it, expect } from "vitest";
import { parseMinedProcedures } from "../src/skills/mine.js";

describe("parseMinedProcedures (skills mining)", () => {
  it("parses a well-formed procedure line", () => {
    const out =
      "PROCEDURE: Large refund | TRIGGER: a refund over $10k | STEPS: verify amount; loop in the account manager; then approve | ESCALATION: VP Finance if over $50k";
    const p = parseMinedProcedures(out);
    expect(p).toHaveLength(1);
    expect(p[0].name).toBe("Large refund");
    expect(p[0].trigger).toBe("a refund over $10k");
    expect(p[0].steps).toEqual(["verify amount", "loop in the account manager", "then approve"]);
    expect(p[0].escalation).toBe("VP Finance if over $50k");
  });

  it("returns [] for NONE and for malformed output", () => {
    expect(parseMinedProcedures("NONE")).toEqual([]);
    expect(parseMinedProcedures("")).toEqual([]);
    expect(parseMinedProcedures("here are some thoughts but no rules")).toEqual([]);
  });

  it("treats '-' escalation as empty and drops step-less entries", () => {
    const out = [
      "PROCEDURE: Onboard vendor | TRIGGER: a new vendor is added | STEPS: collect W9; run security review | ESCALATION: -",
      "PROCEDURE: Empty | TRIGGER: x | STEPS:  | ESCALATION: -",
    ].join("\n");
    const p = parseMinedProcedures(out);
    expect(p).toHaveLength(1);
    expect(p[0].escalation).toBe("");
  });

  it("caps at 3 procedures", () => {
    const line = "PROCEDURE: P | TRIGGER: t | STEPS: a; b | ESCALATION: -";
    expect(parseMinedProcedures([line, line, line, line, line].join("\n"))).toHaveLength(3);
  });
});
