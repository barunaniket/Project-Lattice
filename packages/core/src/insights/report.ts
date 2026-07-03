/**
 * Knowledge-gap reports (D6) — "what should we know that we don't", as a periodic digest.
 *
 * Bundles the read-only detector output (unowned systems, SPOFs, ownership conflicts, probably-stale
 * facts), the open disagreements (D5 argumentation layer), and the learning-loop stats (D7) into ONE
 * deterministic markdown digest a team lead can actually read. No LLM: every line is grounded in a
 * detector or a store count, so the report can never hallucinate — cheap enough to run weekly forever.
 *
 * Reports persist as :KnowledgeReport nodes (the daemon's `report` loop checks daily and generates
 * when the newest one is older than reportPeriodDays). Served at GET /report/knowledge.
 */

import { randomUUID } from "node:crypto";
import { withSession } from "../db.js";
import { detectSituations, type Situation } from "./detectors.js";
import { listContradictions, type ContradictionRecord } from "../contradictions.js";
import { listViolations, type ConstraintViolation } from "../healers/constraints.js";
import { learningStats, type LearningStats } from "../learning-stats.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("knowledge-report");

export interface KnowledgeReportCounts {
  gaps: number;
  risks: number;
  disagreements: number;
  staleFacts: number;
}

export interface KnowledgeReport {
  id: string;
  createdAt: number;
  periodDays: number;
  markdown: string;
  counts: KnowledgeReportCounts;
}

export interface ReportInputs {
  dateIso: string;
  periodDays: number;
  /** risk_unowned situations — the literal knowledge gaps. */
  gaps: Situation[];
  /** risk_spof + conflict_ownership situations. */
  risks: Situation[];
  /** Open :Contradiction records (D5). */
  disagreements: ContradictionRecord[];
  /** stale_fact situations (D1). */
  stale: Situation[];
  /** Open §2.5 business-rule violations (optional so pre-constraints callers keep working). */
  violations?: ConstraintViolation[];
  /** Learning-loop snapshot (D7). */
  learning: LearningStats;
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

/** Bucket detector output into the digest's sections. Pure — unit-tested. */
export function situationBuckets(situations: Situation[]): {
  gaps: Situation[];
  risks: Situation[];
  stale: Situation[];
} {
  return {
    gaps: situations.filter((s) => s.kind === "risk_unowned"),
    // The D2 meta-layer signals all read as risks: churn (velocity), single-source knowledge (silo),
    // and stale lagging copies (info-flow lag) are each a way the org quietly loses the truth.
    risks: situations.filter(
      (s) =>
        s.kind === "risk_spof" ||
        s.kind === "conflict_ownership" ||
        s.kind === "change_velocity" ||
        s.kind === "knowledge_silo" ||
        s.kind === "info_flow_lag"
    ),
    stale: situations.filter((s) => s.kind === "stale_fact"),
  };
}

/** Deterministic renderer — pure so the digest's shape is unit-testable without a DB. */
export function renderKnowledgeReport(inp: ReportInputs): string {
  const lines: string[] = [];
  lines.push(`# Knowledge report — ${inp.dateIso}`);
  lines.push("");
  lines.push(
    `The brain's ${inp.periodDays}-day digest: what the company should know but doesn't, where it ` +
      `disagrees with itself, what's probably out of date, and what the brain learned on its own.`
  );

  lines.push("", `## What we should know but don't (${inp.gaps.length})`);
  if (inp.gaps.length === 0) lines.push("- No unowned systems detected. Every system has an accountable owner.");
  for (const g of inp.gaps) lines.push(`- **${g.title}** — ${g.evidence[0]?.text ?? ""}`);

  lines.push("", `## Risks (${inp.risks.length})`);
  if (inp.risks.length === 0) lines.push("- No concentration or conflict risks detected.");
  for (const r of inp.risks) lines.push(`- **${r.title}** — ${r.evidence[0]?.text ?? ""}`);

  lines.push("", `## Where the company disagrees with itself (${inp.disagreements.length})`);
  if (inp.disagreements.length === 0) lines.push("- No open disagreements.");
  for (const d of inp.disagreements) {
    const a = d.arguments.find((x) => x.side === "a");
    const b = d.arguments.find((x) => x.side === "b");
    lines.push(
      `- **${d.aLabel} vs ${d.bLabel}** (${d.kind}, since ${new Date(d.createdAt).toISOString().slice(0, 10)})` +
        (a ? `\n  - side a: ${a.position}` : "") +
        (b ? `\n  - side b: ${b.position}` : "") +
        `\n  - resolve: POST /contradictions/resolve {"id": "${d.id}", "resolution": "a"|"b"|"coexist"}`
    );
  }

  lines.push("", `## Probably stale — re-confirm (${inp.stale.length})`);
  if (inp.stale.length === 0) lines.push("- Nothing has outlived its measured lifespan.");
  for (const s of inp.stale) lines.push(`- **${s.title}** — ${s.evidence[0]?.text ?? ""}`);

  // §2.5 business-rule conformance — only rendered once a deployment has defined constraints.
  if (inp.violations !== undefined) {
    lines.push("", `## Business-rule violations (${inp.violations.length})`);
    if (inp.violations.length === 0) lines.push("- Every enabled constraint is satisfied.");
    for (const v of inp.violations) lines.push(`- **[${v.severity}] ${v.constraintName}** — ${v.summary}`);
  }

  const L = inp.learning;
  lines.push("", "## What the brain learned (self-improvement)");
  lines.push(
    `- Extraction aliases: **${L.aliases.total}** total (+${L.aliases.last7d} this week) — duplicates prevented at the source.`
  );
  lines.push(
    `- Importance keywords: **${L.keywords.promoted}** promoted of ${L.keywords.tracked} tracked (+${L.keywords.promotedLast7d} this week).`
  );
  lines.push(
    `- Detector patterns proposed by the auditor: ${L.patterns.open} open / ${L.patterns.accepted} accepted / ${L.patterns.dismissed} dismissed.`
  );
  lines.push(`- Revert lessons (heals a human corrected, never re-applied): ${L.revertLessons}.`);
  const rr = L.revertRate;
  const trendWord =
    rr.trend === "improving" ? "improving" : rr.trend === "worsening" ? "WORSENING" : rr.trend === "flat" ? "flat" : "no signal yet";
  lines.push(
    `- Heal revert rate: ${pct(rr.last7d)} this week vs ${pct(rr.prior7d)} last week (${trendWord}); overall ${pct(rr.overall)}.`
  );

  lines.push("");
  return lines.join("\n");
}

/** Generate a fresh report from live detectors/stores and persist it. Never mutates the world graph. */
export async function generateKnowledgeReport(): Promise<KnowledgeReport> {
  const [situations, disagreements, learning, violations] = await Promise.all([
    detectSituations(),
    listContradictions("open", 20),
    learningStats(),
    listViolations("open", 20).catch(() => [] as ConstraintViolation[]),
  ]);
  const { gaps, risks, stale } = situationBuckets(situations);

  const now = Date.now();
  const report: KnowledgeReport = {
    id: "report_" + randomUUID(),
    createdAt: now,
    periodDays: config.reportPeriodDays,
    markdown: renderKnowledgeReport({
      dateIso: new Date(now).toISOString().slice(0, 10),
      periodDays: config.reportPeriodDays,
      gaps,
      risks,
      disagreements,
      stale,
      violations,
      learning,
    }),
    counts: {
      gaps: gaps.length,
      risks: risks.length,
      disagreements: disagreements.length,
      staleFacts: stale.length,
    },
  };

  await withSession((s) =>
    s.run(
      `CREATE (r:KnowledgeReport {
         id: $id, created_at: $createdAt, period_days: $periodDays,
         markdown: $markdown, counts_json: $counts
       })`,
      {
        id: report.id,
        createdAt: report.createdAt,
        periodDays: report.periodDays,
        markdown: report.markdown,
        counts: JSON.stringify(report.counts),
      }
    )
  );
  log.info("knowledge report generated", { id: report.id, ...report.counts });
  return report;
}

function rowToReport(props: Record<string, unknown>): KnowledgeReport {
  let counts: KnowledgeReportCounts = { gaps: 0, risks: 0, disagreements: 0, staleFacts: 0 };
  try {
    counts = JSON.parse((props.counts_json as string) ?? "{}");
  } catch {
    /* keep zeros */
  }
  return {
    id: props.id as string,
    createdAt: Number(props.created_at ?? 0),
    periodDays: Number(props.period_days ?? 0),
    markdown: (props.markdown as string) ?? "",
    counts,
  };
}

/** The newest report, or null before the first one is generated. */
export async function latestKnowledgeReport(): Promise<KnowledgeReport | null> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (n:KnowledgeReport) RETURN n ORDER BY n.created_at DESC LIMIT 1`);
    return r.records.length ? rowToReport(r.records[0].get("n").properties) : null;
  });
}

/** Recent reports, newest first. */
export async function listKnowledgeReports(limit = 12): Promise<KnowledgeReport[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (n:KnowledgeReport) RETURN n ORDER BY n.created_at DESC LIMIT ${Math.floor(limit)}`
    );
    return r.records.map((x) => rowToReport(x.get("n").properties));
  });
}

/**
 * Daemon loop entry: the loop ticks daily but a report is only generated when the newest one is
 * older than reportPeriodDays (weekly by default). Returns 1 when a report was written, else 0.
 */
export async function runKnowledgeReport(): Promise<number> {
  const latest = await latestKnowledgeReport();
  const dueAt = (latest?.createdAt ?? 0) + config.reportPeriodDays * 24 * 60 * 60_000;
  if (latest !== null && Date.now() < dueAt) return 0;
  await generateKnowledgeReport();
  return 1;
}
