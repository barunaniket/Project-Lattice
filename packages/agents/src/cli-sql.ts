/**
 * CLI: ask a business question in plain language; the SQL agent queries the database (read-only).
 *   npm run agent:sql -- "<question>" [--db=path.sqlite]
 */
import { createSqlAgent } from "./sql/sql-agent.js";
import { SqliteConnector } from "./sql/sqlite-connector.js";
import { PostgresConnector } from "./sql/postgres-connector.js";
import { DbConnector } from "./sql/db-connector.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const question = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const db = args.find((a) => a.startsWith("--db="))?.split("=").slice(1).join("=") ?? "agent-output/sample.sqlite";
  if (!question) {
    console.error('usage: npm run agent:sql -- "<question>" [--db=<sqlite path | postgres://... URL>]');
    process.exit(1);
  }
  // Auto-detect the backend from the --db value: a postgres URL -> Postgres, else a SQLite file path.
  const connector: DbConnector = /^postgres(ql)?:\/\//i.test(db) ? new PostgresConnector(db) : new SqliteConnector(db);
  try {
    const result = await createSqlAgent(connector).run({ request: question });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } finally {
    connector.close();
  }
}

main().catch((err) => {
  console.error("agent:sql failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
