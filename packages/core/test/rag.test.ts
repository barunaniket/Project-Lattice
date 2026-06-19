import { describe, it, expect } from "vitest";
import { chunkText } from "../src/rag/chunk.js";
import { heuristic } from "../src/rag/importance.js";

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
