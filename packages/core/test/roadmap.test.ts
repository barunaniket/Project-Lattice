import { describe, it, expect } from "vitest";
import { isNearDuplicate } from "../src/healers/dedup.js";
import { normalizeLabel, isNumeronymPair } from "../src/healers/normalize.js";
import { mineSignalWords } from "../src/rag/learned-keywords.js";
import { docTimestamp } from "../src/database.js";
import { formatAliasHint } from "../src/alias.js";

describe("label normalizer (dedup numeronym/abbrev fix)", () => {
  it("un-CamelCase / un-snake_case / singularize collapse to the same form", () => {
    expect(normalizeLabel("UserService")).toBe("user service");
    expect(normalizeLabel("user_service")).toBe("user service");
    expect(normalizeLabel("User Services")).toBe("user service");
  });
  it("expands the tiny tech dictionary", () => {
    expect(normalizeLabel("K8s")).toBe("kubernetes");
    expect(normalizeLabel("Postgres")).toBe("postgresql");
    expect(normalizeLabel("Mongo")).toBe("mongodb");
  });
  it("collapses camelCase product names to their dict canonical (no redundant suffix fragment)", () => {
    // "MongoDB" -> "mongo db" -> dict -> "mongodb db"; the suffix-collapse drops the redundant "db".
    expect(normalizeLabel("MongoDB")).toBe("mongodb");
    expect(normalizeLabel("MongoDB")).toBe(normalizeLabel("Mongo"));
    expect(normalizeLabel("PostgreSQL")).toBe("postgresql");
    expect(normalizeLabel("PostgreSQL")).toBe(normalizeLabel("Postgres"));
  });
  it("strips version/env tags from the end", () => {
    expect(normalizeLabel("Payments API v2")).toBe("payment api");
    expect(normalizeLabel("AuthServiceProd")).toBe("auth service");
  });
  it("keeps ss/us/is endings (no false singularize)", () => {
    expect(normalizeLabel("Status")).toBe("status");
    expect(normalizeLabel("Access Class")).toBe("access class");
  });
  it("detects numeronyms (the K8s case)", () => {
    expect(isNumeronymPair("K8s", "Kubernetes")).toBe(true);
    expect(isNumeronymPair("K8s", "Kubernetes Cluster")).toBe(true);
    expect(isNumeronymPair("i18n", "Internationalization")).toBe(true);
    expect(isNumeronymPair("a11y", "Accessibility")).toBe(true);
    expect(isNumeronymPair("K8s", "Kafka")).toBe(false);
  });
  it("normalized equality catches CamelCase / version / plural variants", () => {
    const eq = (a: string, b: string) => normalizeLabel(a) === normalizeLabel(b);
    expect(eq("UserServiceV2", "user_services")).toBe(true);
    expect(eq("Payments API", "PaymentsAPI")).toBe(true);
  });
});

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
