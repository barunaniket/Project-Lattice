import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initSchema, closeDriver } from "../src/db.js";
import { memoryExpired } from "../src/agent-memory-store.js";
import { parsePromotedFact } from "../src/agent-promotion.js";
import {
  parseDueAt,
  createCommitment,
  runCommitmentSweep,
  resolveCommitment,
  listCommitments,
  resetCommitments,
} from "../src/commitments.js";

/**
 * Agent-memory steps 3-4: action boundaries (pure parsing + expiry logic) and commitments (the
 * DB-backed lifecycle is gated behind LATTICE_RUN_DB_TESTS=1). No LLM anywhere — the promoter's
 * output format is exercised via its pure parser.
 */
const runDb = process.env.LATTICE_RUN_DB_TESTS === "1";

describe("action boundaries (step 3, pure logic)", () => {
  it("memoryExpired: no expiry never expires; past expires; future does not", () => {
    const now = Date.parse("2026-07-03T12:00:00Z");
    expect(memoryExpired(undefined, now)).toBe(false);
    expect(memoryExpired(null, now)).toBe(false);
    expect(memoryExpired("2026-07-01", now)).toBe(true);
    expect(memoryExpired("2026-12-31", now)).toBe(false);
  });

  it("memoryExpired fails safe on garbage (an unreadable boundary must not be acted on)", () => {
    expect(memoryExpired("not a date")).toBe(true);
  });

  it("parsePromotedFact reads the structured form and maps 'always'/'never'/'none' to unbounded", () => {
    const p = parsePromotedFact(
      "FACT: Dana owns the Billing service. | SAFE_WHEN: Dana is still on the team | EXPIRES: 2026-09-01 | AVOID: pinging the old owner"
    );
    expect(p).toEqual({
      fact: "Dana owns the Billing service.",
      safeToActWhen: "Dana is still on the team",
      expiresAt: "2026-09-01",
      avoid: "pinging the old owner",
    });

    const unbounded = parsePromotedFact("FACT: X depends on Y. | SAFE_WHEN: always | EXPIRES: never | AVOID: none");
    expect(unbounded).toEqual({ fact: "X depends on Y.", safeToActWhen: null, expiresAt: null, avoid: null });
  });

  it("parsePromotedFact drops an unparseable expiry rather than storing a boundary that hides the memory", () => {
    const p = parsePromotedFact("FACT: X owns Y. | SAFE_WHEN: always | EXPIRES: next quarter | AVOID: none");
    expect(p?.expiresAt).toBe(null);
  });

  it("parsePromotedFact keeps legacy bare-sentence output and rejects NONE/empty", () => {
    expect(parsePromotedFact("Dana owns the Billing service.")).toEqual({
      fact: "Dana owns the Billing service.",
      safeToActWhen: null,
      expiresAt: null,
      avoid: null,
    });
    expect(parsePromotedFact("NONE")).toBe(null);
    expect(parsePromotedFact("  ")).toBe(null);
  });
});

describe("commitments (step 4, pure logic)", () => {
  const now = Date.parse("2026-07-03T12:00:00Z");

  it("parseDueAt accepts epoch ms, ISO, and relative offsets — future only", () => {
    expect(parseDueAt(now + 1000, now)).toBe(now + 1000);
    expect(parseDueAt("2026-08-01", now)).toBe(Date.parse("2026-08-01"));
    expect(parseDueAt("+3d", now)).toBe(now + 3 * 24 * 60 * 60_000);
    expect(parseDueAt("+2h", now)).toBe(now + 2 * 60 * 60_000);
    expect(parseDueAt("+30m", now)).toBe(now + 30 * 60_000);
  });

  it("parseDueAt rejects the past, garbage, and missing values", () => {
    expect(parseDueAt("2020-01-01", now)).toBe(null);
    expect(parseDueAt(now - 1, now)).toBe(null);
    expect(parseDueAt("someday", now)).toBe(null);
    expect(parseDueAt(undefined, now)).toBe(null);
  });
});

describe.skipIf(!runDb)("commitment lifecycle (integration)", () => {
  beforeAll(async () => {
    await initSchema();
    await resetCommitments();
  });

  afterAll(async () => {
    await resetCommitments();
    await closeDriver();
  });

  it("create -> sweep flips overdue to due -> resolve done", async () => {
    const created = await createCommitment({ description: "re-confirm billing owner", dueAt: "+1h" });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.commitment.id : "";

    // Not due yet: sweep at 'now' flips nothing.
    expect(await runCommitmentSweep()).toBe(0);
    let open = await listCommitments("open");
    expect(open.some((c) => c.id === id && c.status === "pending")).toBe(true);

    // Sweep from the future: the follow-up comes due.
    expect(await runCommitmentSweep(Date.now() + 2 * 60 * 60_000)).toBe(1);
    open = await listCommitments("due");
    expect(open.some((c) => c.id === id)).toBe(true);

    // Resolve; it leaves the open view and can't be resolved twice.
    expect(await resolveCommitment(id, "done")).toBe(true);
    expect(await resolveCommitment(id, "done")).toBe(false);
    expect((await listCommitments("open")).some((c) => c.id === id)).toBe(false);
    expect((await listCommitments("done")).some((c) => c.id === id)).toBe(true);
  });

  it("rejects empty descriptions and past due times", async () => {
    expect((await createCommitment({ description: "", dueAt: "+1d" })).ok).toBe(false);
    expect((await createCommitment({ description: "x", dueAt: "2020-01-01" })).ok).toBe(false);
  });
});
