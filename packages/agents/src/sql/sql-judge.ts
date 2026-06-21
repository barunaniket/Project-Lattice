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
  if (!config.sqlJudgeEnabled) return { ok: true };
  const safe = await judgeSqlSafe(sql, question);
  return safe ? { ok: true } : { ok: false, reason: "rejected by the SQL safety judge (possibly unsafe intent)" };
}
