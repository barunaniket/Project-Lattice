/**
 * Seed a small sample business SQLite database for testing the SQL agent.
 * Tables: accounts, reps, deals. Deterministic data so answers are verifiable.
 *   npm run agent:sql:seed -- [path.sqlite]   (default agent-output/sample.sqlite)
 *
 * Planted facts to verify against: Q2-2024 closed_won deals = 8 (won+lost in Q2 = 11).
 */

import Database from "better-sqlite3";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function seedSampleDb(path: string): { deals: number } {
  const out = resolve(path);
  mkdirSync(dirname(out), { recursive: true });
  if (existsSync(out)) rmSync(out);
  const db = new Database(out);

  db.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, tier TEXT, industry TEXT);
    CREATE TABLE reps     (id INTEGER PRIMARY KEY, name TEXT, team TEXT);
    CREATE TABLE deals    (id INTEGER PRIMARY KEY, name TEXT, account_id INTEGER, rep_id INTEGER,
                           amount INTEGER, stage TEXT, created_date TEXT, close_date TEXT);
  `);

  const accounts: [number, string, string, string][] = [
    [1, "Helix Logistics", "Enterprise", "Logistics"],
    [2, "Meridian Biotech", "Mid-Market", "Healthcare"],
    [3, "Northwind Robotics", "Enterprise", "Manufacturing"],
    [4, "Cobalt Payments", "Enterprise", "Fintech"],
    [5, "Vantage Freight", "Mid-Market", "Logistics"],
    [6, "Solstice Analytics", "SMB", "Software"],
  ];
  const reps: [number, string, string][] = [
    [1, "Arjun Okonkwo", "West"],
    [2, "Mara Sato", "East"],
    [3, "Felix Vidal", "West"],
    [4, "Noor Haq", "Central"],
    [5, "Diego Moreau", "East"],
  ];
  const insA = db.prepare("INSERT INTO accounts VALUES (?,?,?,?)");
  accounts.forEach((a) => insA.run(...a));
  const insR = db.prepare("INSERT INTO reps VALUES (?,?,?)");
  reps.forEach((r) => insR.run(...r));

  const insD = db.prepare(
    "INSERT INTO deals (name,account_id,rep_id,amount,stage,created_date,close_date) VALUES (?,?,?,?,?,?,?)"
  );
  const qMonths: Record<string, string[]> = { Q1: ["01", "02", "03"], Q2: ["04", "05", "06"], Q3: ["07", "08", "09"], Q4: ["10", "11", "12"] };
  const plan: Record<string, { won: number; lost: number }> = {
    Q1: { won: 5, lost: 2 },
    Q2: { won: 8, lost: 3 },
    Q3: { won: 6, lost: 1 },
    Q4: { won: 4, lost: 2 },
  };

  let n = 0;
  let deals = 0;
  for (const [q, mix] of Object.entries(plan)) {
    const months = qMonths[q];
    const add = (stage: string, count: number) => {
      for (let i = 0; i < count; i++) {
        n++;
        deals++;
        const month = months[i % 3];
        const day = String(((i * 7) % 27) + 1).padStart(2, "0");
        insD.run(`Deal ${q}-${n}`, (n % 6) + 1, (n % 5) + 1, 5000 + n * 1500, stage, `2024-${months[0]}-01`, `2024-${month}-${day}`);
      }
    };
    add("closed_won", mix.won);
    add("closed_lost", mix.lost);
  }
  // open (in-progress) deals have no close_date
  for (let i = 0; i < 4; i++) {
    n++;
    deals++;
    insD.run(`Open Deal ${n}`, (n % 6) + 1, (n % 5) + 1, 8000 + n * 1000, "open", "2024-05-01", null);
  }

  db.close();
  return { deals };
}

// CLI
const path = process.argv[2] || "agent-output/sample.sqlite";
const r = seedSampleDb(path);
console.error(`[seed] wrote ${path} — ${r.deals} deals + accounts + reps. (Q2-2024 closed_won = 8)`);
