import { describe, it, expect, afterEach } from "vitest";
import {
  parseTokenEntries,
  resolvePrincipal,
  canSeeClass,
  canSeeInferred,
  maxConfiguredRole,
  minRoleForClass,
  roleRank,
  __setVisibilityRulesForTest,
  __setTokensForTest,
} from "../src/access.js";

/**
 * Access v1 — the pure halves: token parsing (fail-closed on malformed entries), principal
 * resolution (digest-compared, legacy-open only when NOTHING is configured), and visibility
 * semantics (class rules + the conservative inferred-fact rule). No DB, no LLM.
 * NOTE: config.controlToken is "" in tests, so auth configuration hinges on the token table.
 */

afterEach(() => {
  __setTokensForTest(null);
  __setVisibilityRulesForTest(null);
});

describe("token parsing (fail-closed)", () => {
  it("parses valid entries and rejects malformed ones individually", () => {
    const { entries, errors } = parseTokenEntries(
      "supersecret1:alice:admin, viewtoken99:bob:viewer, bad-entry, short:x:admin, tok12345:carol:owner"
    );
    expect(entries.map((e) => `${e.name}:${e.role}`)).toEqual(["alice:admin", "bob:viewer"]);
    expect(errors).toHaveLength(3); // missing fields, too-short token, unknown role
  });

  it("empty spec = no principals", () => {
    expect(parseTokenEntries("").entries).toEqual([]);
  });
});

describe("principal resolution", () => {
  it("legacy open mode: nothing configured -> anonymous admin (current deployments unchanged)", () => {
    __setTokensForTest("");
    expect(resolvePrincipal(null)).toEqual({ name: "anonymous", role: "admin" });
    expect(resolvePrincipal("whatever")).toEqual({ name: "anonymous", role: "admin" });
  });

  it("fail-closed once tokens exist: unknown or missing bearer -> null (401), never viewer", () => {
    __setTokensForTest("supersecret1:alice:admin,viewtoken99:bob:viewer");
    expect(resolvePrincipal(null)).toBe(null);
    expect(resolvePrincipal("wrong-token")).toBe(null);
    expect(resolvePrincipal("supersecret1")).toEqual({ name: "alice", role: "admin" });
    expect(resolvePrincipal("viewtoken99")).toEqual({ name: "bob", role: "viewer" });
  });
});

describe("visibility semantics", () => {
  it("default-open: with no rules every class is viewer-visible, inferred included", () => {
    __setVisibilityRulesForTest({});
    expect(canSeeClass("viewer", "doc")).toBe(true);
    expect(canSeeClass("viewer", null)).toBe(true);
    expect(canSeeInferred("viewer")).toBe(true);
    expect(maxConfiguredRole()).toBe("viewer");
  });

  it("a class rule hides that class from lower roles only", () => {
    __setVisibilityRulesForTest({ structured: "editor" });
    expect(canSeeClass("viewer", "structured")).toBe(false);
    expect(canSeeClass("editor", "structured")).toBe(true);
    expect(canSeeClass("viewer", "comms")).toBe(true); // unruled classes stay open
    expect(minRoleForClass("structured")).toBe("editor");
  });

  it("inferred facts fail closed against the MOST restrictive configured rule", () => {
    __setVisibilityRulesForTest({ comms: "editor", structured: "admin" });
    expect(canSeeInferred("editor")).toBe(false); // structured demands admin -> premises unprovable
    expect(canSeeInferred("admin")).toBe(true);
    expect(maxConfiguredRole()).toBe("admin");
  });

  it("role ranks order viewer < editor < admin", () => {
    expect(roleRank("viewer")).toBeLessThan(roleRank("editor"));
    expect(roleRank("editor")).toBeLessThan(roleRank("admin"));
  });
});
