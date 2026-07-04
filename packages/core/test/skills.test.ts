import { describe, it, expect } from "vitest";
import { parseMinedProcedures, parseResolveClause } from "../src/skills/mine.js";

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

describe("mined structured steps (D3 v3)", () => {
  const proc = "PROCEDURE: Handoff | TRIGGER: a system changes owner | STEPS: tell old owner; verify access | ESCALATION: -";

  it("attaches STEP lines to the preceding procedure, with a validated RESOLVE binding", () => {
    const out = [
      proc,
      "STEP: INFORM | TEXT: Notify {{owner}} of the handoff | RESOLVE: owner = RESPONSIBLE_FOR in of Billing Service",
      "STEP: VERIFY | TEXT: Confirm access was transferred | RESOLVE: -",
    ].join("\n");
    const p = parseMinedProcedures(out);
    expect(p).toHaveLength(1);
    expect(p[0].structured).toHaveLength(2);
    expect(p[0].structured![0]).toEqual({
      order: 1,
      mode: "INFORM",
      text: "Notify {{owner}} of the handoff",
      resolve: [{ kind: "edge", var: "owner", edgeType: "RESPONSIBLE_FOR", anchorLabel: "Billing Service", direction: "in" }],
    });
    expect(p[0].structured![1].resolve).toBeUndefined();
  });

  it("refuses AGENT_ACT (un-minable) and keeps a step whose RESOLVE is garbage", () => {
    const out = [
      proc,
      "STEP: AGENT_ACT | TEXT: Send the announcement | RESOLVE: -",
      "STEP: HUMAN_ACT | TEXT: Rotate the credentials | RESOLVE: who = TOTALLY_FAKE in of X",
    ].join("\n");
    const p = parseMinedProcedures(out);
    expect(p[0].structured).toHaveLength(1); // AGENT_ACT dropped entirely
    expect(p[0].structured![0].mode).toBe("HUMAN_ACT");
    expect(p[0].structured![0].resolve).toBeUndefined(); // bad edge type -> binding dropped, step kept
  });

  it("orphan STEP lines (no preceding procedure) are ignored; steps cap at 5", () => {
    const orphan = "STEP: INFORM | TEXT: hello | RESOLVE: -";
    expect(parseMinedProcedures(orphan)).toEqual([]);
    const many = [proc, ...Array.from({ length: 8 }, (_, i) => `STEP: INFORM | TEXT: step ${i} | RESOLVE: -`)].join("\n");
    expect(parseMinedProcedures(many)[0].structured).toHaveLength(5);
  });

  it("parseResolveClause validates grammar, edge type, direction, and optional node-type filter", () => {
    expect(parseResolveClause("owner = RESPONSIBLE_FOR in of Billing as Person")).toEqual({
      kind: "edge",
      var: "owner",
      edgeType: "RESPONSIBLE_FOR",
      anchorLabel: "Billing",
      direction: "in",
      returnType: "Person",
    });
    expect(parseResolveClause("deps = DEPENDS_ON out of Payment Flow")).toMatchObject({ direction: "out" });
    expect(parseResolveClause("-")).toBe(null);
    expect(parseResolveClause("x = NOT_A_TYPE in of Y")).toBe(null);
    expect(parseResolveClause("x = RESPONSIBLE_FOR sideways of Y")).toBe(null);
    expect(parseResolveClause("x = RESPONSIBLE_FOR in of Y as Wizard")).toBe(null);
  });
});
