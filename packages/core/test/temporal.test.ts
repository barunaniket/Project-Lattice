import { describe, it, expect } from "vitest";
import { median } from "../src/temporal.js";

describe("median (decay lifespan)", () => {
  it("returns the middle of an odd-length set", () => {
    expect(median([10, 30, 20])).toBe(20);
  });
  it("averages the two middles of an even-length set", () => {
    expect(median([10, 20, 30, 40])).toBe(25);
  });
  it("returns 0 for an empty set", () => {
    expect(median([])).toBe(0);
  });
});

/**
 * The point-in-time filter (retrieve.ts / graph-view.ts) compares `valid_from <= at < valid_to` using
 * raw STRING comparison, relying on two invariants. These tests pin those invariants so a future change
 * to the date format can't silently break temporal queries.
 */
describe("point-in-time string-comparison invariants", () => {
  const validAt = (validFrom: string, validTo: string, at: string) => validFrom <= at && at < validTo;

  it('"Infinity" sorts after any YYYY-MM-DD date (so live edges always pass the upper bound)', () => {
    expect("2026-06-23" < "Infinity").toBe(true);
    expect("1999-01-01" < "Infinity").toBe(true);
    expect("9999-12-31" < "Infinity").toBe(true);
  });

  it("includes an edge valid at the instant and excludes one retired before it", () => {
    // active edge: valid_from 2026-01-01, never retired
    expect(validAt("2026-01-01", "Infinity", "2026-03-01")).toBe(true);
    // retired edge: valid 2026-01-01..2026-02-01 — true on 2026-01-15, false on 2026-03-01
    expect(validAt("2026-01-01", "2026-02-01", "2026-01-15")).toBe(true);
    expect(validAt("2026-01-01", "2026-02-01", "2026-03-01")).toBe(false);
    // half-open: the retirement date itself is excluded (the superseding edge owns that day)
    expect(validAt("2026-01-01", "2026-02-01", "2026-02-01")).toBe(false);
    // before it existed
    expect(validAt("2026-01-01", "Infinity", "2025-12-31")).toBe(false);
  });
});
