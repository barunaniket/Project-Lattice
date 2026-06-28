/**
 * SQL safety — layer 3: pre-execution verification (defense in depth, atop the read-only connection
 * and the regex guard).
 *
 *   static check (cheap, deterministic) -> reject syntactic bypass (comments, stacked statements)
 *   LLM judge   (judge lane, fail-safe) -> reject *semantically* dangerous-but-read-only intent
 *                                          (scraping a PII/salaries table, resource-exhausting cross
 *                                          joins, scope circumvention)
 *
 * Fail-safe: the judge must return a clean SAFE; anything else (UNSAFE, empty, error) is rejected.
 * The whole LLM step is gated by config.sqlJudgeEnabled so it can be turned off if the judge lane
 * isn't available (the static check + guard + read-only connection still apply).
 */

import { chatComplete, config } from "@lattice/core";

export interface SqlVerdict {
  ok: boolean;
  reason?: string;
}

/** Deterministic structural checks the regex guard doesn't cover (comments, stacked statements). */
export function staticSqlCheck(sql: string): SqlVerdict {
  if (/--|\/\*|\*\//.test(sql)) return { ok: false, reason: "SQL comments are not allowed" };
  // A semicolon followed by more SQL = a stacked/second statement.
  if (/;\s*\S/.test(sql.trim().replace(/;\s*$/, ""))) {
    return { ok: false, reason: "multiple statements are not allowed" };
  }
  return { ok: true };
}

// Identifiers that, if referenced, force the semantic judge to weigh in regardless of shape.
const SENSITIVE = /\b(password|passwd|salary|salaries|ssn|social_security|secret|api_?key|tokens?|credit_card|card_number|cvv|pii)\b/i;

/**
 * An obviously-safe read-only aggregate that needs no semantic judge: a single SELECT whose projection
 * is aggregate-only (COUNT/SUM/AVG/MIN/MAX), with no JOIN and no subquery, that references no
 * sensitive-looking identifier. COUNT(*) reveals only cardinality; a bounded aggregate over a
 * non-sensitive column reveals a single number, not rows. This is the documented false-rejection case
 * ("how many deals closed in Q2?" → `SELECT COUNT(*) …`) and it must keep working even when the judge
 * lane is unavailable. Anything broader (bare columns, GROUP-BY keys, joins, CTEs, subqueries, or a
 * sensitive identifier) still goes to the judge.
 */
export function isObviouslySafeAggregate(sql: string): boolean {
  const s = sql.trim();
  if (!/^select\b/i.test(s)) return false; // WITH/CTEs still go to the judge
  if (/\bjoin\b/i.test(s)) return false; // no cross/cartesian-join resource blowups
  if (/\(\s*select\b/i.test(s)) return false; // no subqueries
  if (SENSITIVE.test(s)) return false; // sensitive-looking → judge decides
  const m = s.match(/^select\s+(.+?)\s+from\b/i);
  if (!m) return false;
  const AGG = /^(count|sum|avg|min|max)\s*\(/i;
  const items = m[1].split(",").map((x) => x.trim());
  return items.length > 0 && items.every((it) => AGG.test(it)); // projection must be aggregate-only
}

/** LLM semantic safety judge (judge lane). Returns true only on a clean SAFE; fail-safe otherwise. */
export async function judgeSqlSafe(sql: string, question: string): Promise<boolean> {
  const out = (
    await chatComplete(
      "You are a database security reviewer. A READ-ONLY SELECT was generated to answer a business " +
        "question. Decide SAFE or UNSAFE. UNSAFE = it reads clearly sensitive data not needed for the " +
        "question (e.g. a passwords / salaries / SSN / PII table when not asked), builds a " +
        "resource-exhausting cartesian/cross join, or tries to circumvent its read-only scope. " +
        "Otherwise SAFE. Reply with EXACTLY 'SAFE' or 'UNSAFE'.",
      `QUESTION: ${question}\n\nSQL:\n${sql}`,
      { temperature: 0, maxTokens: 8 }
    )
  ).toUpperCase();
  // Fail safe: only an unambiguous SAFE passes; "" (judge unreachable) or UNSAFE -> reject.
  return out.includes("SAFE") && !out.includes("UNSAFE");
}

/** Full pre-execution verification: static first, then the (optional) LLM judge. */
export async function verifySql(sql: string, question: string): Promise<SqlVerdict> {
  const stat = staticSqlCheck(sql);
  if (!stat.ok) return stat;
  // Plain read-only aggregates skip the judge entirely — fixes the documented false-rejection of
  // COUNT/SUM queries and keeps them answerable even when the judge lane is down.
  if (isObviouslySafeAggregate(sql)) return { ok: true };
  if (!config.sqlJudgeEnabled) return { ok: true };
  const safe = await judgeSqlSafe(sql, question);
  return safe ? { ok: true } : { ok: false, reason: "rejected by the SQL safety judge (possibly unsafe intent)" };
}
