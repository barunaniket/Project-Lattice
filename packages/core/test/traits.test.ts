import { describe, it, expect, afterEach } from "vitest";
import { edgeTypesWithTrait, edgeTypeHasTrait, edgeSpecificity, __setTraitsForTest } from "../src/traits.js";

// The whole roles/traits refactor is behavior-preserving IFF each trait resolves to exactly the
// edge-type list the healers used to hardcode. These equalities ARE that proof — the healers now
// interpolate these arrays where they previously wrote the literals.
describe("trait registry v0 — reproduces today's hardcoded healer type lists", () => {
  afterEach(() => __setTraitsForTest(null));

  it("SINGLE_HOLDER == timeline.ts SINGLE_HOLDER_TARGET_TYPES", () => {
    expect(edgeTypesWithTrait("SINGLE_HOLDER")).toEqual(["RESPONSIBLE_FOR"]);
  });
  it("CAUSAL_TRIGGER == causal.ts 'INTERVENTION'", () => {
    expect(edgeTypesWithTrait("CAUSAL_TRIGGER")).toEqual(["INTERVENTION"]);
  });
  it("PROPAGATES_IMPACT == causal/impact dependency types (sorted set)", () => {
    expect(edgeTypesWithTrait("PROPAGATES_IMPACT")).toEqual(["DEPENDS_ON", "IS_SUBCOMPONENT_OF"]);
  });
  it("ARGUMENTATIVE == the CONTRADICTS exclusion (timeline/redundancy)", () => {
    expect(edgeTypesWithTrait("ARGUMENTATIVE")).toEqual(["CONTRADICTS"]);
  });
  it("ASYMMETRIC == contradiction.ts ASYMMETRIC_TYPES (order-independent set)", () => {
    expect(edgeTypesWithTrait("ASYMMETRIC")).toEqual(["DEPENDS_ON", "IS_SUBCOMPONENT_OF", "OVERRIDES"]);
  });
  it("TRANSITIVE / CONTAINMENT / OWNERSHIP map to the reasoner + impact types", () => {
    expect(edgeTypesWithTrait("TRANSITIVE")).toEqual(["DEPENDS_ON"]);
    expect(edgeTypesWithTrait("CONTAINMENT")).toEqual(["IS_SUBCOMPONENT_OF"]);
    expect(edgeTypesWithTrait("OWNERSHIP")).toEqual(["RESPONSIBLE_FOR"]);
  });

  it("edgeTypeHasTrait matches the map", () => {
    expect(edgeTypeHasTrait("RESPONSIBLE_FOR", "SINGLE_HOLDER")).toBe(true);
    expect(edgeTypeHasTrait("TRIGGERS", "SINGLE_HOLDER")).toBe(false);
    expect(edgeTypeHasTrait("DEPENDS_ON", "ASYMMETRIC")).toBe(true);
    expect(edgeTypeHasTrait("INTERVENTION", "CAUSAL_TRIGGER")).toBe(true);
  });

  it("edgeSpecificity reproduces the redundancy TYPE_PRIORITY order (strictly descending)", () => {
    // old order, most-specific → least: OVERRIDES, RESPONSIBLE_FOR, HAS_RULE, IS_SUBCOMPONENT_OF, TRIGGERS, DEPENDS_ON
    const order = ["OVERRIDES", "RESPONSIBLE_FOR", "HAS_RULE", "IS_SUBCOMPONENT_OF", "TRIGGERS", "DEPENDS_ON"];
    const specs = order.map(edgeSpecificity);
    for (let i = 1; i < specs.length; i++) expect(specs[i]).toBeLessThan(specs[i - 1]);
    expect(edgeSpecificity("CONTRADICTS")).toBe(0); // unlisted → least specific (old "not found" behavior)
  });

  it("SAFETY: a learned/garbage type cannot smuggle a destructive trait into a healer's Cypher", () => {
    // Simulate a future/buggy trait source that claims garbage + fake-but-uppercase names carry
    // destructive traits. All must be dropped: 'evil'/'not-an-edge' fail the edge-name regex; 'FAKE_TYPE'
    // passes the regex but is not a known edge type (not core, not approved periphery). Only the real
    // core type survives — proving edgeTypesWithTrait is always Cypher-safe.
    __setTraitsForTest({
      evil: ["CAUSAL_TRIGGER"],
      "not-an-edge": ["SINGLE_HOLDER"],
      FAKE_TYPE: ["CAUSAL_TRIGGER"],
      INTERVENTION: ["CAUSAL_TRIGGER"],
    });
    expect(edgeTypesWithTrait("CAUSAL_TRIGGER")).toEqual(["INTERVENTION"]);
    expect(edgeTypesWithTrait("SINGLE_HOLDER")).toEqual([]);
  });
});
