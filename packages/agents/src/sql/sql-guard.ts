/**
 * SQL safety guard — defense in depth on top of the read-only connection. Rejects anything that
 * isn't a single read-only SELECT/CTE, and enforces a row LIMIT. (The connector is also read-only,
 * so a missed keyword still can't write — but this blocks it earlier and clearly.)
 */

// Write/DDL statement keywords that must never appear (these don't occur in a normal SELECT).
const FORBIDDEN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|ATTACH|DETACH|REINDEX|VACUUM|GRANT|REVOKE|PRAGMA)\b/i;

export interface GuardResult {
  ok: boolean;
  /** The (possibly limit-appended) SQL to run. */
  sql: string;
  reason?: string;
}

export function guardSelect(raw: string, maxRows: number): GuardResult {
  const sql = raw.trim().replace(/;+\s*$/, "").trim(); // drop trailing semicolons
  if (!sql) return { ok: false, sql, reason: "empty query" };
  if (sql.includes(";")) return { ok: false, sql, reason: "multiple statements are not allowed" };
  if (!/^(select|with)\b/i.test(sql)) return { ok: false, sql, reason: "only SELECT/WITH queries are allowed" };
  if (FORBIDDEN.test(sql)) return { ok: false, sql, reason: "write/DDL keywords are not allowed" };
  // Enforce a row cap if the query doesn't already limit itself.
  const limited = /\blimit\s+\d+/i.test(sql) ? sql : `${sql}\nLIMIT ${maxRows}`;
  return { ok: true, sql: limited };
}
