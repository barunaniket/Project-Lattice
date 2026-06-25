import { describe, it, expect } from "vitest";
import type { Session } from "neo4j-driver";
import { resolveSpec, evalCondition, renderText, type EdgeResolve, type PropertyResolve } from "../src/skills/steps.js";
import { registerOutboundConnector, getOutboundConnector, outboundConnectorIds } from "../src/skills/outbound.js";

// Deterministic, no-DB tests for the executor's safety-critical core: the live resolver's validation +
// fail-safe (0/ambiguous → defer), the condition gate, and text rendering. A fake Session returns canned
// rows so we exercise resolveSpec's LOGIC without a graph. The full state machine + moat re-resolution +
// crash recovery are proven on the live stack (acceptance demo) since they're inherently DB-coupled.

/** A Session stub whose .run() returns one record per value, each answering .get("v") with that value. */
function fakeSession(values: string[]): Session {
  return {
    run: async () => ({ records: values.map((v) => ({ get: (_k: string) => v })) }),
  } as unknown as Session;
}

const ownerSpec: EdgeResolve = {
  kind: "edge",
  var: "approver",
  edgeType: "RESPONSIBLE_FOR",
  anchorLabel: "Billing System",
  direction: "in",
};

describe("resolveSpec — live resolution + fail-safe", () => {
  it("binds a single match", async () => {
    const b = await resolveSpec(fakeSession(["Sam Torres"]), ownerSpec);
    expect(b.ok).toBe(true);
    expect(b.values).toEqual(["Sam Torres"]);
  });

  it("DEFERS on zero matches (missing fact, never guesses)", async () => {
    const b = await resolveSpec(fakeSession([]), ownerSpec);
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/no active RESPONSIBLE_FOR/);
  });

  it("DEFERS on >1 match for a single-valued role (ambiguous)", async () => {
    const b = await resolveSpec(fakeSession(["Sam", "Priya"]), ownerSpec);
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/ambiguous/);
  });

  it("binds ALL matches when multi:true", async () => {
    const b = await resolveSpec(fakeSession(["Sam", "Priya"]), { ...ownerSpec, multi: true });
    expect(b.ok).toBe(true);
    expect(b.values).toEqual(["Sam", "Priya"]);
  });

  it("rejects an edge type outside the whitelist (no Cypher built)", async () => {
    const b = await resolveSpec(fakeSession(["x"]), { ...ownerSpec, edgeType: "DROP_TABLE" });
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/unknown edge type/);
  });

  it("rejects a return-type outside the node whitelist", async () => {
    const b = await resolveSpec(fakeSession(["x"]), { ...ownerSpec, returnType: "Robot" });
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/unknown node type/);
  });

  it("resolves a whitelisted scalar property", async () => {
    const spec: PropertyResolve = { kind: "property", var: "sys", nodeLabel: "Billing System", property: "id" };
    const b = await resolveSpec(fakeSession(["billing_system"]), spec);
    expect(b.ok).toBe(true);
    expect(b.values).toEqual(["billing_system"]);
  });
});

describe("evalCondition — safe structured gate", () => {
  it("compares numerically when both sides are numeric", () => {
    expect(evalCondition({ left: "amount", op: ">", right: "threshold" }, { amount: "15000", threshold: "5000" })).toBe(true);
    expect(evalCondition({ left: "amount", op: ">", right: "threshold" }, { amount: "3000", threshold: "5000" })).toBe(false);
  });
  it("treats an unknown token as a literal (right-side literal)", () => {
    expect(evalCondition({ left: "amount", op: ">=", right: "5000" }, { amount: "5000" })).toBe(true);
  });
  it("does string equality when not numeric", () => {
    expect(evalCondition({ left: "a", op: "==", right: "b" }, { a: "REST", b: "REST" })).toBe(true);
    expect(evalCondition({ left: "a", op: "!=", right: "b" }, { a: "REST", b: "gRPC" })).toBe(true);
  });
});

describe("outbound registry — dry-run default + safe fallback", () => {
  it("defaults to the dry-run connector when none is named", () => {
    expect(getOutboundConnector().id).toBe("dryrun");
    expect(outboundConnectorIds()).toContain("dryrun");
  });
  it("falls back to dry-run for an unregistered connector id (never accidentally goes live)", () => {
    expect(getOutboundConnector("slack-not-registered").id).toBe("dryrun");
  });
  it("returns a registered connector by id", () => {
    registerOutboundConnector({ id: "test-conn", send: async () => ({ ok: true, connector: "test-conn", dryRun: true, detail: "ok" }) });
    expect(getOutboundConnector("test-conn").id).toBe("test-conn");
  });
  it("dry-run connector reports dryRun:true and sends nothing", async () => {
    const r = await getOutboundConnector("dryrun").send({ id: "x:1", kind: "message", target: "#x", text: "hi", connector: "dryrun", runId: "x" });
    expect(r.dryRun).toBe(true);
    expect(r.ok).toBe(true);
  });
});

describe("renderText — placeholder fill", () => {
  it("fills known vars and flags unknown ones", () => {
    expect(renderText("Loop in {{approver}} for {{system}}", { approver: "Sam", system: "Billing" })).toBe(
      "Loop in Sam for Billing"
    );
    expect(renderText("Ask {{owner}}", {})).toBe("Ask <owner?>");
  });
});
