/**
 * The procedure EXECUTOR — the runner that turns a stored SOP into a live, step-by-step, crash-safe run.
 *
 * This is the moat made executable. On startRun it loads the structured :Step template, then drives a
 * state machine: at EACH step it resolves the step's variables against the LIVE graph (so "the approver"
 * becomes whoever owns the system right now), evaluates the gate condition, and dispatches on the step's
 * mode. The four modes are the key insight — a real SOP is a mix of automation and human action:
 *
 *   INFORM     — tell the user a resolved fact, auto-advance.
 *   HUMAN_ACT  — pause; wait for the human to do the real-world action, then advance.
 *   AGENT_ACT  — DRAFT the action and STAGE it for human approval (v1 NEVER auto-sends anything
 *                irreversible — draft-and-stage only). Pause for approval.
 *   VERIFY     — re-query the graph to confirm a human action took effect; pass auto-advances, fail pauses.
 *
 * Every transition is persisted to the :ProcedureExecution node (execution-store.ts) so a run survives a
 * crash and resumes from current_step. Fail-safe throughout: if a needed fact can't be resolved (missing,
 * or ambiguous on a single-valued role), the executor DEFERS to a human instead of guessing — the same
 * discipline as the healers. Confidence-gated: a low-confidence procedure is deferred, never run.
 */

import { withSession } from "../db.js";
import { createLogger } from "../logger.js";
import { calibratedConfidence, conformalThresholdFor } from "../calibration.js";
import { getProcedure } from "./procedure.js";
import {
  loadSteps,
  resolveStep,
  evalCondition,
  renderText,
  type StructuredStep,
} from "./steps.js";
import {
  createRun,
  saveRun,
  getRun,
  listDueWaitingRuns,
  type RunRecord,
} from "./execution-store.js";
import { dispatchAction } from "./outbound.js";
import { parseDueAt } from "../commitments.js";

const log = createLogger("skills:executor");

export type ExecutorErrorCode = "not_found" | "not_confirmed" | "not_executable" | "low_confidence" | "bad_state";

export class ExecutorError extends Error {
  constructor(public code: ExecutorErrorCode, message: string) {
    super(message);
    this.name = "ExecutorError";
  }
}

/** What the caller sees after a start/advance — the run plus the current human-facing ask. */
export interface RunView {
  run: RunRecord;
  done: boolean;
  awaiting: boolean;
  /** What we're asking the human to do/approve next (null when done). */
  prompt: string | null;
  /** One-line status summary. */
  message: string;
}

const TERMINAL = new Set(["completed", "failed", "aborted"]);

function varsView(run: RunRecord): Record<string, string> {
  return { ...run.context, ...run.vars };
}

/**
 * Drive the state machine from `startIndex` until it pauses (awaiting_human) or completes. Re-resolves
 * each step against the LIVE graph as it processes it — this is what keeps a run current even mid-flight.
 */
async function driveFrom(run: RunRecord, steps: StructuredStep[], startIndex: number): Promise<void> {
  run.status = "running";
  run.wakeAt = null; // only a parked WAIT step sets this
  for (let i = startIndex; i < steps.length; i++) {
    run.currentStep = i;
    const step = steps[i];

    // 1. LIVE RESOLUTION — bind this step's variables from the graph right now.
    const bindings = await withSession((s) => resolveStep(s, step));
    for (const b of bindings) if (b.ok) run.vars[b.var] = b.values.join(", ");
    const failed = bindings.filter((b) => !b.ok);
    if (failed.length) {
      // fail-safe: a needed fact is missing or ambiguous → defer to a human, never guess.
      run.status = "awaiting_human";
      const detail = failed.map((f) => f.reason ?? `unresolved ${f.var}`).join("; ");
      run.history.push({
        order: step.order,
        mode: step.mode,
        status: step.mode === "VERIFY" ? "verify_failed" : "deferred",
        detail,
        at: Date.now(),
      });
      await saveRun(run);
      return;
    }

    // 2. GATE — skip the step when its condition is false (e.g. amount <= threshold).
    if (step.condition && !evalCondition(step.condition, varsView(run))) {
      run.history.push({
        order: step.order,
        mode: step.mode,
        status: "skipped",
        detail: `condition false: ${step.condition.left} ${step.condition.op} ${step.condition.right}`,
        at: Date.now(),
      });
      continue;
    }

    // 3. DISPATCH by mode.
    const rendered = renderText(step.text, varsView(run));
    if (step.mode === "INFORM") {
      run.history.push({ order: step.order, mode: step.mode, status: "done", detail: rendered, at: Date.now() });
      continue;
    }
    if (step.mode === "VERIFY") {
      // resolve already succeeded above → the action is reflected in the graph.
      run.history.push({ order: step.order, mode: step.mode, status: "verified", detail: rendered, at: Date.now() });
      continue;
    }
    if (step.mode === "WAIT") {
      // Multi-day timed wait (D3 v3): park the run durably with a wake time — the WAIT sweep resumes
      // it when due, a restart can't lose it (wake_at is persisted), and a human can advance to cut
      // it short. Fail-safe: an unparseable/absent duration defers to a human instead of guessing.
      const due = parseDueAt(step.wait ?? "");
      if (due === null) {
        run.status = "awaiting_human";
        run.history.push({
          order: step.order,
          mode: step.mode,
          status: "deferred",
          detail: `invalid WAIT duration "${step.wait ?? ""}" (use '+3d'/'+2h'/'+30m' or a future ISO datetime)`,
          at: Date.now(),
        });
        await saveRun(run);
        return;
      }
      run.status = "waiting";
      run.wakeAt = due;
      run.history.push({
        order: step.order,
        mode: step.mode,
        status: "waiting",
        detail: `${rendered} (until ${new Date(due).toISOString()})`,
        at: Date.now(),
      });
      await saveRun(run);
      return;
    }
    if (step.mode === "HUMAN_ACT") {
      run.status = "awaiting_human";
      run.history.push({ order: step.order, mode: step.mode, status: "awaiting", detail: rendered, at: Date.now() });
      await saveRun(run);
      return;
    }
    if (step.mode === "AGENT_ACT") {
      // DRAFT-AND-STAGE: produce the artifact + resolve WHERE it would go, then pause for human approval.
      // The actual send (v2) happens only on approval, via dispatchAction (dry-run default, idempotent).
      const target = step.action ? renderText(step.action.target, varsView(run)) : "";
      const connector = step.action?.connector ?? "dryrun";
      run.staged.push({ id: `${run.id}:${step.order}`, order: step.order, text: rendered, target, connector, createdAt: Date.now() });
      run.status = "awaiting_human";
      run.history.push({
        order: step.order,
        mode: step.mode,
        status: "staged",
        detail: `${rendered}${target ? ` → ${target} (${connector})` : ""}`,
        at: Date.now(),
      });
      await saveRun(run);
      return;
    }
  }

  // All steps processed → complete.
  run.currentStep = steps.length;
  run.status = "completed";
  run.history.push({ order: steps.length, mode: "-", status: "done", detail: "procedure complete", at: Date.now() });
  await saveRun(run);
  log.info("procedure run completed", { id: run.id, procedure: run.procedureName });
}

function view(run: RunRecord, steps?: StructuredStep[]): RunView {
  const done = TERMINAL.has(run.status);
  const awaiting = run.status === "awaiting_human";
  let prompt: string | null = null;
  let message = "";
  if (done) {
    message = `Run ${run.status}.`;
  } else if (run.status === "waiting") {
    const until = run.wakeAt ? new Date(run.wakeAt).toISOString() : "unknown";
    prompt = `Waiting until ${until}. Advance to cut the wait short.`;
    message = `Run is waiting (resumes automatically at ${until}).`;
  } else if (awaiting) {
    const last = run.history[run.history.length - 1];
    switch (last?.status) {
      case "staged":
        prompt = `Approve the drafted action? (approve / skip)\n  DRAFT: ${last.detail}`;
        message = "Awaiting human approval of a drafted action (nothing is sent until you approve).";
        break;
      case "send_failed":
        prompt = `Send failed (${last.detail}). Re-approve to retry, or skip.`;
        message = "Awaiting human — the approved send failed.";
        break;
      case "verify_failed":
        prompt = `Verification failed (${last.detail}). Complete the action, then advance.`;
        message = "Awaiting human — verification did not pass.";
        break;
      case "deferred":
        prompt = `Cannot resolve a needed fact (${last.detail}). Add/confirm it in the graph, then advance.`;
        message = "Deferred to a human — an unresolved/ambiguous fact.";
        break;
      case "recovered":
        prompt = `Run resumed after a restart. Advance to continue from step ${run.currentStep}.`;
        message = "Recovered after restart.";
        break;
      default:
        prompt = last?.detail ?? (steps?.[run.currentStep]?.text ?? null);
        message = "Awaiting human action.";
    }
  } else {
    message = `Run ${run.status}.`;
  }
  return { run, done, awaiting, prompt, message };
}

/**
 * Start a run: validate the procedure (must exist, be CONFIRMED, have structured steps, and clear the
 * confidence gate), create the durable run, then drive until the first pause or completion.
 */
export async function startRun(
  procedureName: string,
  context: Record<string, string> = {},
  triggeredBy?: string
): Promise<RunView> {
  const proc = await getProcedure(procedureName);
  if (!proc) throw new ExecutorError("not_found", `no procedure "${procedureName}"`);
  if (proc.status !== "confirmed") {
    throw new ExecutorError("not_confirmed", `procedure "${procedureName}" is ${proc.status}, not confirmed`);
  }
  const steps = await loadSteps(procedureName);
  if (steps.length === 0) {
    throw new ExecutorError("not_executable", `procedure "${procedureName}" has no executable steps — use /howto`);
  }
  // Confident-execution-or-defer (same gate as answerHowTo): never run a low-confidence procedure.
  const actThreshold = conformalThresholdFor();
  if (calibratedConfidence(proc.confidence) < actThreshold) {
    throw new ExecutorError(
      "low_confidence",
      `procedure confidence ${proc.confidence.toFixed(2)} is below the action threshold ${actThreshold.toFixed(2)} — confirm with a human`
    );
  }
  const run = await createRun(procedureName, context, triggeredBy);
  await driveFrom(run, steps, 0);
  return view(run, steps);
}

/**
 * Advance a paused run. Behavior depends on WHY it paused (the last history marker):
 *   awaiting (HUMAN_ACT) → mark done, continue from the next step.
 *   staged   (AGENT_ACT) → record the human's approve/skip, continue from the next step.
 *   verify_failed / deferred / recovered → RE-ATTEMPT the same step (re-resolves against the live graph).
 */
export async function advanceRun(runId: string, input?: string): Promise<RunView> {
  const run = await getRun(runId);
  if (!run) throw new ExecutorError("not_found", `no run "${runId}"`);
  const steps = await loadSteps(run.procedureName);
  if (TERMINAL.has(run.status)) return view(run, steps);
  if (run.status === "waiting") {
    // A human may always cut a WAIT short — the wait is a default pace, not a lock.
    run.history.push({
      order: steps[run.currentStep]?.order ?? run.currentStep,
      mode: "WAIT",
      status: "woke",
      detail: input ? `wait cut short by human: ${input}` : "wait cut short by human",
      at: Date.now(),
    });
    await driveFrom(run, steps, run.currentStep + 1);
    return view(run, steps);
  }
  if (run.status !== "awaiting_human") {
    throw new ExecutorError("bad_state", `run "${runId}" is ${run.status}, cannot advance`);
  }

  const last = run.history[run.history.length - 1];
  const i = run.currentStep;
  const step = steps[i];
  if (!step) {
    // Step index out of range (steps changed under a paused run) → finish cleanly.
    run.status = "completed";
    run.history.push({ order: i, mode: "-", status: "done", detail: "no further steps", at: Date.now() });
    await saveRun(run);
    return view(run, steps);
  }

  switch (last?.status) {
    case "awaiting":
      run.history.push({
        order: step.order,
        mode: step.mode,
        status: "done",
        detail: input ? `human confirmed: ${input}` : "human confirmed",
        at: Date.now(),
      });
      await driveFrom(run, steps, i + 1);
      break;
    case "staged":
    case "send_failed": {
      const decision = (input ?? "").trim().toLowerCase();
      const rejected = /^(skip|no|reject|cancel)/.test(decision);
      const staged = run.staged.find((a) => a.order === step.order);
      if (rejected) {
        run.history.push({ order: step.order, mode: step.mode, status: "skipped", detail: "human rejected the drafted action", at: Date.now() });
        await driveFrom(run, steps, i + 1);
        break;
      }
      if (staged) {
        // SEND BEHIND APPROVAL (v2): idempotent + audited. Dry-run by default → no real side effect.
        const result = await dispatchAction({
          id: staged.id,
          kind: "message",
          target: staged.target,
          text: staged.text,
          connector: staged.connector,
          runId: run.id,
        });
        staged.sent = result.ok;
        staged.result = result.detail;
        const tag = result.dryRun ? "[dry-run] " : "";
        run.history.push({
          order: step.order,
          mode: step.mode,
          status: result.ok ? "sent" : "send_failed",
          detail: `${tag}${result.detail}${result.externalId ? ` (id ${result.externalId})` : ""}`,
          at: Date.now(),
        });
        if (!result.ok) {
          // Send failed — pause for the human (re-approving retries; dispatchAction won't double-send).
          run.status = "awaiting_human";
          await saveRun(run);
          break;
        }
      }
      await driveFrom(run, steps, i + 1);
      break;
    }
    default:
      // verify_failed | deferred | recovered → re-attempt the SAME step against the live graph.
      await driveFrom(run, steps, i);
  }
  return view(run, steps);
}

/**
 * WAIT sweep (daemon loop entry): resume 'waiting' runs whose wake time has passed. Each resumes from
 * the step AFTER its WAIT and drives until the next pause — exactly as if a human had advanced it.
 * Fail-safe per run: one broken run never blocks the others. Returns how many woke.
 */
export async function resumeDueRuns(now = Date.now()): Promise<number> {
  const due = await listDueWaitingRuns(now);
  let woke = 0;
  for (const run of due) {
    try {
      const steps = await loadSteps(run.procedureName);
      run.history.push({
        order: steps[run.currentStep]?.order ?? run.currentStep,
        mode: "WAIT",
        status: "woke",
        detail: "wait elapsed",
        at: now,
      });
      await driveFrom(run, steps, run.currentStep + 1);
      woke++;
      log.info("waiting run resumed", { id: run.id, procedure: run.procedureName });
    } catch (err) {
      log.warn("waiting run failed to resume; left waiting for the next sweep", {
        id: run.id,
        err: (err as Error).message,
      });
    }
  }
  return woke;
}

/** Abort a run (terminal). No-op if already finished. */
export async function abortRun(runId: string): Promise<RunView> {
  const run = await getRun(runId);
  if (!run) throw new ExecutorError("not_found", `no run "${runId}"`);
  if (!TERMINAL.has(run.status)) {
    run.status = "aborted";
    run.history.push({ order: run.currentStep, mode: "-", status: "done", detail: "aborted by user", at: Date.now() });
    await saveRun(run);
  }
  return view(run);
}

/** Read-only view of a run (for GET /procedures/run/:id) — the audit trail + current ask. */
export async function getRunView(runId: string): Promise<RunView | null> {
  const run = await getRun(runId);
  if (!run) return null;
  const steps = await loadSteps(run.procedureName);
  return view(run, steps);
}
