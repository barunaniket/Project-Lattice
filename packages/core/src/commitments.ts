/**
 * Commitments — timed follow-ups (agent-memory build step 4).
 *
 * A commitment is "re-check X at time T": "confirm the migration completed on Friday", "ping the new
 * owner in 3 days". Durable :Commitment nodes (the :BrainTask pattern — they survive restarts, unlike
 * a setTimeout) are swept by a `commitments` daemon loop that flips overdue `pending` records to
 * `due`. A due commitment is a human-facing follow-up surfaced at GET /commitments — the system never
 * acts on one autonomously (the outbound layer's approval discipline applies to anything that would).
 */

import { randomUUID } from "node:crypto";
import { withSession } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("commitments");

export type CommitmentStatus = "pending" | "due" | "done" | "cancelled";

export interface Commitment {
  id: string;
  description: string;
  /** Epoch ms when the follow-up falls due. */
  dueAt: number;
  status: CommitmentStatus;
  /** Who created it: "api", an agent id, etc. */
  createdBy: string;
  createdAt: number;
  resolvedAt: number | null;
}

/**
 * Parse a due-time input into epoch ms: epoch ms number, ISO date/datetime string, or a relative
 * "+Nd" / "+Nh" / "+Nm" offset (days/hours/minutes from `now`). Null when unparseable or in the past.
 */
export function parseDueAt(raw: unknown, now = Date.now()): number | null {
  let due: number | null = null;
  if (typeof raw === "number" && Number.isFinite(raw)) due = raw;
  else if (typeof raw === "string") {
    const rel = raw.trim().match(/^\+(\d+)([dhm])$/i);
    if (rel) {
      const n = Number(rel[1]);
      const unit = rel[2].toLowerCase();
      due = now + n * (unit === "d" ? 24 * 60 * 60_000 : unit === "h" ? 60 * 60_000 : 60_000);
    } else {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed)) due = parsed;
    }
  }
  return due !== null && due > now ? due : null;
}

export async function createCommitment(input: {
  description: string;
  dueAt: unknown;
  createdBy?: string;
}): Promise<{ ok: true; commitment: Commitment } | { ok: false; error: string }> {
  const description = (input.description ?? "").trim();
  if (!description) return { ok: false, error: "commitment needs a non-empty description" };
  const dueAt = parseDueAt(input.dueAt);
  if (dueAt === null) return { ok: false, error: "dueAt must be a future epoch ms, ISO date, or '+Nd'/'+Nh'/'+Nm'" };

  const commitment: Commitment = {
    id: "commitment_" + randomUUID(),
    description: description.slice(0, 500),
    dueAt,
    status: "pending",
    createdBy: input.createdBy ?? "api",
    createdAt: Date.now(),
    resolvedAt: null,
  };
  await withSession((s) =>
    s.run(
      `CREATE (c:Commitment { id: $id, description: $description, due_at: $dueAt, status: 'pending',
                              created_by: $createdBy, created_at: $createdAt })`,
      {
        id: commitment.id,
        description: commitment.description,
        dueAt: commitment.dueAt,
        createdBy: commitment.createdBy,
        createdAt: commitment.createdAt,
      }
    )
  );
  log.info("commitment created", { id: commitment.id, dueAt: new Date(dueAt).toISOString() });
  return { ok: true, commitment };
}

/** Daemon loop entry: flip overdue pending commitments to 'due'. Returns how many came due. */
export async function runCommitmentSweep(now = Date.now()): Promise<number> {
  const flipped = await withSession(async (s) => {
    const r = await s.run(
      `MATCH (c:Commitment { status: 'pending' })
       WHERE c.due_at <= $now
       SET c.status = 'due'
       RETURN c.id AS id, c.description AS description`,
      { now }
    );
    return r.records.map((x) => ({ id: x.get("id") as string, description: x.get("description") as string }));
  });
  for (const c of flipped) log.info("commitment due — follow up", { id: c.id, description: c.description });
  return flipped.length;
}

/** Resolve a commitment: 'done' (the follow-up happened) or 'cancel' (no longer relevant). */
export async function resolveCommitment(id: string, action: "done" | "cancel"): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (c:Commitment { id: $id })
       WHERE c.status IN ['pending', 'due']
       SET c.status = $status, c.resolved_at = timestamp()
       RETURN c.id AS id`,
      { id, status: action === "done" ? "done" : "cancelled" }
    );
    return r.records.length > 0;
  });
}

function rowToCommitment(props: Record<string, unknown>): Commitment {
  const status = props.status as string;
  return {
    id: (props.id as string) ?? "",
    description: (props.description as string) ?? "",
    dueAt: Number(props.due_at ?? 0),
    status: (["pending", "due", "done", "cancelled"].includes(status) ? status : "pending") as CommitmentStatus,
    createdBy: (props.created_by as string) ?? "",
    createdAt: Number(props.created_at ?? 0),
    resolvedAt: props.resolved_at != null ? Number(props.resolved_at) : null,
  };
}

/** List commitments, soonest-due first. Default view: everything still open (pending + due). */
export async function listCommitments(status?: CommitmentStatus | "open", limit = 100): Promise<Commitment[]> {
  return withSession(async (s) => {
    const where =
      status === undefined || status === "open" ? "WHERE c.status IN ['pending', 'due']" : "WHERE c.status = $status";
    const r = await s.run(
      `MATCH (c:Commitment) ${where} RETURN c ORDER BY c.due_at ASC LIMIT ${Math.floor(limit)}`,
      { status }
    );
    return r.records.map((x) => rowToCommitment(x.get("c").properties));
  });
}

/** Test helper: wipe commitments. */
export async function resetCommitments(): Promise<void> {
  try {
    await withSession((s) => s.run(`MATCH (c:Commitment) DETACH DELETE c`));
  } catch (err) {
    log.warn("resetCommitments skipped", { err: (err as Error).message });
  }
}
