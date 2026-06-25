/**
 * Slack OUTBOUND connector — the executor's hand for AGENT_ACT sends (v2). Posts an approved draft to
 * Slack via a bot token (chat.postMessage) or an incoming webhook. It registers itself ONLY when a
 * credential is present; with no credential the executor's dry-run default stands, so testing never
 * spams a real workspace. The send itself is gated upstream by human approval + idempotency
 * (dispatchAction in core), so this layer just performs the raw post and reports the outcome.
 */

import { registerOutboundConnector, createLogger } from "@lattice/core";
import type { OutboundConnector, OutboundAction, SendResult } from "@lattice/core";

const log = createLogger("connector:slack-outbound");

export function makeSlackOutboundConnector(): OutboundConnector {
  return {
    id: "slack",
    async send(action: OutboundAction): Promise<SendResult> {
      const token = process.env.SLACK_BOT_TOKEN;
      const webhook = process.env.SLACK_WEBHOOK_URL;
      if (!token && !webhook) {
        return { ok: false, connector: "slack", dryRun: false, detail: "slack not configured (set SLACK_BOT_TOKEN or SLACK_WEBHOOK_URL)" };
      }
      try {
        if (token) {
          const res = await fetch("https://slack.com/api/chat.postMessage", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ channel: action.target, text: action.text }),
          });
          const data = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
          if (!data.ok) return { ok: false, connector: "slack", dryRun: false, detail: `slack error: ${data.error ?? "unknown"}` };
          return { ok: true, connector: "slack", dryRun: false, detail: `posted to ${action.target}`, externalId: data.ts };
        }
        const res = await fetch(webhook!, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: `${action.target}: ${action.text}` }),
        });
        if (!res.ok) return { ok: false, connector: "slack", dryRun: false, detail: `webhook http ${res.status}` };
        return { ok: true, connector: "slack", dryRun: false, detail: "posted via webhook" };
      } catch (err) {
        return { ok: false, connector: "slack", dryRun: false, detail: `slack send failed: ${(err as Error).message}` };
      }
    },
  };
}

/** Register the Slack outbound connector at startup IF credentials exist. Safe no-op otherwise. */
export function registerSlackOutbound(): boolean {
  if (!process.env.SLACK_BOT_TOKEN && !process.env.SLACK_WEBHOOK_URL) {
    log.info("slack outbound NOT registered (no SLACK_BOT_TOKEN/SLACK_WEBHOOK_URL) — AGENT_ACT sends stay dry-run");
    return false;
  }
  registerOutboundConnector(makeSlackOutboundConnector());
  log.info("slack outbound connector ACTIVE — approved AGENT_ACT steps targeting 'slack' will really post");
  return true;
}
