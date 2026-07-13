import { describe, it, expect } from "vitest";
import { conflictingAnchors } from "../src/resolve-worker.js";
import { mentionId } from "../src/mentions.js";

describe("resolve-worker — conflictingAnchors (§3.3 false-merge guard)", () => {
  it("SAME anchor type with disjoint values → conflict (never merge)", () => {
    // Two different emails = definitively two different people, however similar the names.
    expect(conflictingAnchors(["email:a@x.io"], ["email:b@x.io"])).toBe(true);
  });

  it("SAME anchor type sharing a value → not a conflict (they agree on identity)", () => {
    expect(conflictingAnchors(["email:a@x.io", "slack_uid:u1"], ["email:a@x.io"])).toBe(false);
  });

  it("DIFFERENT anchor types only → not a conflict (no shared field to disagree on)", () => {
    expect(conflictingAnchors(["email:a@x.io"], ["slack_uid:u9"])).toBe(false);
  });

  it("either side empty → not a conflict (weak-signal candidate, nothing to contradict)", () => {
    expect(conflictingAnchors([], ["email:a@x.io"])).toBe(false);
    expect(conflictingAnchors(["crm_id:c1"], [])).toBe(false);
  });

  it("multiple types: one agrees, one disjoint → conflict wins (any contradiction blocks the merge)", () => {
    expect(
      conflictingAnchors(["email:a@x.io", "crm_id:c1"], ["email:a@x.io", "crm_id:c2"])
    ).toBe(true);
  });
});

describe("resolve-worker — mentionId (idempotent per reference-per-event)", () => {
  it("is deterministic for the same (source, entity, name, date)", () => {
    const a = mentionId("slack:msg1", "ent_1", "Bob", "2026-06-01");
    const b = mentionId("slack:msg1", "ent_1", "Bob", "2026-06-01");
    expect(a).toBe(b);
    expect(a.startsWith("mention_")).toBe(true);
  });

  it("changes when any component changes", () => {
    const base = mentionId("slack:msg1", "ent_1", "Bob", "2026-06-01");
    expect(mentionId("slack:msg2", "ent_1", "Bob", "2026-06-01")).not.toBe(base);
    expect(mentionId("slack:msg1", "ent_2", "Bob", "2026-06-01")).not.toBe(base);
    expect(mentionId("slack:msg1", "ent_1", "Robert", "2026-06-01")).not.toBe(base);
    expect(mentionId("slack:msg1", "ent_1", "Bob", "2026-06-02")).not.toBe(base);
  });
});
