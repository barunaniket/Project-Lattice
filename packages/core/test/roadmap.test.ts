import { describe, it, expect } from "vitest";
import { isNearDuplicate } from "../src/healers/dedup.js";
import { mineSignalWords } from "../src/rag/learned-keywords.js";
import { docTimestamp } from "../src/database.js";
import { formatAliasHint } from "../src/alias.js";

describe("isNearDuplicate (dedup #7)", () => {
  it("flags descriptive containment after dropping generic words", () => {
    expect(isNearDuplicate("Billing System", "Acme Billing System")).toBe(true);
    expect(isNearDuplicate("Recommendation Engine", "Recommendation Service")).toBe(true);
  });
  it("does not flag genuinely different labels", () => {
    expect(isNearDuplicate("Email Service", "Data Warehouse")).toBe(false);
    expect(isNearDuplicate("Checkout Service", "Payment Gateway")).toBe(false);
  });
});

describe("mineSignalWords (#4 self-growing keywords)", () => {
  it("extracts content words, dropping stopwords and short tokens", () => {
    const w = mineSignalWords("The team approved the migration plan");
    expect(w).toContain("approved");
    expect(w).toContain("migration");
    expect(w).not.toContain("the");
  });
  it("caps and dedupes", () => {
    expect(mineSignalWords("alpha alpha beta gamma delta epsilon", 3)).toEqual(["alpha", "beta", "gamma"]);
  });
});

describe("docTimestamp (recency fix)", () => {
  it("parses a valid date", () => {
    expect(docTimestamp("2024-06-01")).toBe(Date.parse("2024-06-01"));
  });
  it("returns 0 (oldest) for unknown/invalid dates so undated never out-recencies dated", () => {
    expect(docTimestamp(undefined)).toBe(0);
    expect(docTimestamp("")).toBe(0);
    expect(docTimestamp("not-a-date")).toBe(0);
  });
});

describe("formatAliasHint (#2 alias learning)", () => {
  it("is empty with no aliases, renders the table otherwise", () => {
    expect(formatAliasHint([])).toBe("");
    const h = formatAliasHint([{ alias: "K8s", canonicalId: "kubernetes_cluster", canonicalLabel: "Kubernetes Cluster" }]);
    expect(h).toContain("K8s");
    expect(h).toContain("kubernetes_cluster");
  });
});
