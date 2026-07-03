/**
 * Durable procedure-run state — the :ProcedureExecution node.
 *
 * THE crash-safety decision (Change #1): a procedure run is NOT held in memory or a JSON file. A run can
 * pause for *days* on a HUMAN_ACT step ("go get Sarah's approval"), so its state lives in Memgraph and is
 * updated after every step transition — exactly the :BrainTask / :IngestDoc durable-queue pattern. If the
 * daemon crashes or restarts, `recoverProcedureRuns()` brings in-flight runs back (mirrors
 * recoverBrainTasks). When a run finishes, the very same node IS the audit record (the frozen resolution
 * snapshot + full step history) — one node, both jobs.
 *
 * Lifecycle: running -> awaiting_human -> (advance) running -> ... -> completed | failed | aborted
 */

import { randomUUID } from "node:crypto";
import { withSession } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger("skills:execution-store");

export type RunStatus = "running" | "awaiting_human" | "waiting" | "completed" | "failed" | "aborted";

/** One entry in a run's audit trail — what happened at each step. */
export interface RunHistoryEntry {
  order: number;
  mode: string;
  status:
    | "done"
    | "skipped"
    | "awaiting"
    | "verified"
    | "verify_failed"
    | "deferred"
    | "staged"
    | "sent"
    | "send_failed"
    | "recovered"
    | "waiting"
    | "woke";
  detail: string;
  at: number;
}

/** An AGENT_ACT artifact drafted by the agent and STAGED for a human to approve. On approval it's SENT
 * (v2) via an outbound connector — dry-run by default, idempotent, audited. Never auto-sent. */
export interface StagedAction {
  /** Stable idempotency id (`${runId}:${order}`) — the outbound layer refuses to send it twice. */
  id: string;
  order: number;
  text: string;
  /** Resolved destination + connector for the send (set when staged). */
  target: string;
  connector: string;
  createdAt: number;
  /** Set after an approved send. */
  sent?: boolean;
  result?: string;
}

export interface RunRecord {
  id: string;
  procedureName: string;
  status: RunStatus;
  /** 0-based index of the step currently being processed / awaited. */
  currentStep: number;
  /** Accumulated resolved variables (the live resolution snapshot, frozen as each step resolves). */
  vars: Record<string, string>;
  /** Run context supplied at start (e.g. { amount: "15000" }). */
  context: Record<string, string>;
  history: RunHistoryEntry[];
  staged: StagedAction[];
  triggeredBy: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** WAIT mode: epoch ms when a 'waiting' run comes due (durable — restarts don't lose the timer). */
  wakeAt: number | null;
}

function parse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw === "") return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function rowToRun(p: Record<string, unknown>): RunRecord {
  return {
    id: (p.id as string) ?? "",
    procedureName: (p.procedure_name as string) ?? "",
    status: ((p.status as string) ?? "running") as RunStatus,
    currentStep: Number(p.current_step ?? 0),
    vars: parse<Record<string, string>>(p.vars_json, {}),
    context: parse<Record<string, string>>(p.context_json, {}),
    history: parse<RunHistoryEntry[]>(p.history_json, []),
    staged: parse<StagedAction[]>(p.staged_json, []),
    triggeredBy: (p.triggered_by as string) ?? null,
    startedAt: Number(p.started_at ?? 0),
    updatedAt: Number(p.updated_at ?? 0),
    finishedAt: p.finished_at != null ? Number(p.finished_at) : null,
    wakeAt: p.wake_at != null ? Number(p.wake_at) : null,
  };
}

/** Create a fresh run (status 'running', step 0). Links to its :Procedure for audit traversal. */
export async function createRun(
  procedureName: string,
  context: Record<string, string>,
  triggeredBy?: string
): Promise<RunRecord> {
  const now = Date.now();
  const run: RunRecord = {
    id: "run_" + randomUUID(),
    procedureName,
    status: "running",
    currentStep: 0,
    vars: {},
    context,
    history: [],
    staged: [],
    triggeredBy: triggeredBy ?? null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    wakeAt: null,
  };
  await withSession((s) =>
    s.run(
      `MATCH (pr:Procedure { name: $name })
       CREATE (pr)-[:HAS_RUN]->(e:ProcedureExecution {
         id: $id, procedure_name: $name, status: 'running', current_step: 0,
         vars_json: '{}', context_json: $contextJson, history_json: '[]', staged_json: '[]',
         triggered_by: $triggeredBy, started_at: $now, updated_at: $now, finished_at: null,
         wake_at: null
       })`,
      { id: run.id, name: procedureName, contextJson: JSON.stringify(context), triggeredBy: run.triggeredBy, now }
    )
  );
  log.info("procedure run created", { id: run.id, procedure: procedureName });
  return run;
}

/** Persist the full run state (called after every state-machine transition — keeps the node crash-safe). */
export async function saveRun(run: RunRecord): Promise<void> {
  run.updatedAt = Date.now();
  if ((run.status === "completed" || run.status === "failed" || run.status === "aborted") && run.finishedAt == null) {
    run.finishedAt = run.updatedAt;
  }
  await withSession((s) =>
    s.run(
      `MATCH (e:ProcedureExecution { id: $id })
       SET e.status = $status, e.current_step = $currentStep,
           e.vars_json = $varsJson, e.history_json = $historyJson, e.staged_json = $stagedJson,
           e.updated_at = $updatedAt, e.finished_at = $finishedAt, e.wake_at = $wakeAt`,
      {
        id: run.id,
        status: run.status,
        currentStep: run.currentStep,
        varsJson: JSON.stringify(run.vars),
        historyJson: JSON.stringify(run.history),
        stagedJson: JSON.stringify(run.staged),
        updatedAt: run.updatedAt,
        finishedAt: run.finishedAt,
        wakeAt: run.wakeAt,
      }
    )
  );
}

export async function getRun(id: string): Promise<RunRecord | null> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (e:ProcedureExecution { id: $id }) RETURN e`, { id });
    return r.records.length ? rowToRun(r.records[0].get("e").properties) : null;
  });
}

export async function listRuns(status?: RunStatus, limit = 50): Promise<RunRecord[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (e:ProcedureExecution) ${status ? "WHERE e.status = $status" : ""}
       RETURN e ORDER BY e.updated_at DESC LIMIT ${Math.floor(limit)}`,
      { status }
    );
    return r.records.map((x) => rowToRun(x.get("e").properties));
  });
}

/**
 * On startup, recover runs left mid-tick by a crash. A run stuck in 'running' (the daemon died during a
 * synchronous advance) is moved to 'awaiting_human' so a human can re-advance it from current_step;
 * 'awaiting_human' runs are already safe (they're meant to be paused) and are left untouched. Mirrors
 * recoverBrainTasks. Returns the number recovered.
 */
export async function recoverProcedureRuns(): Promise<number> {
  return withSession(async (s) => {
    const now = Date.now();
    const res = await s.run(
      `MATCH (e:ProcedureExecution { status: 'running' })
       SET e.status = 'awaiting_human', e.updated_at = $now,
           e.history_json = CASE WHEN e.history_json IS NULL THEN e.history_json ELSE e.history_json END
       RETURN e.id AS id`,
      { now }
    );
    const ids = res.records.map((r) => r.get("id") as string);
    // Append a 'recovered' marker to each run's history so the audit trail shows the restart.
    for (const id of ids) {
      const run = await getRun(id);
      if (!run) continue;
      run.history.push({ order: run.currentStep, mode: "-", status: "recovered", detail: "resumed after restart", at: now });
      await saveRun(run);
    }
    if (ids.length > 0) log.warn("recovered in-flight procedure runs", { count: ids.length });
    return ids.length;
  });
}

/** 'waiting' runs whose wake_at has passed — the WAIT sweep resumes these. */
export async function listDueWaitingRuns(now = Date.now()): Promise<RunRecord[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (e:ProcedureExecution { status: 'waiting' })
       WHERE e.wake_at IS NOT NULL AND e.wake_at <= $now
       RETURN e ORDER BY e.wake_at ASC LIMIT 20`,
      { now }
    );
    return r.records.map((x) => rowToRun(x.get("e").properties));
  });
}

/** Run counts by status — surfaced at /metrics. */
export async function procedureRunCounts(): Promise<Record<RunStatus, number>> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (e:ProcedureExecution) RETURN e.status AS status, count(e) AS n`);
    const counts: Record<RunStatus, number> = { running: 0, awaiting_human: 0, waiting: 0, completed: 0, failed: 0, aborted: 0 };
    for (const rec of r.records) {
      const st = rec.get("status") as RunStatus;
      if (st in counts) counts[st] = Number(rec.get("n") ?? 0);
    }
    return counts;
  });
}

/** For tests / reset — drop all run nodes. */
export async function resetProcedureRuns(): Promise<void> {
  try {
    await withSession((s) => s.run(`MATCH (e:ProcedureExecution) DETACH DELETE e`));
  } catch (err) {
    log.warn("resetProcedureRuns skipped", { err: (err as Error).message });
  }
}
