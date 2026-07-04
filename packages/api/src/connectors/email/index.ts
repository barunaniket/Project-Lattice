/**
 * Email connector (file-first) — the email P0. Parses .eml files (RFC 822) or an mbox archive and
 * pushes each message as ONE comms document into the daily ingestion path (source_class 'comms',
 * the message's real Date, ref `email:<message-id>`). A live IMAP/OAuth mailbox sync is the later
 * step — the parse/import path built here is what it will feed.
 *
 * v1 parser scope (deliberate): common single-part text/plain, multipart (first text/plain part,
 * falling back to tag-stripped text/html), quoted-printable and base64 transfer encodings. Exotic
 * MIME trees degrade to "no usable body" (skipped + counted) — never to garbage in the brain.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { enqueueDocument, provenanceFor, createLogger } from "@lattice/core";
import type { Connector, ImportOptions, ImportResult } from "../types.js";

const log = createLogger("connector:email");

export interface ParsedEmail {
  from: string;
  to: string;
  subject: string;
  /** YYYY-MM-DD from the Date header, or undefined. */
  date?: string;
  messageId?: string;
  body: string;
}

function decodeBody(body: string, encoding: string, stripHtml: boolean): string {
  let text = body;
  const enc = encoding.toLowerCase();
  if (enc.includes("base64")) {
    try {
      text = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return "";
    }
  } else if (enc.includes("quoted-printable")) {
    // Decode to BYTES first, then UTF-8 — per-char decoding mangles multi-byte sequences (=E2=82=AC).
    const joined = body.replace(/=\r?\n/g, ""); // soft line breaks
    const bytes: number[] = [];
    for (let i = 0; i < joined.length; i++) {
      if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
        bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(joined.charCodeAt(i) & 0xff); // wire text is ASCII outside escapes
      }
    }
    text = Buffer.from(bytes).toString("utf8");
  }
  if (stripHtml) {
    text = text
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
  }
  return text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Header block -> map (folded continuation lines unfolded, names lowercased). */
function parseHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(i + 1).trim());
  }
  return headers;
}

/** From a multipart body, pull the best text part: text/plain preferred, tag-stripped text/html fallback. */
function extractPart(body: string, contentType: string): string {
  const boundaryMatch = /boundary="?([^";\s]+)"?/i.exec(contentType);
  if (!boundaryMatch) {
    return decodeBody(body, "", /text\/html/i.test(contentType));
  }
  const parts = body.split(new RegExp(`--${boundaryMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?\\r?\\n?`));
  let htmlFallback = "";
  for (const part of parts) {
    const sep = part.search(/\r?\n\r?\n/);
    if (sep === -1) continue;
    const partHeaders = parseHeaders(part.slice(0, sep));
    const partBody = part.slice(sep).trim();
    const type = partHeaders.get("content-type") ?? "text/plain";
    const enc = partHeaders.get("content-transfer-encoding") ?? "";
    if (/multipart\//i.test(type)) {
      const nested = extractPart(partBody, type); // one level of nesting (multipart/alternative inside mixed)
      if (nested) return nested;
    } else if (/text\/plain/i.test(type)) {
      const text = decodeBody(partBody, enc, false);
      if (text) return text;
    } else if (/text\/html/i.test(type) && !htmlFallback) {
      htmlFallback = decodeBody(partBody, enc, true);
    }
  }
  return htmlFallback;
}

/** PURE: one raw RFC-822 message -> parsed email (or null when no usable body). Unit-tested. */
export function parseEml(raw: string): ParsedEmail | null {
  const sep = raw.search(/\r?\n\r?\n/);
  if (sep === -1) return null;
  const headers = parseHeaders(raw.slice(0, sep));
  const contentType = headers.get("content-type") ?? "text/plain";
  const encoding = headers.get("content-transfer-encoding") ?? "";
  const body = /multipart\//i.test(contentType)
    ? extractPart(raw.slice(sep).trim(), contentType)
    : decodeBody(raw.slice(sep).trim(), encoding, /text\/html/i.test(contentType));
  if (!body || body.length < 20) return null;

  let date: string | undefined;
  const rawDate = headers.get("date");
  if (rawDate) {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) date = new Date(parsed).toISOString().slice(0, 10);
  }
  return {
    from: headers.get("from") ?? "unknown",
    to: headers.get("to") ?? "",
    subject: headers.get("subject") ?? "(no subject)",
    date,
    messageId: headers.get("message-id")?.replace(/[<>]/g, "") || undefined,
    body,
  };
}

/** PURE: split an mbox archive into raw messages (the classic "From " separator lines). */
export function splitMbox(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  const messages: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^From .+/.test(line) && current.length > 0) {
      messages.push(current.join("\n"));
      current = [];
      continue;
    }
    if (/^From .+/.test(line) && current.length === 0) continue; // leading separator
    current.push(line.replace(/^>From /, "From ")); // un-escape mbox quoting
  }
  if (current.length > 0) messages.push(current.join("\n"));
  return messages.filter((m) => m.trim().length > 0);
}

/** PURE: parsed email -> the comms document text + ref. */
export function emailToDoc(mail: ParsedEmail): { text: string; ref: string; date?: string } {
  const ref = `email:${mail.messageId ?? `${mail.subject}:${mail.date ?? "undated"}`}`.slice(0, 200);
  const text =
    `Email — ${mail.subject}\nFrom: ${mail.from}${mail.to ? `\nTo: ${mail.to}` : ""}${mail.date ? `\nDate: ${mail.date}` : ""}\n\n${mail.body}`;
  return { text, ref, date: mail.date };
}

/** Import a directory of .eml files, a single .eml, or an .mbox archive into the comms path. */
export async function importEmailExport(path: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const result: ImportResult = { connector: "email", channels: 0, days: 0, messages: 0, docs: 0, skipped: 0, errors: 0 };
  if (!existsSync(path)) throw new Error(`email export not found: ${path}`);

  const rawMessages: string[] = [];
  const stat = statSync(path);
  if (stat.isDirectory()) {
    result.channels = 1;
    for (const entry of readdirSync(path)) {
      if (!/\.eml$/i.test(entry)) continue;
      try {
        rawMessages.push(readFileSync(join(path, entry), "utf8"));
      } catch {
        result.errors++;
      }
    }
  } else if (/\.mbox$/i.test(path)) {
    result.channels = 1;
    rawMessages.push(...splitMbox(readFileSync(path, "utf8")));
  } else {
    result.channels = 1;
    rawMessages.push(readFileSync(path, "utf8"));
  }
  result.messages = rawMessages.length;

  for (const raw of rawMessages) {
    try {
      const mail = parseEml(raw);
      if (!mail) {
        result.skipped++;
        continue;
      }
      if (opts.sinceDate && mail.date && mail.date < opts.sinceDate) {
        result.skipped++;
        continue;
      }
      const doc = emailToDoc(mail);
      await enqueueDocument(doc.text, doc.date, provenanceFor("comms", doc.ref));
      result.docs++;
      result.days++;
    } catch (e) {
      result.errors++;
      log.warn("email import failed for a message", { err: (e as Error).message });
    }
  }
  log.info("email export imported", { result });
  return result;
}

export const emailConnector: Connector = {
  id: "email",
  importFrom: importEmailExport,
};
