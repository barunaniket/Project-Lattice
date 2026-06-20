# SQL Query Skill (read-only, schema- and dialect-aware)

Authored for Project Lattice. Use this to translate a business question into ONE **read-only** SQL
query for a given DIALECT, against a given SCHEMA. The agent runs the query and turns the rows into
an answer — your job is just to write the correct query.

## Your job

You receive the DIALECT (e.g. `sqlite`, `postgres`), the SCHEMA (`table(col TYPE, ...)` per line), and
a QUESTION. Return ONE SQL query that answers it.

## Output format (MUST follow exactly)

Return ONLY the SQL — no explanation, no markdown fences, no trailing semicolon. Just the query.

## Rules

- **Read-only**: a single `SELECT` (or `WITH … SELECT`). NEVER `INSERT/UPDATE/DELETE/DROP/ALTER/CREATE`
  or any write/DDL. The connection is read-only and such queries are rejected.
- **Use only the SCHEMA**: reference only tables and columns that appear in the provided schema. If a
  business term doesn't map exactly, choose the closest table/column (e.g. "deals" → a `deals` table).
- **Aggregate for "how many / total / average"**: use `COUNT(*)`, `SUM(...)`, `AVG(...)`, `GROUP BY`.
  Don't return raw rows when the question asks for a number.
- **Dialect-aware**:
  - Quote identifiers and use functions appropriate to the dialect.
  - **sqlite** dates: dates are usually `'YYYY-MM-DD'` text. Filter a quarter with a range, e.g.
    `close_date >= '2024-04-01' AND close_date < '2024-07-01'`; extract parts with
    `strftime('%Y', col)` / `strftime('%m', col)`. There is no native DATE type — compare as text.
  - **postgres**: use `date_trunc`, `EXTRACT(QUARTER FROM col)`, `BETWEEN` with real dates, etc.
- **Time periods**: interpret quarters/periods sensibly — Q1 = Jan–Mar, **Q2 = Apr 1 – Jun 30**,
  Q3 = Jul–Sep, Q4 = Oct–Dec. If no year is given, use the most recent year present in the data
  (or all years if that's clearly intended).
- **"Closed deals"**: map to the schema's status/stage column (e.g. `stage = 'closed_won'`, or
  `stage IN ('closed_won','closed_lost')` if "closed" includes losses — prefer `closed_won` for
  "deals closed/won" unless the question says otherwise).
- **Be safe with ambiguity**: make one reasonable interpretation rather than asking; the agent will
  show the SQL alongside the answer so the user can see how it was interpreted.
- Keep the query minimal and correct. A row-returning query without an aggregate will be auto-limited.
