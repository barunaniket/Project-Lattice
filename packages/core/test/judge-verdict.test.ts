import { describe, it, expect } from "vitest";
import { parseVerdict, classifyDecision } from "../src/llm.js";

describe("parseVerdict", () => {
  it("parses the JSON contract", () => {
    const v = parseVerdict(
      '{"verdict":"MATCH","confidence":0.9,"reasoning":"same system","alternatives":["could be distinct teams"]}',
      "MATCH",
      "DISTINCT"
    );
    expect(v.verdict).toBe(true);
    expect(v.confidence).toBeCloseTo(0.9, 5);
    expect(v.reasoning).toBe("same system");
    expect(v.alternatives).toEqual(["could be distinct teams"]);
  });

  it("extracts JSON embedded in surrounding prose", () => {
    const v = parseVerdict('Here is my answer: {"verdict": "DISTINCT", "confidence": 0.6}', "MATCH", "DISTINCT");
    expect(v.verdict).toBe(false);
    expect(v.confidence).toBeCloseTo(0.6, 5);
  });

  it("requires the positive keyword AND absence of the negative", () => {
    // A malformed verdict that contains both -> not a clean positive.
    const v = parseVerdict('{"verdict":"MATCH but actually DISTINCT"}', "MATCH", "DISTINCT");
    expect(v.verdict).toBe(false);
  });

  it("falls back to bare-keyword parsing when there is no JSON", () => {
    expect(parseVerdict("SUPERSEDES", "SUPERSEDES", "COEXIST").verdict).toBe(true);
    expect(parseVerdict("COEXISTS", "SUPERSEDES", "COEXIST").verdict).toBe(false);
    // Bare keyword carries a moderate default confidence.
    expect(parseVerdict("CONFIRM", "CONFIRM", "REJECT").confidence).toBeCloseTo(0.7, 5);
  });

  it("FAILS SAFE on unparseable output: verdict=false, confidence=0", () => {
    const v = parseVerdict("the model rambled with no decision", "MATCH", "DISTINCT");
    expect(v.verdict).toBe(false);
    expect(v.confidence).toBe(0);
  });

  it("clamps out-of-range confidence and defaults missing confidence", () => {
    expect(parseVerdict('{"verdict":"MATCH","confidence":5}', "MATCH", "DISTINCT").confidence).toBe(1);
    expect(parseVerdict('{"verdict":"MATCH","confidence":-1}', "MATCH", "DISTINCT").confidence).toBe(0);
    // Missing confidence on an otherwise-valid verdict -> moderate default.
    expect(parseVerdict('{"verdict":"MATCH"}', "MATCH", "DISTINCT").confidence).toBeCloseTo(0.7, 5);
  });

  it("does NOT read a NEGATED positive keyword as positive (fail-safe on destructive heals)", () => {
    // These all previously slipped through `includes("MATCH")` as verdict=true — a wrong MERGE.
    expect(parseVerdict("NO MATCH", "MATCH", "DISTINCT").verdict).toBe(false);
    expect(parseVerdict("not a match", "MATCH", "DISTINCT").verdict).toBe(false);
    expect(parseVerdict('{"verdict":"NO MATCH"}', "MATCH", "DISTINCT").verdict).toBe(false);
    expect(parseVerdict('{"verdict":"does not supersede"}', "SUPERSEDES", "COEXISTS").verdict).toBe(false);
    // A clean affirmative is still positive.
    expect(parseVerdict("MATCH", "MATCH", "DISTINCT").verdict).toBe(true);
    expect(parseVerdict("this is a MATCH", "MATCH", "DISTINCT").verdict).toBe(true);
  });

  it("matches suffixed keyword forms (MATCHES / COEXISTS) but not mid-word hits (REMATCH)", () => {
    expect(classifyDecision("MATCHES", "MATCH", "DISTINCT")).toBe(true);
    expect(classifyDecision("COEXISTS", "SUPERSEDES", "COEXIST")).toBe(false);
    // 'REMATCH' must NOT count as the positive keyword MATCH.
    expect(classifyDecision("REMATCH scheduled", "MATCH", "DISTINCT")).toBeNull();
  });
});
