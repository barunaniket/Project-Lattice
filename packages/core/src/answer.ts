/**
 * The answer layer — "ask the brain, get an answer."
 *
 * This is the missing half of the loop: the rest of the system stores, heals, and RETRIEVES; this turns
 * retrieved knowledge into a written, CITED, CONFIDENCE-SCORED answer. It reuses everything already
 * built — query routing (local/global), multi-hop retrieval, provenance, per-fact confidence, and
 * community summaries — and synthesizes on the JUDGE lane (off the rate-limited extraction lane).
 *
 * Grounding is strict: the model may use only the supplied sources/facts, must cite them as [n], must
 * never use facts marked retired, and must say so when the material doesn't answer the question.
 */

import { retrieve } from "./rag/retrieve.js";
import { routeQuery, retrieveGlobal, type QueryMode } from "./sensemaking.js";
import { chatComplete } from "./llm.js";
import { confidenceLabel } from "./confidence.js";
import { config } from "./config.js";
import { getHealsForEdge } from "./heal-audit.js";
import { ensureVisibilityCache, maxConfiguredRole, roleRank, type Role } from "./access.js";
import { findUngroundedTerms } from "./answer-grounding.js";

export interface Citation {
  n: number;
  kind: "passage" | "community";
  sourceClass?: string;
  sourceRef?: string;
  docId?: string;
  confidence?: number;
  snippet: string;
}

/** One fact's contribution to an answer, with the heal reasoning behind it if it was inferred/retired. */
export interface ExplainFact {
  fact: string;
  status: "active" | "inferred" | "retired";
  confidence: number;
  /** The judge's argument trace from the heal that created/retired this edge, if any. */
  reasoning?: { kind: string; verdict: boolean; confidence: number; reasoning: string; alternatives: string[] } | null;
}

/** The reasoning chain behind an answer (only populated when explain=true). */
export interface ExplainTrace {
  mode: QueryMode;
  /** Point-in-time the graph was read at, if a temporal query (YYYY-MM-DD). */
  at?: string | null;
  /** Seed entities the multi-hop retrieval expanded from. */
  seeds: string[];
  passagesUsed: number;
  facts: ExplainFact[];
}

export interface Answer {
  question: string;
  mode: QueryMode;
  answer: string;
  confidence: number;
  confidenceLabel: "high" | "medium" | "low";
  citations: Citation[];
  usedGraph: boolean;
  /**
   * Name-like terms the deterministic grounding guard found in the answer that appear in NO source,
   * graph fact, or the question — a hallucination signal. Present (and non-empty) only when the guard
   * fired; its presence means `confidence` was already dampened. Absent = nothing suspect was found.
   */
  ungrounded?: string[];
  /** Present only when the caller asked for explain=true. */
  explain?: ExplainTrace;
}

/**
 * Blend a set of evidence items into one 0..1 confidence: a relevance-weighted mean of each item's
 * confidence (retrieval score is the weight, so more-relevant evidence counts more). Returns 0 when
 * there's nothing with a confidence — which the caller treats as "not enough information".
 */
export function aggregateConfidence(items: Array<{ score?: number; confidence?: number | null }>): number {
  const valid = items.filter((i) => i.confidence != null);
  if (valid.length === 0) return 0;
  let wsum = 0;
  let csum = 0;
  for (const it of valid) {
    const w = it.score != null && it.score > 0 ? it.score : 1;
    wsum += w;
    csum += w * (it.confidence as number);
  }
  // Clamp BOTH ends: global-mode evidence uses Qdrant cosine scores as confidences, which can be
  // negative on a weak match — without the lower bound Answer.confidence could go below 0 (contract: 0..1).
  return wsum > 0 ? Math.max(0, Math.min(1, csum / wsum)) : 0;
}

function refusal(question: string, mode: QueryMode): Answer {
  return {
    question,
    mode,
    answer: "I don't have enough information in the company brain to answer that.",
    confidence: 0,
    confidenceLabel: "low",
    citations: [],
    usedGraph: false,
  };
}

const SYSTEM_LOCAL =
  "You are the company brain. Answer the QUESTION using ONLY the SOURCES and KNOWN FACTS provided.\n" +
  "GROUNDING RULES (critical — a confidently wrong detail is worse than admitting you don't know):\n" +
  "- Do NOT introduce any name, surname, full name, number, date, title, team, or attribute that does " +
  "not appear verbatim in the SOURCES or KNOWN FACTS. If a person or thing is named only partially " +
  "(e.g. a first name with no surname), use exactly that — never complete, guess, or invent the rest.\n" +
  "- Every person, system, and entity you name must appear in the provided material. If a detail is " +
  "not there, omit it — never fill it in from general knowledge or plausible assumption.\n" +
  "- Prefer the exact wording from the material for names and identifiers.\n" +
  "Cite the sources you use inline as [n]. Use only CURRENT facts — never use a fact marked retired. " +
  "Some facts are marked [INFERRED] — these are the brain's own derivations, NOT directly stated; you " +
  "may use them but must make clear they are inferred (e.g. 'this appears to follow…'), and defer to a " +
  "stated fact whenever it conflicts with an inferred one. " +
  "If the provided material does not answer the question, say you don't have that information. " +
  "Be concise (2-4 sentences).";

const SYSTEM_GLOBAL =
  "You are the company brain. Answer this high-level QUESTION using ONLY the THEME SUMMARIES provided. " +
  "Do NOT introduce any name, number, or specific that is not present in the THEME SUMMARIES — if a " +
  "detail is not there, leave it out rather than guess. " +
  "Cite the themes you use inline as [n]. If they don't cover the question, say so. Be concise.";

/**
 * Run the deterministic grounding guard over a synthesized answer. When it finds name-like terms that
 * are absent from everything the model was given, it dampens the confidence and returns the suspect
 * terms; otherwise it returns the confidence untouched. A SIGNAL only — it never rewrites the answer.
 */
function applyGroundingGuard(
  answer: string,
  confidence: number,
  grounding: string
): { confidence: number; ungrounded?: string[] } {
  if (!config.answerGroundingGuard) return { confidence };
  const ungrounded = findUngroundedTerms(answer, grounding);
  if (ungrounded.length === 0) return { confidence };
  return { confidence: confidence * config.answerUngroundedPenalty, ungrounded };
}

async function answerLocal(
  question: string,
  mode: QueryMode,
  k: number,
  opts: { explain?: boolean; at?: string; viewer?: Role } = {}
): Promise<Answer> {
  const r = await retrieve(question, k, { at: opts.at, viewer: opts.viewer });
  if (r.passages.length === 0 && r.context.entities.length === 0) return refusal(question, mode);

  const citations: Citation[] = r.passages.map((p, i) => ({
    n: i + 1,
    kind: "passage",
    sourceClass: p.sourceClass,
    sourceRef: p.sourceRef,
    docId: p.docId,
    confidence: p.confidence,
    snippet: p.text.slice(0, 200),
  }));

  const sourcesBlock =
    r.passages.map((p, i) => `[${i + 1}] (${p.sourceClass ?? "?"} · ${p.sourceRef ?? p.docId}) ${p.text}`).join("\n\n") ||
    "(no passages)";
  const factsBlock =
    r.context.relationships
      .map((rel) => {
        const retired = rel.active ? "" : " (RETIRED — no longer true)";
        const derived = rel.inferred
          ? ` [INFERRED${rel.inferenceType ? ` via ${rel.inferenceType}` : ""} — derived, not stated]`
          : "";
        return `- ${rel.source} -[${rel.type}]-> ${rel.target}${retired}${derived}`;
      })
      .join("\n") || "(no graph facts)";

  const answer = await chatComplete(
    SYSTEM_LOCAL,
    `QUESTION: ${question}\n\nSOURCES:\n${sourcesBlock}\n\nKNOWN FACTS (knowledge graph):\n${factsBlock}`,
    { temperature: 0.2, maxTokens: 400 }
  );

  // Confidence from the cited evidence (relevance-weighted); fall back to graph-entity confidence.
  const evidence = r.passages.length
    ? r.passages.map((p) => ({ score: p.score, confidence: p.confidence }))
    : r.context.entities.map((e) => ({ confidence: e.confidence }));
  const rawConfidence = aggregateConfidence(evidence);

  // Deterministic grounding guard: penalize (and surface) any name the model invented that isn't in
  // the sources, the graph facts, or the question — off the LLM lane, so it costs nothing at scale.
  const finalAnswer = answer || "(the brain could not generate an answer from the retrieved material)";
  const guard = applyGroundingGuard(finalAnswer, rawConfidence, `${question}\n${sourcesBlock}\n${factsBlock}`);

  const explain = opts.explain ? await buildExplainTrace(mode, r, opts.at ?? null) : undefined;

  return {
    question,
    mode,
    answer: finalAnswer,
    confidence: guard.confidence,
    confidenceLabel: confidenceLabel(guard.confidence),
    citations,
    usedGraph: r.usedGraph,
    ungrounded: guard.ungrounded,
    explain,
  };
}

/**
 * Build the reasoning chain behind a local answer: which facts were used, their status, and — for
 * inferred or retired edges — the judge's argument trace from the heal that produced them. Best-effort
 * (a missing heal just yields a null reasoning); never throws into the answer path.
 */
async function buildExplainTrace(
  mode: QueryMode,
  r: Awaited<ReturnType<typeof retrieve>>,
  at: string | null
): Promise<ExplainTrace> {
  const facts: ExplainFact[] = await Promise.all(
    r.context.relationships.map(async (rel) => {
      const status: ExplainFact["status"] = rel.inferred ? "inferred" : rel.active ? "active" : "retired";
      let reasoning: ExplainFact["reasoning"] = null;
      if (rel.inferred || !rel.active) {
        try {
          const heals = await getHealsForEdge(rel.source, rel.type, rel.target, 1);
          const h = heals[0];
          if (h?.reasoning) {
            reasoning = {
              kind: h.kind,
              verdict: h.reasoning.verdict,
              confidence: h.reasoning.confidence,
              reasoning: h.reasoning.reasoning,
              alternatives: h.reasoning.alternatives,
            };
          }
        } catch {
          /* explain is best-effort */
        }
      }
      return { fact: `${rel.source} -[${rel.type}]-> ${rel.target}`, status, confidence: rel.confidence, reasoning };
    })
  );
  return {
    mode,
    at,
    seeds: r.context.entities.filter((e) => e.hops === 0).map((e) => e.id),
    passagesUsed: r.passages.length,
    facts,
  };
}

async function answerGlobal(question: string, k: number): Promise<Answer> {
  const comms = await retrieveGlobal(question, k);
  if (comms.length === 0) return refusal(question, "global");

  const citations: Citation[] = comms.map((c, i) => ({
    n: i + 1,
    kind: "community",
    confidence: c.score,
    snippet: c.summary.slice(0, 200),
  }));
  const block = comms.map((c, i) => `[${i + 1}] (theme, ${c.size} entities) ${c.summary}`).join("\n\n");

  const answer = await chatComplete(SYSTEM_GLOBAL, `QUESTION: ${question}\n\nTHEME SUMMARIES:\n${block}`, {
    temperature: 0.2,
    maxTokens: 400,
  });

  // Community summaries are derived; use the retrieval score as a confidence proxy.
  const rawConfidence = aggregateConfidence(comms.map((c) => ({ score: c.score, confidence: c.score })));

  const finalAnswer = answer || "(the brain could not generate an answer from the theme summaries)";
  const guard = applyGroundingGuard(finalAnswer, rawConfidence, `${question}\n${block}`);

  return {
    question,
    mode: "global",
    answer: finalAnswer,
    confidence: guard.confidence,
    confidenceLabel: confidenceLabel(guard.confidence),
    citations,
    usedGraph: true,
    ungrounded: guard.ungrounded,
  };
}

/**
 * Ask the brain a question and get a grounded, cited, confidence-scored answer. Routes the question
 * (override with opts.mode) and synthesizes from the appropriate retrieval strategy.
 */
export async function answerQuestion(
  question: string,
  opts: { mode?: QueryMode; k?: number; explain?: boolean; at?: string; viewer?: Role } = {}
): Promise<Answer> {
  const q = question.trim();
  if (!q) return refusal(question, "local");
  const k = opts.k ?? config.retrieveTopK;
  const mode = opts.mode ?? (await routeQuery(q));
  if (mode === "global" && opts.viewer) {
    // Community summaries blend facts from EVERY source class with no per-member provenance, so
    // they can't be fact-filtered. Coarse gate (per the access design review): global mode requires
    // the highest role any visibility rule demands. No rules configured -> open as before.
    await ensureVisibilityCache();
    if (roleRank(opts.viewer) < roleRank(maxConfiguredRole())) {
      return {
        ...refusal(q, "global"),
        answer:
          "Global theme summaries are restricted for your access level (they blend facts across all sources). " +
          "Ask a specific question instead — fact-level access rules will apply.",
      };
    }
  }
  return mode === "global"
    ? answerGlobal(q, k)
    : answerLocal(q, mode, k, { explain: opts.explain, at: opts.at, viewer: opts.viewer });
}
