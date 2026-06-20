/**
 * SQLite connector — opens the database **read-only** (the engine itself rejects any write, the
 * strongest guard) and introspects its schema. The first concrete DbConnector; Postgres/MySQL/etc.
 * follow the same interface.
 */

import Database from "better-sqlite3";
import { DbConnector, QueryResult, TableSchema } from "./db-connector.js";

export class SqliteConnector implements DbConnector {
  readonly dialect = "sqlite";
  private db: Database.Database;

  constructor(path: string) {
    // readonly: the connection cannot write — INSERT/UPDATE/DELETE/DDL throw at the engine level.
    this.db = new Database(path, { readonly: true, fileMustExist: true });
  }

  async introspect(): Promise<TableSchema[]> {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    return tables.map((t) => {
      const cols = this.db.prepare("SELECT name, type FROM pragma_table_info(?)").all(t.name) as {
        name: string;
        type: string;
      }[];
      return { name: t.name, columns: cols.map((c) => ({ name: c.name, type: c.type || "ANY" })) };
    });
  }

  async runReadOnly(sql: string, maxRows: number): Promise<QueryResult> {
    const stmt = this.db.prepare(sql);
    const columns = stmt.columns().map((c) => c.name);
    const all = stmt.all() as Record<string, unknown>[];
    const rows = all.slice(0, maxRows).map((r) => columns.map((c) => r[c]));
    return { columns, rows, rowCount: all.length, truncated: all.length > maxRows };
  }

  close(): void {
    this.db.close();
  }
}
