import { describe, it, expect } from "vitest";
import { chunkText } from "../src/rag/chunk.js";
import { heuristic, hasFactKeyword, buildSeedLexicon } from "../src/rag/importance.js";
import { flagFactChunks } from "../src/rag/flag.js";

describe("chunkText", () => {
  it("returns a single chunk for short text", () => {
    const chunks = chunkText("A short message.", 2400, 300);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("A short message.");
  });

  it("returns no chunks for empty/whitespace text", () => {
    expect(chunkText("   \n  ", 2400, 300)).toHaveLength(0);
  });

  it("splits long text into overlapping windows with monotonic indices", () => {
    const para = "Sentence number that keeps going on and on. ".repeat(60); // ~2.6k chars
    const chunks = chunkText(para, 500, 100);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c, i) => {
      expect(c.index).toBe(i);
      expect(c.text.length).toBeGreaterThan(0);
      expect(c.text.length).toBeLessThanOrEqual(500);
    });
  });

  it("covers the whole document (concatenated chunks contain all words)", () => {
    const text = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
    const joined = chunkText(text, 300, 50).map((c) => c.text).join(" ");
    expect(joined).toContain("word0");
    expect(joined).toContain("word199");
  });

  it("never starts a chunk mid-word (overlap is word-aligned)", () => {
    // Distinct tokens; a mid-word start would yield a fragment that fails /^w\d+$/.
    const text = Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ");
    const chunks = chunkText(text, 220, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      const firstToken = c.text.split(/\s+/)[0];
      expect(firstToken).toMatch(/^w\d+$/); // whole token, not a fragment like "12" or "1"
    }
  });
});

describe("flagFactChunks", () => {
  it("flags keyword-bearing chunks and skips short chatter (no LLM needed)", async () => {
    const chunks = [
      { index: 0, text: "The team decided to migrate the billing service to a new provider." }, // keyword 'decided'
      { index: 1, text: "lol 😂" }, // short chatter -> skipped
      { index: 2, text: "Priya is the owner of the auth system going forward." }, // keyword 'owner'
    ];
    const flagged = await flagFactChunks(chunks);
    expect(flagged).toContain(0);
    expect(flagged).toContain(2);
    expect(flagged).not.toContain(1);
  });
});

describe("hasFactKeyword", () => {
  it("detects durable-fact keywords", () => {
    expect(hasFactKeyword("we decided X")).toBe(true);
    expect(hasFactKeyword("good morning")).toBe(false);
  });
});

describe("buildSeedLexicon", () => {
  it("merges generic + default-domain + per-deployment extras, deduped", () => {
    const lex = buildSeedLexicon(["triage", "formulary", "policy"]); // "policy" already generic
    expect(lex).toContain("decision"); // generic
    expect(lex).toContain("deploy"); // default tech-ops domain
    expect(lex).toContain("triage"); // deployment extra (a clinic's domain)
    expect(lex.filter((k) => k === "policy")).toHaveLength(1); // deduped
  });
  it("is unchanged when no extras are configured", () => {
    expect(buildSeedLexicon([])).toContain("owner");
    expect(buildSeedLexicon([])).not.toContain("triage");
  });
});

describe("importance heuristic", () => {
  it("flags durable facts as important", () => {
    expect(heuristic("We decided to migrate the auth service to DynamoDB.")).toBe(true);
    expect(heuristic("Priya is now the owner of the billing system.")).toBe(true);
    expect(heuristic("New policy: all deploys require approval.")).toBe(true);
  });
  it("treats short chatter as not important", () => {
    expect(heuristic("lol")).toBe(false);
    expect(heuristic("ok thanks 👍")).toBe(false);
    expect(heuristic("good morning everyone")).toBe(false);
  });
});
