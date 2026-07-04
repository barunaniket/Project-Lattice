import { describe, it, expect } from "vitest";
import { findUngroundedTerms, groundingTokens } from "../src/answer-grounding.js";

// Mirrors the real /ask grounding: question + retrieved sources + graph facts.
const GROUNDING = [
  "Who currently owns the Billing Service?",
  "[1] (comms · nw_d9) Sam Okoye is taking over the Billing Service from Priya Nair.",
  "[2] (comms · nw_d1) Priya Nair owns the Billing Service.",
  "- billing_service -[RESPONSIBLE_FOR]-> sam",
  "- billing_service -[DEPENDS_ON]-> payments_api",
].join("\n");

describe("findUngroundedTerms", () => {
  it("flags an invented surname the graph never held (the 'Sam Torres' failure)", () => {
    const answer = "According to the sources, the current owner of the Billing Service is Sam Torres [6].";
    const out = findUngroundedTerms(answer, GROUNDING);
    expect(out).toContain("Torres");
    // 'Sam', 'Billing', 'Service' are all in the grounding — they must NOT be flagged.
    expect(out).not.toContain("Sam");
    expect(out).not.toContain("Billing");
    expect(out).not.toContain("Service");
  });

  it("passes a correct, fully-grounded answer with no flags", () => {
    const answer = "The Billing Service is currently owned by Sam Okoye [1], who took it over from Priya Nair [2].";
    expect(findUngroundedTerms(answer, GROUNDING)).toEqual([]);
  });

  it("exempts the sentence-initial word (conservative — avoids false alarms on leading names)", () => {
    // 'Torres' is invented, but as the first word of the sentence it is deliberately not flagged.
    expect(findUngroundedTerms("Torres owns the Billing Service.", GROUNDING)).toEqual([]);
    // Mid-sentence, the same invented name IS caught.
    expect(findUngroundedTerms("The owner is Torres.", GROUNDING)).toContain("Torres");
  });

  it("ignores stop-list scaffolding words and citation numbers", () => {
    const answer = "The current owner is documented in [6] and [7]. However, this is inferred.";
    expect(findUngroundedTerms(answer, GROUNDING)).toEqual([]);
  });

  it("handles possessives on both sides", () => {
    // 'Priya' is grounded -> 'Priya's' must not flag.
    expect(findUngroundedTerms("The owner is Priya's team.", GROUNDING)).toEqual([]);
    // An invented possessive name is still caught, reported without the possessive suffix.
    expect(findUngroundedTerms("The owner is Torres's team.", GROUNDING)).toEqual(["Torres"]);
  });

  it("is case-insensitive against the grounding", () => {
    const g = "the billing service is owned by sam okoye";
    expect(findUngroundedTerms("The Billing Service is owned by Sam Okoye.", g)).toEqual([]);
  });

  it("does not flag hyphenated compounds", () => {
    const g = "the on-call rotation is owned by dana reyes";
    expect(findUngroundedTerms("The On-Call rotation is owned by Dana Reyes.", g)).toEqual([]);
  });

  it("flags every distinct invented proper noun, deduped and capped", () => {
    const answer = "The owner is at Initech Corp, per Initech policy, run by Wernham Hogg and Vandelay.";
    const out = findUngroundedTerms(answer, GROUNDING);
    expect(out).toContain("Initech");
    expect(out).toContain("Corp");
    expect(new Set(out).size).toBe(out.length); // deduped
    // Cap is honored (letter-only names; digit-bearing tokens are intentionally never candidates).
    const many = "x " + Array.from({ length: 20 }, (_, i) => `Name${String.fromCharCode(65 + i)}`).join(" and ");
    expect(findUngroundedTerms(many, GROUNDING, 6)).toHaveLength(6);
  });

  it("returns [] for an empty or whitespace answer", () => {
    expect(findUngroundedTerms("", GROUNDING)).toEqual([]);
    expect(findUngroundedTerms("   \n ", GROUNDING)).toEqual([]);
  });
});

describe("groundingTokens", () => {
  it("lowercases and strips possessives so real entities are never flagged", () => {
    const set = groundingTokens("Sam Okoye owns the Billing Service; Priya's role retired.");
    expect(set.has("sam")).toBe(true);
    expect(set.has("okoye")).toBe(true);
    expect(set.has("billing")).toBe(true);
    expect(set.has("priya")).toBe(true); // 'Priya's' -> 'priya'
  });
});
