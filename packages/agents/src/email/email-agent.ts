/**
 * Email agent — drafts a professional email from a request + brain knowledge (subject, body), with
 * optional attachments, for the user to review and send. Composes CONTENT (not code) and delivers via
 * a pluggable EmailTransport (default: draft-only .eml; no sending).
 */

import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { retrieve } from "@lattice/core";
import { Agent, AgentContext, AgentResult } from "../runtime/agent.js";
import { complete } from "../runtime/llm.js";
import { loadSkill, formatKnowledge, formatRecall } from "../runtime/knowledge.js";
import { withMemory } from "../runtime/agent-memory.js";
import { EmailTransport, draftOnlyTransport } from "./email-transport.js";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skill");
const DEFAULT_FROM = process.env.LATTICE_EMAIL_FROM || "Project Lattice <lattice@localhost>";

/** Parse the model's "Subject: ...\n\n<body>" output. */
function parseSubjectBody(raw: string): { subject: string; body: string } {
  const text = raw.trim();
  const m = text.match(/^subject:\s*(.+?)\r?\n([\s\S]*)$/i);
  if (m) return { subject: m[1].trim(), body: m[2].trim() };
  return { subject: "(no subject)", body: text };
}

export function createEmailAgent(transport: EmailTransport = draftOnlyTransport): Agent {
  return withMemory({
    name: "email",
    description: "Drafts an email (subject, body, attachments) from a request + the company brain's knowledge, for you to review and send.",

    async run(ctx: AgentContext): Promise<AgentResult> {
      const skill = loadSkill(SKILL_DIR);
      const knowledge = await retrieve(ctx.knowledgeQuery ?? ctx.request);

      const system =
        "You write a single professional email. Follow the EMAIL SKILL exactly. Use ONLY facts present " +
        "in the provided brain knowledge; never invent recipients, names, numbers, or relationships.\n\n" +
        "=== EMAIL SKILL ===\n" +
        skill;
      const attachNote = ctx.attachments?.length
        ? `\n\nATTACHMENTS (already attached to the email — reference them naturally in the body): ${ctx.attachments.map((p) => basename(p)).join(", ")}`
        : "";
      const recall = formatRecall(ctx.recall);
      const user =
        `REQUEST:\n${ctx.request}${attachNote}\n\n=== KNOWLEDGE FROM THE COMPANY BRAIN ===\n${formatKnowledge(knowledge)}` +
        (recall ? `\n\n${recall}` : "");

      const raw = await complete(system, user, { temperature: 0.3, maxTokens: 2048 });
      const { subject, body } = parseSubjectBody(raw);
      if (!body) return { ok: false, message: "LLM returned no email body." };

      const draft = {
        from: DEFAULT_FROM,
        to: ctx.to ?? [],
        subject,
        body,
        attachments: (ctx.attachments ?? []).map((p) => ({ path: p, filename: basename(p) })),
        outPath: ctx.outPath ?? "agent-output/draft.eml",
      };
      const res = await transport.deliver(draft);

      return {
        ok: res.ok,
        message: res.message,
        artifactPath: res.path,
        data: {
          subject,
          to: draft.to,
          attachments: draft.attachments.map((a) => a.filename),
          usedGraph: knowledge.usedGraph,
          passages: knowledge.passages.length,
          bodyPreview: body.slice(0, 240),
        },
      };
    },
  });
}
