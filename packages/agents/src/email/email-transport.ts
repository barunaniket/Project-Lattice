/**
 * Email transport — how a composed email is delivered. Pluggable so the agent never changes:
 *   - draftOnlyTransport (default): builds a standard .eml the user opens in their mail client to
 *     review and send. NO sending, no credentials, no risk.
 *   - (future) smtpTransport: actually sends via SMTP using the same nodemailer lib.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import nodemailer from "nodemailer";

export interface EmailDraft {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string; // plain text
  attachments: { filename?: string; path: string }[];
  outPath: string; // where to write the .eml
}

export interface EmailDeliveryResult {
  ok: boolean;
  message: string;
  path?: string;
}

export interface EmailTransport {
  deliver(draft: EmailDraft): Promise<EmailDeliveryResult>;
}

/** Build a standard RFC822 .eml (with attachments) without sending. Open it to review + send. */
export const draftOnlyTransport: EmailTransport = {
  async deliver(draft: EmailDraft): Promise<EmailDeliveryResult> {
    // streamTransport + buffer: nodemailer assembles the full message but never opens a connection.
    const transporter = nodemailer.createTransport({ streamTransport: true, newline: "unix", buffer: true });
    const info = await transporter.sendMail({
      from: draft.from,
      to: draft.to.join(", "),
      cc: draft.cc?.join(", "),
      subject: draft.subject,
      text: draft.body,
      attachments: draft.attachments.map((a) => ({ filename: a.filename, path: a.path })),
    });

    const outPath = isAbsolute(draft.outPath) ? draft.outPath : resolve(draft.outPath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, info.message as Buffer); // buffer:true -> info.message is the full .eml
    return {
      ok: true,
      message: `Draft written to ${outPath} — open it in your mail client to review and send.`,
      path: outPath,
    };
  },
};
