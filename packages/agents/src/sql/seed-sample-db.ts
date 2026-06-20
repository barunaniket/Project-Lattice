/**
 * Seed the sample business database for testing the SQL agent — SQLite (default) or PostgreSQL.
 *   npm run agent:sql:seed                          -> agent-output/sample.sqlite
 *   npm run agent:sql:seed -- postgres://u:p@host/db -> seeds that Postgres database
 *
 * Same data either way (from sample-data.ts), so the same questions give the same answers.
 */

import Database from "better-sqlite3";
import pg from "pg";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sampleData } from "./sample-data.js";

const DDL_SQLITE = `
  CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, tier TEXT, industry TEXT);
  CREATE TABLE reps     (id INTEGER PRIMARY KEY, name TEXT, team TEXT);
  CREATE TABLE deals    (id INTEGER PRIMARY KEY, name TEXT, account_id INTEGER, rep_id INTEGER,
                         amount INTEGER, stage TEXT, created_date TEXT, close_date TEXT);
`;

export function seedSqlite(path: string): { deals: number } {
  const out = resolve(path);
  mkdirSync(dirname(out), { recursive: true });
  if (existsSync(out)) rmSync(out);
  const db = new Database(out);
  db.exec(DDL_SQLITE);
  const { accounts, reps, deals } = sampleData();
  const insA = db.prepare("INSERT INTO accounts VALUES (?,?,?,?)");
  accounts.forEach((a) => insA.run(a.id, a.name, a.tier, a.industry));
  const insR = db.prepare("INSERT INTO reps VALUES (?,?,?)");
  reps.forEach((r) => insR.run(r.id, r.name, r.team));
  const insD = db.prepare("INSERT INTO deals (name,account_id,rep_id,amount,stage,created_date,close_date) VALUES (?,?,?,?,?,?,?)");
  deals.forEach((d) => insD.run(d.name, d.account_id, d.rep_id, d.amount, d.stage, d.created_date, d.close_date));
  db.close();
  return { deals: deals.length };
}

export async function seedPostgres(connectionString: string): Promise<{ deals: number }> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("DROP TABLE IF EXISTS deals; DROP TABLE IF EXISTS accounts; DROP TABLE IF EXISTS reps;");
    await client.query(`
      CREATE TABLE accounts (id INT PRIMARY KEY, name TEXT, tier TEXT, industry TEXT);
      CREATE TABLE reps     (id INT PRIMARY KEY, name TEXT, team TEXT);
      CREATE TABLE deals    (id SERIAL PRIMARY KEY, name TEXT, account_id INT, rep_id INT,
                             amount INT, stage TEXT, created_date DATE, close_date DATE);
    `);
    const { accounts, reps, deals } = sampleData();
    for (const a of accounts) await client.query("INSERT INTO accounts VALUES ($1,$2,$3,$4)", [a.id, a.name, a.tier, a.industry]);
    for (const r of reps) await client.query("INSERT INTO reps VALUES ($1,$2,$3)", [r.id, r.name, r.team]);
    for (const d of deals)
      await client.query("INSERT INTO deals (name,account_id,rep_id,amount,stage,created_date,close_date) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
        d.name, d.account_id, d.rep_id, d.amount, d.stage, d.created_date, d.close_date,
      ]);
    return { deals: deals.length };
  } finally {
    await client.end();
  }
}

// CLI
const target = process.argv[2] || "agent-output/sample.sqlite";
const isPg = /^postgres(ql)?:\/\//i.test(target);
(isPg ? seedPostgres(target) : Promise.resolve(seedSqlite(target)))
  .then((r) => console.error(`[seed] ${isPg ? "Postgres" : target} — ${r.deals} deals + accounts + reps. (Q2-2024 closed_won = 8)`))
  .catch((e) => {
    console.error("[seed] failed:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
