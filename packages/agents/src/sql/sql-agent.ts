/**
 * SQL agent — answers a business question by querying a database in plain language (read-only).
 *
 * Flow: introspect the live schema -> LLM writes ONE read-only SQL query (dialect-aware) -> guard +
 * row-limit -> run via the connector -> LLM turns the actual result rows into a grounded answer.
 * Self-repairs on a rejected/failed query. Generic over the connector (SQLite, Postgres, …).
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, AgentContext, AgentResult } from "../runtime/agent.js";
import { complete } from "../runtime/llm.js";
import { loadSkill, formatRecall } from "../runtime/knowledge.js";
import { withMemory } from "../runtime/agent-memory.js";
import { DbConnector, QueryResult, schemaToPrompt } from "./db-connector.js";
import { guardSelect } from "./sql-guard.js";
import { verifySql } from "./sql-judge.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");

function stripFences(s: string): string {
  return s.replace(/^```[a-zA-Z]*\n?/, "").replace(/```\s*$/, "").trim();
}

const fmtVal = (v: unknown): string => (v === null || v === undefined ? "NULL" : String(v));

/** Deterministic, always-correct presentation of the query result (the safe fallback answer). */
function summarizeResult(r: QueryResult): string {
  if (r.rowCount === 0) return "The query returned no rows.";
  if (r.rowCount === 1) return r.columns.map((c, i) => `${c} = ${fmtVal(r.rows[0][i])}`).join(", ");
  const head = r.columns.join(" | ");
  const body = r.rows.slice(0, 10).map((row) => row.map(fmtVal).join(" | ")).join("\n");
  return `${r.rowCount} rows:\n${head}\n${body}${r.truncated ? "\n…" : ""}`;
}

/** Reject a model "answer" that rambled (off-topic hallucination) or degenerated (repetition loop). */
function looksDegenerate(text: string): boolean {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 60) return true; // a one/two-sentence answer shouldn't ramble this long
  if (/(\b[\w$%.,]+\b)(\s+\1){3,}/i.test(text)) return true; // "that that that that" / "the user, the user, ..."
  if (words.length > 12) {
    const counts = new Map<string, number>();
    let max = 0;
    for (const w of words) {
      const c = (counts.get(w) ?? 0) + 1;
      counts.set(w, c);
      if (c > max) max = c;
    }
    if (max > 8 || counts.size / words.length < 0.35) return true;
  }
  return false;
}

export interface SqlAgentOptions {
  maxRows?: number;
  maxAttempts?: number;
}

export function createSqlAgent(connector: DbConnector, opts: SqlAgentOptions = {}): Agent {
  const maxRows = opts.maxRows ?? 200;
  const maxAttempts = opts.maxAttempts ?? 3;

  return withMemory({
    name: "sql",
    description: "Answers business questions by querying a database in plain language (read-only).",

    async run(ctx: AgentContext): Promise<AgentResult> {
      const skill = loadSkill(SKILL_DIR);
      const schema = await connector.introspect();

      const system =
        `You translate a business question into ONE read-only SQL query for the **${connector.dialect}** ` +
        "dialect. Follow the SQL SKILL exactly. Use ONLY the tables/columns in the SCHEMA. " +
        "Output ONLY the SQL — no prose, no fences, no semicolon.\n\n" +
        `=== SQL SKILL ===\n${skill}\n\n=== SCHEMA (${connector.dialect}) ===\n${schemaToPrompt(schema)}`;

      // Recall the SQL this agent wrote for similar past questions — a few-shot hint for THIS dialect/
      // schema (query shapes only; results are never reused since the data moves).
      const recall = formatRecall(ctx.recall);
      const question = `QUESTION:\n${ctx.request}` + (recall ? `\n\n${recall}` : "");

      let sql = stripFences(await complete(system, question, { temperature: 0, maxTokens: 1024 }));
      let lastErr = "";
      let result: QueryResult | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const guard = guardSelect(sql, maxRows);
        if (!guard.ok) {
          lastErr = guard.reason ?? "rejected";
        } else {
          // Layer 3: static + LLM-judge verification BEFORE the query ever runs (fail-safe).
          const verdict = await verifySql(guard.sql, ctx.request);
          if (!verdict.ok) {
            lastErr = verdict.reason ?? "rejected by safety verification";
          } else {
            try {
              result = await connector.runReadOnly(guard.sql, maxRows);
              sql = guard.sql;
              break;
            } catch (err) {
              lastErr = err instanceof Error ? err.message : String(err);
            }
          }
        }
        if (attempt === maxAttempts) break;
        const fix = await complete(
          system,
          `QUESTION:\n${ctx.request}\n\nYour previous SQL failed (${lastErr}):\n${sql}\n\n` +
            "Return a corrected single read-only SQL query (only SQL, no prose).",
          { temperature: 0, maxTokens: 1024 }
        );
        sql = stripFences(fix);
      }

      if (!result) return { ok: false, message: `Could not produce a working query. Last error: ${lastErr}`, data: { sql, detail: sql } };

      // Deterministic, always-correct answer derived straight from the rows (the safe fallback).
      const summary = summarizeResult(result);
      const rowsText = [
        result.columns.join(" | "),
        ...result.rows.slice(0, 50).map((r) => r.map(fmtVal).join(" | ")),
      ].join("\n");

      // Best-effort plain-language gloss — used ONLY if it passes the degeneration/hallucination guard.
      let gloss = "";
      try {
        const g = (
          await complete(
            "You are given a business QUESTION and the REAL result of running a SQL query against the " +
              "company database. The RESULT is ACTUAL data — not a sample or placeholder. Answer in ONE " +
              "short sentence using the numbers in the result. Add no caveats and no unrelated topics.",
            `QUESTION:\n${ctx.request}\n\nQUERY RESULT (${result.rowCount} row(s)):\n${rowsText}`,
            { temperature: 0.3, maxTokens: 160 }
          )
        ).trim();
        if (g && !looksDegenerate(g)) gloss = g;
      } catch {
        /* fall back to the deterministic summary */
      }

      return {
        ok: true,
        message: gloss || summary,
        data: { sql, detail: sql, rowCount: result.rowCount, columns: result.columns, sampleRows: result.rows.slice(0, 10), resultSummary: summary },
      };
    },
  });
}
