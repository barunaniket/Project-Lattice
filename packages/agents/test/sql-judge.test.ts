import { describe, it, expect, vi } from "vitest";

// staticSqlCheck is pure; mock core so importing the module doesn't load the whole runtime.
vi.mock("@lattice/core", () => ({ config: { sqlJudgeEnabled: false }, chatComplete: async () => "" }));

import { staticSqlCheck } from "../src/sql/sql-judge.js";

describe("staticSqlCheck (SQL safety layer 3)", () => {
  it("passes a clean single SELECT", () => {
    expect(staticSqlCheck("SELECT count(*) FROM deals WHERE stage = 'closed_won'").ok).toBe(true);
  });
  it("rejects SQL comments (a payload-hiding channel)", () => {
    expect(staticSqlCheck("SELECT * FROM users -- sneaky").ok).toBe(false);
    expect(staticSqlCheck("SELECT /* x */ 1").ok).toBe(false);
  });
  it("rejects stacked statements", () => {
    expect(staticSqlCheck("SELECT 1; DELETE FROM users").ok).toBe(false);
  });
  it("allows a single trailing semicolon", () => {
    expect(staticSqlCheck("SELECT 1;").ok).toBe(true);
  });
});
