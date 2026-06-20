/**
 * PostgreSQL connector. Same DbConnector contract as SQLite. Read-only is enforced by running every
 * query inside a `BEGIN TRANSACTION READ ONLY … ROLLBACK` — Postgres rejects any write at the engine
 * level (defense in depth with the SQL guard). Schema is read from information_schema.
 */

import pg from "pg";
import { DbConnector, QueryResult, TableSchema } from "./db-connector.js";

export class PostgresConnector implements DbConnector {
  readonly dialect = "postgres";
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 2 });
  }

  async introspect(): Promise<TableSchema[]> {
    const res = await this.pool.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type
       FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog','information_schema')
       ORDER BY table_name, ordinal_position`
    );
    const byTable = new Map<string, { name: string; type: string }[]>();
    for (const r of res.rows) {
      if (!byTable.has(r.table_name)) byTable.set(r.table_name, []);
      byTable.get(r.table_name)!.push({ name: r.column_name, type: r.data_type });
    }
    return [...byTable.entries()].map(([name, columns]) => ({ name, columns }));
  }

  async runReadOnly(sql: string, maxRows: number): Promise<QueryResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN TRANSACTION READ ONLY"); // any write throws here
      const res = await client.query(sql);
      await client.query("ROLLBACK");
      const columns = res.fields.map((f) => f.name);
      const all = res.rows as Record<string, unknown>[];
      const rows = all.slice(0, maxRows).map((r) => columns.map((c) => r[c]));
      return { columns, rows, rowCount: all.length, truncated: all.length > maxRows };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  close(): void {
    void this.pool.end();
  }
}
