/**
 * Skill execution (north-star MVP) — "how do I do X here?".
 *
 * This is what makes a skill EXECUTABLE rather than just readable: it finds the confirmed procedure that
 * matches the situation and RESOLVES its steps against the live fact graph — turning "loop in the account
 * manager" into the actual person, right now. If a needed fact is missing or low-confidence, it tells the
 * user to confirm with a human rather than guessing (confident-execution-or-defer). Runs on the judge lane.
 */

import { listProcedures } from "./procedure.js";
import { retrieve, type RetrievalResult } from "../rag/retrieve.js";
import { chatComplete } from "../llm.js";
import { calibratedConfidence, conformalThresholdFor } from "../calibration.js";

export interface HowToResult {
  found: boolean;
  answer: string;
  procedures: string[];
  /** Confirmed procedures held back because their calibrated confidence was below the conformal gate. */
  deferred?: string[];
  /** The conformal act-vs-defer threshold that was applied. */
  actThreshold?: number;
}

const SYSTEM =
  "You are the company's operating-procedure assistant. Given a SITUATION, the CONFIRMED PROCEDURES, and " +
  "current FACTS from the company knowledge graph, explain step-by-step HOW TO handle it HERE. RESOLVE any " +
  "role reference ('the account manager', 'the owner', 'the on-call') to the actual person/system named in " +
  "the FACTS. If NO procedure matches the situation, say so plainly. If a fact you need is missing or looks " +
  "low-confidence, tell the user to CONFIRM it with a human rather than guessing. Never use a retired fact. " +
  "Be concise.";

function factsBlock(r: RetrievalResult): string {
  const passages = r.passages
    .map((p, i) => `[${i + 1}] (${p.sourceClass ?? "?"}${p.confidence != null ? ` ~${Math.round(p.confidence * 100)}%` : ""}) ${p.text}`)
    .join("\n");
  const rels = r.context.relationships
    .map((x) => `- ${x.source} -[${x.type}]-> ${x.target}${x.active ? "" : " (RETIRED)"}`)
    .join("\n");
  return `PASSAGES:\n${passages || "(none)"}\n\nRELATIONSHIPS:\n${rels || "(none)"}`;
}

/** Answer "how do I do X here?" by matching a confirmed procedure and resolving it against the graph. */
export async function answerHowTo(question: string): Promise<HowToResult> {
  const all = await listProcedures("confirmed");
  if (all.length === 0) {
    return { found: false, answer: "No confirmed procedure covers that yet — mine and confirm one first.", procedures: [] };
  }

  // Confident-execution-or-defer: only ACT on procedures whose CALIBRATED confidence clears the conformal
  // threshold (the cutoff whose empirical error <= target). Below it, defer to a human rather than guess.
  const actThreshold = conformalThresholdFor();
  const procs = all.filter((p) => calibratedConfidence(p.confidence) >= actThreshold);
  const deferred = all.filter((p) => calibratedConfidence(p.confidence) < actThreshold).map((p) => p.name);
  if (procs.length === 0) {
    return {
      found: false,
      answer:
        `A matching procedure exists, but its confidence is below the action threshold ` +
        `(${actThreshold.toFixed(2)}). Confirm with a human before acting: ${deferred.join(", ")}.`,
      procedures: all.map((p) => p.name),
      deferred,
      actThreshold,
    };
  }

  const procList = procs
    .map((p) => `- ${p.name}: WHEN ${p.trigger} -> ${p.steps.join("; ")}${p.escalation ? ` -> ESCALATE: ${p.escalation}` : ""}`)
    .join("\n");
  const ctx = await retrieve(question, 5);

  const answer = await chatComplete(
    SYSTEM,
    `SITUATION: ${question}\n\nCONFIRMED PROCEDURES:\n${procList}\n\nCURRENT FACTS (knowledge graph):\n${factsBlock(ctx)}`,
    { temperature: 0.2, maxTokens: 400 }
  );

  return {
    found: true,
    answer: answer || "(could not generate an answer)",
    procedures: procs.map((p) => p.name),
    deferred: deferred.length ? deferred : undefined,
    actThreshold,
  };
}
