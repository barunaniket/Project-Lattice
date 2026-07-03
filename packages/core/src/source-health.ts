/**
 * Source health (T5 admin) — "is Slack still syncing? when did the wiki last import?"
 *
 * One durable :SourceHealth record per source, updated by every import run (success or failure).
 * Deliberately dumb: connectors report outcomes; this stores and serves them. The interesting signal
 * is `consecutive_failures` (a source that keeps failing = the brain is going stale on that source)
 * and `last_ok_at` (how old the freshest data from this source is). Surfaced at GET /sources and
 * consumed by the operator alerting layer.
 */

import { withSession } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("source-health");

export interface SourceRunInput {
  /** Stable source id, e.g. "slack", "notion", "email". */
  source: string;
  ok: boolean;
  /** Documents pushed into the ingestion path this run. */
  docs?: number;
  errors?: number;
  /** Short human-readable outcome ("3 channels, 214 messages" / the failure message). */
  detail?: string;
}

export interface SourceHealthRecord {
  source: string;
  runs: number;
  failures: number;
  consecutiveFailures: number;
  lastRunAt: number;
  lastOkAt: number | null;
  lastDocs: number;
  totalDocs: number;
  lastDetail: string;
}

/** Record one import run's outcome. Fail-safe: a health-store hiccup never breaks the import itself. */
export async function recordSourceRun(input: SourceRunInput): Promise<void> {
  const source = (input.source ?? "").trim();
  if (!source) return;
  try {
    await withSession((s) =>
      s.run(
        `MERGE (h:SourceHealth { source: $source })
         ON CREATE SET h.runs = 0, h.failures = 0, h.consecutive_failures = 0, h.total_docs = 0,
                       h.created_at = timestamp()
         SET h.runs = h.runs + 1,
             h.failures = h.failures + CASE WHEN $ok THEN 0 ELSE 1 END,
             h.consecutive_failures = CASE WHEN $ok THEN 0 ELSE h.consecutive_failures + 1 END,
             h.last_run_at = timestamp(),
             h.last_ok_at = CASE WHEN $ok THEN timestamp() ELSE h.last_ok_at END,
             h.last_docs = $docs,
             h.total_docs = h.total_docs + $docs,
             h.last_detail = $detail`,
        { source, ok: input.ok, docs: Math.max(0, input.docs ?? 0), detail: (input.detail ?? "").slice(0, 300) }
      )
    );
  } catch (err) {
    log.warn("recordSourceRun failed", { source, err: (err as Error).message });
  }
}

function rowToRecord(props: Record<string, unknown>): SourceHealthRecord {
  return {
    source: (props.source as string) ?? "",
    runs: Number(props.runs ?? 0),
    failures: Number(props.failures ?? 0),
    consecutiveFailures: Number(props.consecutive_failures ?? 0),
    lastRunAt: Number(props.last_run_at ?? 0),
    lastOkAt: props.last_ok_at != null ? Number(props.last_ok_at) : null,
    lastDocs: Number(props.last_docs ?? 0),
    totalDocs: Number(props.total_docs ?? 0),
    lastDetail: (props.last_detail as string) ?? "",
  };
}

/** All known sources, most recently active first. */
export async function listSourceHealth(): Promise<SourceHealthRecord[]> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (h:SourceHealth) RETURN h ORDER BY coalesce(h.last_run_at, 0) DESC`);
    return r.records.map((x) => rowToRecord(x.get("h").properties));
  });
}

/** Test helper. */
export async function resetSourceHealth(): Promise<void> {
  try {
    await withSession((s) => s.run(`MATCH (h:SourceHealth) DETACH DELETE h`));
  } catch (err) {
    log.warn("resetSourceHealth skipped", { err: (err as Error).message });
  }
}
