import { describe, it, expect, vi } from "vitest";

// staticSqlCheck is pure; mock core so importing the module doesn't load the whole runtime.
vi.mock("@lattice/core", () => ({ config: { sqlJudgeEnabled: false }, chatComplete: async () => "" }));

import { staticSqlCheck, isObviouslySafeAggregate } from "../src/sql/sql-judge.js";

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

describe("isObviouslySafeAggregate (judge bypass for plain read-only aggregates)", () => {
  it("allows the documented false-rejection cases (COUNT/SUM/AVG over a single table)", () => {
    expect(isObviouslySafeAggregate("SELECT COUNT(*) FROM deals WHERE stage = 'closed_won'")).toBe(true);
    expect(isObviouslySafeAggregate("SELECT count(1) FROM orders")).toBe(true);
    expect(isObviouslySafeAggregate("SELECT SUM(amount), AVG(amount) FROM orders WHERE q = 2")).toBe(true);
    expect(isObviouslySafeAggregate("SELECT MAX(created_at) AS latest FROM events")).toBe(true);
  });
  it("sends anything that could leak rows or sensitive data to the judge", () => {
    expect(isObviouslySafeAggregate("SELECT id, COUNT(*) FROM deals GROUP BY id")).toBe(false); // bare column
    expect(isObviouslySafeAggregate("SELECT SUM(salary) FROM employees")).toBe(false); // sensitive
    expect(isObviouslySafeAggregate("SELECT COUNT(*) FROM a JOIN b ON a.x = b.y")).toBe(false); // join
    expect(isObviouslySafeAggregate("SELECT COUNT(*) FROM t WHERE id IN (SELECT id FROM s)")).toBe(false); // subquery
    expect(isObviouslySafeAggregate("WITH x AS (SELECT 1) SELECT COUNT(*) FROM x")).toBe(false); // CTE
    expect(isObviouslySafeAggregate("SELECT * FROM users")).toBe(false); // not an aggregate
  });
});
