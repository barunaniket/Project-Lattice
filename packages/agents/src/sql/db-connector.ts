/**
 * Database connector contract. The SQL agent is generic; a connector per DBMS (SQLite, Postgres, …)
 * supplies the dialect, schema introspection, and read-only execution. Swap the connector per company.
 */

export interface ColumnInfo {
  name: string;
  type: string;
}
export interface TableSchema {
  name: string;
  columns: ColumnInfo[];
}
export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
}

export interface DbConnector {
  /** SQL dialect the LLM must target, e.g. "sqlite", "postgres". */
  readonly dialect: string;
  /** Read the live schema (tables + columns) so the LLM writes correct queries against THIS db. */
  introspect(): Promise<TableSchema[]>;
  /** Run a validated, read-only query; caps the returned rows at maxRows. */
  runReadOnly(sql: string, maxRows: number): Promise<QueryResult>;
  close(): void;
}

/** Compact schema rendering for the prompt: `table(col TYPE, col TYPE, ...)` per line. */
export function schemaToPrompt(tables: TableSchema[]): string {
  if (tables.length === 0) return "(no tables)";
  return tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name} ${c.type}`).join(", ")})`).join("\n");
}
