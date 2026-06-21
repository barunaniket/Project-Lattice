/**
 * Slack connector (export-first). Parses a standard Slack export — users.json + per-channel folders of
 * `YYYY-MM-DD.json` message files — and pushes each channel-day as ONE comms document into the existing
 * ingestion path (source_class 'comms', the real historical date, a `slack:#channel:date` ref). This is
 * the bootstrap path: ingest the company's chat history so the brain warms up. Live OAuth sync is later.
 *
 * Bonus: users.json is the company's identity directory — exactly what the IAM/permissions layer will use.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { enqueueDocument, provenanceFor, createLogger } from "@lattice/core";
import type { Connector, ImportOptions, ImportResult } from "../types.js";

const log = createLogger("connector:slack");

interface SlackUser {
  id?: string;
  name?: string;
  real_name?: string;
  profile?: { real_name?: string; display_name?: string };
}
interface SlackMessage {
  type?: string;
  subtype?: string;
  user?: string;
  text?: string;
  ts?: string;
  bot_id?: string;
}
export interface CommsDoc {
  date: string;
  channel: string;
  text: string;
  ref: string;
  messages: number;
}

/** id -> human name, from users.json. (Also the seed for the future IAM directory.) */
export function buildUserMap(users: SlackUser[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const u of users) {
    if (!u.id) continue;
    m.set(u.id, u.profile?.real_name || u.real_name || u.profile?.display_name || u.name || u.id);
  }
  return m;
}

/** Resolve Slack markup (user/channel mentions, links) and entities into readable text. */
function clean(text: string, users: Map<string, string>): string {
  return (text ?? "")
    .replace(/<@([A-Z0-9]+)>/g, (_, id: string) => "@" + (users.get(id) ?? id))
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/<(https?:[^>|]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

/** PURE: one channel-day's messages -> a single comms doc (or null if nothing usable). Unit-tested. */
export function slackDayToDoc(
  channel: string,
  date: string,
  messages: SlackMessage[],
  users: Map<string, string>,
  opts: ImportOptions = {}
): CommsDoc | null {
  const excludeBots = opts.excludeBots !== false;
  const lines: string[] = [];
  for (const m of messages) {
    if (m.type && m.type !== "message") continue;
    if (m.subtype) continue; // joins/leaves/channel events/bot_message -> system noise
    if (excludeBots && m.bot_id) continue;
    const text = clean(m.text ?? "", users);
    if (!text) continue;
    const who = users.get(m.user ?? "") ?? m.user ?? "someone";
    lines.push(`${who}: ${text}`);
  }
  if (lines.length === 0) return null;
  return {
    date,
    channel,
    text: `Slack #${channel} — ${date}\n${lines.join("\n")}`,
    ref: `slack:#${channel}:${date}`,
    messages: lines.length,
  };
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;

/** Import a Slack export directory into the comms ingestion path. */
export async function importSlackExport(dir: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const result: ImportResult = { connector: "slack", channels: 0, days: 0, messages: 0, docs: 0, skipped: 0, errors: 0 };
  if (!existsSync(dir)) throw new Error(`slack export not found: ${dir}`);

  let users = new Map<string, string>();
  const usersPath = join(dir, "users.json");
  if (existsSync(usersPath)) {
    try {
      users = buildUserMap(JSON.parse(readFileSync(usersPath, "utf8")));
    } catch (e) {
      log.warn("users.json parse failed", { err: (e as Error).message });
    }
  }

  const allow = opts.channels?.length ? new Set(opts.channels.map((c) => c.replace(/^#/, ""))) : null;

  for (const entry of readdirSync(dir)) {
    const channelDir = join(dir, entry);
    if (!statSync(channelDir).isDirectory()) continue;
    if (allow && !allow.has(entry)) continue;
    result.channels++;
    for (const file of readdirSync(channelDir)) {
      const m = DAY_FILE.exec(file);
      if (!m) continue;
      const date = m[1];
      if (opts.sinceDate && date < opts.sinceDate) continue;
      result.days++;
      try {
        const messages: SlackMessage[] = JSON.parse(readFileSync(join(channelDir, file), "utf8"));
        result.messages += messages.length;
        const doc = slackDayToDoc(entry, date, messages, users, opts);
        if (!doc) {
          result.skipped++;
          continue;
        }
        await enqueueDocument(doc.text, doc.date, provenanceFor("comms", doc.ref));
        result.docs++;
      } catch (e) {
        result.errors++;
        log.warn("slack day import failed", { channel: entry, file, err: (e as Error).message });
      }
    }
  }
  log.info("slack export imported", { result });
  return result;
}

export const slackConnector: Connector = {
  id: "slack",
  importFrom: importSlackExport,
};
