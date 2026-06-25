/**
 * Outbound connectors — the brain's HANDS (v2 of the executor's moat).
 *
 * Inbound connectors (api/connectors) are the brain's SENSES: they read a source into the ingestion path.
 * This is the other direction: when a human APPROVES a staged AGENT_ACT draft, the executor reaches OUT
 * and actually sends it (posts a Slack message, etc.). Sending is irreversible, so this layer is built
 * defensively:
 *   - DRY-RUN BY DEFAULT — the built-in connector records what it WOULD send (a :SentAction node) and hits
 *     no network. A real connector (e.g. Slack) only activates when registered with credentials.
 *   - IDEMPOTENT — every action carries a stable id (runId:stepOrder). dispatchAction() refuses to send
 *     twice for the same id, so a retry or a crash-resume can never double-send.
 *   - AUDITED — every attempt (dry-run or live, success or failure) is recorded as a :SentAction node.
 *
 * Core defines the interface + registry + dry-run default + the idempotent/audited dispatch. The real
 * Slack sender lives in `packages/api` (it depends on env credentials) and registers itself at startup.
 */

import { withSession } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger("skills:outbound");

export interface OutboundAction {
  /** Stable idempotency key — `${runId}:${stepOrder}`. A second dispatch with this id is a no-op. */
  id: string;
  kind: "message";
  /** Resolved destination (already rendered): a person, channel, or address. */
  target: string;
  /** Message body (already rendered from the approved draft). */
  text: string;
  /** Which connector to use; defaults to "dryrun" when the named one isn't registered. */
  connector: string;
  runId: string;
}

export interface SendResult {
  ok: boolean;
  connector: string;
  /** True when nothing actually left the building (the safe default). */
  dryRun: boolean;
  detail: string;
  /** The external system's id for the sent item (e.g. a Slack message ts), when live. */
  externalId?: string;
  /** True when this id was already sent — idempotency short-circuit, no new side effect. */
  alreadySent?: boolean;
}

export interface OutboundConnector {
  id: string;
  send(action: OutboundAction): Promise<SendResult>;
}

/** The safe default: never touches the network — it only logs what it WOULD send. */
const dryRunConnector: OutboundConnector = {
  id: "dryrun",
  async send(action: OutboundAction): Promise<SendResult> {
    log.info("outbound DRY-RUN (nothing actually sent)", {
      connector: action.connector,
      target: action.target,
      preview: action.text.slice(0, 140),
    });
    return { ok: true, connector: "dryrun", dryRun: true, detail: `would send to ${action.target}` };
  },
};

const registry = new Map<string, OutboundConnector>([["dryrun", dryRunConnector]]);

/** Register a real outbound connector (called from api at startup when credentials exist). */
export function registerOutboundConnector(conn: OutboundConnector): void {
  registry.set(conn.id, conn);
  log.info("outbound connector registered", { id: conn.id });
}

/** The connector for `id`, falling back to the safe dry-run default when it isn't registered. */
export function getOutboundConnector(id?: string): OutboundConnector {
  return (id && registry.get(id)) || registry.get("dryrun")!;
}

/** Ids of every registered outbound connector (for /metrics / introspection). */
export function outboundConnectorIds(): string[] {
  return [...registry.keys()];
}

interface SentRecord {
  status: "sent" | "failed";
  connector: string;
  dryRun: boolean;
  externalId: string | null;
  detail: string;
}

async function getSentAction(id: string): Promise<SentRecord | null> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (sa:SentAction { id: $id }) RETURN sa`, { id });
    if (!r.records.length) return null;
    const p = r.records[0].get("sa").properties as Record<string, unknown>;
    return {
      status: (p.status as SentRecord["status"]) ?? "failed",
      connector: (p.connector as string) ?? "",
      dryRun: Boolean(p.dry_run),
      externalId: (p.external_id as string) ?? null,
      detail: (p.detail as string) ?? "",
    };
  });
}

async function recordSentAction(action: OutboundAction, result: SendResult): Promise<void> {
  await withSession((s) =>
    s.run(
      `MERGE (sa:SentAction { id: $id })
       SET sa.run_id = $runId, sa.target = $target, sa.text = $text, sa.connector = $connector,
           sa.status = $status, sa.dry_run = $dryRun, sa.external_id = $externalId, sa.detail = $detail,
           sa.created_at = coalesce(sa.created_at, $now), sa.updated_at = $now`,
      {
        id: action.id,
        runId: action.runId,
        target: action.target,
        text: action.text,
        connector: result.connector,
        status: result.ok ? "sent" : "failed",
        dryRun: result.dryRun,
        externalId: result.externalId ?? null,
        detail: result.detail,
        now: Date.now(),
      }
    )
  );
}

/**
 * Send an approved action — idempotently and audited. If this id already succeeded, returns a no-op
 * (alreadySent) so nothing is sent twice. Otherwise dispatches to the named connector (dry-run default),
 * records a :SentAction, and returns the result. Never throws — a connector error becomes ok:false.
 */
export async function dispatchAction(action: OutboundAction): Promise<SendResult> {
  const prior = await getSentAction(action.id);
  if (prior?.status === "sent") {
    return {
      ok: true,
      connector: prior.connector,
      dryRun: prior.dryRun,
      detail: "already sent (idempotent — not re-sent)",
      externalId: prior.externalId ?? undefined,
      alreadySent: true,
    };
  }
  const conn = getOutboundConnector(action.connector);
  let result: SendResult;
  try {
    result = await conn.send(action);
  } catch (err) {
    result = { ok: false, connector: conn.id, dryRun: false, detail: `send error: ${(err as Error).message}` };
  }
  await recordSentAction(action, result);
  return result;
}

/** For tests / reset. */
export async function resetSentActions(): Promise<void> {
  try {
    await withSession((s) => s.run(`MATCH (sa:SentAction) DETACH DELETE sa`));
  } catch (err) {
    log.warn("resetSentActions skipped", { err: (err as Error).message });
  }
}
