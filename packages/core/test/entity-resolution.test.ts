import { describe, it, expect } from "vitest";
import {
  normalizeRef,
  normalizeRefKey,
  nodeRefKeys,
  computeIdentityRemap,
  applyRemap,
  anchorCandidatePairs,
} from "../src/entity-resolution.js";
import type { GraphFragment } from "../src/extractor.js";

describe("entity-resolution — anchor normalization (the identity-key hygiene)", () => {
  it("normalizeRef lowercases + accepts only whitelisted strong types", () => {
    expect(normalizeRef("Email", "John@Acme.com")).toBe("email:john@acme.com");
    expect(normalizeRef("slack_uid", "U123")).toBe("slack_uid:u123");
    expect(normalizeRef("nickname", "johnny")).toBeNull(); // not a strong anchor type
    expect(normalizeRef("email", "")).toBeNull(); // empty value
    expect(normalizeRef("email", "a b")).toBeNull(); // whitespace in value
  });

  it("normalizeRefKey parses type:value, rejects junk (the LLM-hallucination guard)", () => {
    expect(normalizeRefKey("EMAIL:Jane@x.io")).toBe("email:jane@x.io");
    expect(normalizeRefKey("foo:bar")).toBeNull(); // unknown type dropped
    expect(normalizeRefKey("noseparator")).toBeNull();
  });

  it("nodeRefKeys dedups + drops invalid", () => {
    expect(nodeRefKeys({ external_refs: ["email:a@x.io", "email:a@x.io", "junk", "slack_uid:U9"] })).toEqual([
      "email:a@x.io",
      "slack_uid:u9",
    ]);
    expect(nodeRefKeys({})).toEqual([]);
  });
});

describe("entity-resolution — computeIdentityRemap (deterministic resolution rules)", () => {
  it("remaps a node whose anchor points at exactly ONE existing entity", () => {
    const { remap, ambiguous, remapDetail } = computeIdentityRemap(
      [{ id: "john_slack", external_refs: ["email:john@acme.com"] }],
      new Map([["email:john@acme.com", "person_john"]])
    );
    expect(remap.get("john_slack")).toBe("person_john");
    expect(ambiguous).toBe(0);
    // The audit detail carries the fragment→canonical mapping AND the anchor keys that matched.
    expect(remapDetail).toEqual([
      { fragmentId: "john_slack", canonicalId: "person_john", keys: ["email:john@acme.com"] },
    ]);
  });

  it("no remap when no anchor matches → a genuinely new entity", () => {
    const { remap } = computeIdentityRemap([{ id: "new_guy", external_refs: ["email:new@acme.com"] }], new Map());
    expect(remap.size).toBe(0);
  });

  it("AMBIGUOUS (anchors match multiple entities) → no remap, counted (leave to dedup healer)", () => {
    const { remap, ambiguous, ambiguousGroups } = computeIdentityRemap(
      [{ id: "n1", external_refs: ["email:a@x.io", "slack_uid:u1"] }],
      new Map([
        ["email:a@x.io", "e1"],
        ["slack_uid:u1", "e2"],
      ])
    );
    expect(remap.size).toBe(0);
    expect(ambiguous).toBe(1);
    // The ambiguity group carries the bridging node, the matched entities, and the anchor keys — the
    // exact hand-off the dedup backstop turns into a top-priority candidate (§3.4).
    expect(ambiguousGroups).toHaveLength(1);
    expect(ambiguousGroups[0].nodeId).toBe("n1");
    expect(new Set(ambiguousGroups[0].entities)).toEqual(new Set(["e1", "e2"]));
    expect(new Set(ambiguousGroups[0].keys)).toEqual(new Set(["email:a@x.io", "slack_uid:u1"]));
  });

  it("no remap when the node id already IS the canonical id (idempotent)", () => {
    const { remap } = computeIdentityRemap(
      [{ id: "person_john", external_refs: ["email:john@acme.com"] }],
      new Map([["email:john@acme.com", "person_john"]])
    );
    expect(remap.size).toBe(0);
  });

  it("ignores nodes with no anchors (today's traffic → pure no-op)", () => {
    const { remap, ambiguous } = computeIdentityRemap([{ id: "x" }], new Map());
    expect(remap.size).toBe(0);
    expect(ambiguous).toBe(0);
  });
});

describe("entity-resolution — applyRemap (fragment rewrite)", () => {
  it("collapses duplicate nodes onto the canonical id (unioning refs) and redirects edges", () => {
    const frag = {
      document_date: "2026-01-01",
      nodes: [
        { id: "john_slack", type: "Person", label: "John (Slack)", external_refs: ["email:john@acme.com", "slack_uid:u1"] },
        { id: "person_john", type: "Person", label: "John Doe", external_refs: ["email:john@acme.com", "crm_id:c9"] },
        { id: "billing", type: "System", label: "Billing" },
      ],
      edges: [{ source: "john_slack", target: "billing", type: "RESPONSIBLE_FOR", description: "owns" }],
    } as unknown as GraphFragment;

    applyRemap(frag, new Map([["john_slack", "person_john"]]));

    expect(frag.nodes.map((n) => n.id).sort()).toEqual(["billing", "person_john"]); // john_slack collapsed away
    const john = frag.nodes.find((n) => n.id === "person_john") as { external_refs: string[] };
    expect(new Set(john.external_refs)).toEqual(new Set(["email:john@acme.com", "slack_uid:u1", "crm_id:c9"]));
    expect(frag.edges[0].source).toBe("person_john"); // edge redirected to the canonical node
  });

  it("no-op on an empty remap", () => {
    const frag = { document_date: "", nodes: [{ id: "a", type: "System", label: "A" }], edges: [] } as unknown as GraphFragment;
    applyRemap(frag, new Map());
    expect(frag.nodes[0].id).toBe("a");
  });
});

describe("entity-resolution — anchorCandidatePairs (the §3.4 anchor-corroborated hand-off)", () => {
  it("emits every pair among the bridging node ∪ its matched entities", () => {
    const pairs = anchorCandidatePairs([{ nodeId: "n1", entities: ["e1", "e2"], keys: ["email:a@x.io"] }]);
    // {n1, e1, e2} → C(3,2) = 3 pairs, each order-independent, carrying the corroborating keys.
    const keys = pairs.map((p) => `${p.aId}|${p.bId}`).sort();
    expect(keys).toEqual(["e1|e2", "e1|n1", "e2|n1"]);
    expect(pairs.every((p) => p.keys.includes("email:a@x.io"))).toBe(true);
  });

  it("dedups a pair that two ambiguity groups both imply", () => {
    const pairs = anchorCandidatePairs([
      { nodeId: "n1", entities: ["e1", "e2"], keys: ["email:a@x.io"] },
      { nodeId: "n2", entities: ["e1", "e2"], keys: ["slack_uid:u1"] },
    ]);
    // e1|e2 is implied by both groups but must appear exactly once (order-independent dedup).
    expect(pairs.filter((p) => `${p.aId}|${p.bId}` === "e1|e2")).toHaveLength(1);
  });

  it("collapses a node id that is ALSO one of its matched entities (self-anchor case)", () => {
    // person_x owns one of its own anchors AND shares another with person_y → hits {person_x, person_y}.
    const pairs = anchorCandidatePairs([{ nodeId: "person_x", entities: ["person_x", "person_y"], keys: [] }]);
    expect(pairs.map((p) => `${p.aId}|${p.bId}`)).toEqual(["person_x|person_y"]);
  });

  it("no groups → no pairs", () => {
    expect(anchorCandidatePairs([])).toEqual([]);
  });
});
