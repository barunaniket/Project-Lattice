/**
 * LLM + embedding helpers with shared retry/timeout/backoff.
 *
 * Wraps the existing NVIDIA-pointed OpenAI client (exported from extractor.ts) so every
 * network call in the daemon goes through one resilient path. Provides:
 *   - embed(text)            -> number[]  (for the dedup pre-filter)
 *   - cosineSimilarity(a, b) -> number
 *   - judgeDuplicate(a, b)   -> boolean   (the MATCH/DISTINCT semantic check)
 */

import OpenAI from "openai";
import { openai } from "./extractor.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";
import { sleep, throttle, isRateLimit } from "./throttle.js";

const log = createLogger("llm");

// Separate client for the judge lane (dedup/supersession/redundancy). Points at config.judgeBaseUrl
// so these high-volume calls can run on a local/cheap endpoint (e.g. Ollama) instead of the
// rate-limited extraction provider. Embeddings stay on the main `openai` client.
const judgeClient = new OpenAI({
  baseURL: config.judgeBaseUrl,
  apiKey: config.judgeApiKey || process.env.NVIDIA_API_KEY || "not-needed",
});

/**
 * Run an async op with bounded retries, exponential backoff, and a hard per-attempt timeout.
 * Deterministic backoff (no jitter) keeps it test-friendly.
 */
export async function withRetry<T>(label: string, op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
    try {
      await throttle();
      return await withTimeout(op(), config.llmTimeoutMs, label);
    } catch (err) {
      lastErr = err;
      if (attempt < config.llmMaxRetries) {
        // Rate-limit errors get extra backoff so we stop hammering a throttled endpoint.
        const delay = config.llmBackoffBaseMs * 2 ** attempt * (isRateLimit(err) ? 3 : 1);
        log.warn("llm call failed, retrying", { label, attempt, delay, err: (err as Error).message });
        await sleep(delay);
      }
    }
  }
  log.error("llm call exhausted retries", { label, err: lastErr });
  throw lastErr;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * Embed a single string into a dense vector. NVIDIA NeMo Retriever embedders are ASYMMETRIC:
 * documents must be embedded as "passage" and search queries as "query", or relevance collapses.
 * Defaults to "passage" (documents/labels); the retriever passes "query" for the search side.
 */
export async function embed(text: string, inputType: "passage" | "query" = "passage"): Promise<number[]> {
  const res = await withRetry("embed", () =>
    openai.embeddings.create({
      model: config.embeddingModel,
      input: text,
      // @ts-expect-error - NVIDIA-specific extension not in the base OpenAI types.
      input_type: inputType,
    })
  );
  return res.data[0].embedding as number[];
}

/** Cosine similarity between two equal-length vectors. Returns 0 for degenerate input. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Ask the judge model whether two labels denote the same concept.
 * Returns true only on an unambiguous MATCH; anything else (incl. errors after retries)
 * is treated as DISTINCT so the healer fails safe (never merges on uncertainty).
 */
export async function judgeDuplicate(labelA: string, labelB: string): Promise<boolean> {
  const res = await withRetry("judgeDuplicate", () =>
    judgeClient.chat.completions.create({
      model: config.judgeModel,
      messages: [
        {
          role: "system",
          content:
            "You are the structural consistency auditor for Project Lattice's memory graph. " +
            "Determine if two textual descriptions represent the EXACT same systemic condition, " +
            "component, or policy rule despite phrasing differences. Respond with EXACTLY 'MATCH' " +
            "or 'DISTINCT'. No other text.",
        },
        {
          role: "user",
          content: `Do these two entities represent the same system concept?\n1. "${labelA}"\n2. "${labelB}"`,
        },
      ],
      temperature: 0.1,
      stream: false,
    })
  );

  const decision = res.choices[0]?.message?.content?.trim().toUpperCase() ?? "";
  // Require a clean MATCH and absence of DISTINCT to avoid false positives like "DISTINCT MATCHES".
  return decision.includes("MATCH") && !decision.includes("DISTINCT");
}

export interface SupersessionContext {
  sourceLabel: string;
  type: string;
  olderTargetLabel: string;
  olderDesc: string | null;
  olderDate: string | null;
  newerTargetLabel: string;
  newerDesc: string | null;
  newerDate: string | null;
}

/**
 * Decide whether a newer relation REPLACES an older one (so the older is no longer true), vs
 * the two simply coexisting. This is the gate that stops the timeline healer from falsely
 * retiring multi-valued relations (e.g. a gateway can trigger BOTH logs AND a token).
 * Returns true only on an explicit SUPERSEDES; anything else (incl. errors) -> false (no retire).
 */
export async function judgeSupersession(ctx: SupersessionContext): Promise<boolean> {
  const res = await withRetry("judgeSupersession", () =>
    judgeClient.chat.completions.create({
      model: config.judgeModel,
      messages: [
        {
          role: "system",
          content:
            "You audit a knowledge graph's timeline. A single entity normally has MANY " +
            "simultaneous, independent relationships, so two relations from the same source are " +
            "usually BOTH still true. Only answer SUPERSEDES when the newer relation genuinely " +
            "REPLACES/CONTRADICTS the older one — e.g. a reroute ('to X instead of Y'), a policy " +
            "override, or a changed owner — making the older relation no longer hold. If both can " +
            "be true at once, answer COEXISTS. Respond with EXACTLY 'SUPERSEDES' or 'COEXISTS'.",
        },
        {
          role: "user",
          content:
            `Source: "${ctx.sourceLabel}"  (relation type: ${ctx.type})\n` +
            `OLDER (${ctx.olderDate}): -> "${ctx.olderTargetLabel}"  // ${ctx.olderDesc ?? ""}\n` +
            `NEWER (${ctx.newerDate}): -> "${ctx.newerTargetLabel}"  // ${ctx.newerDesc ?? ""}\n` +
            `Does the NEWER relation supersede the OLDER one?`,
        },
      ],
      temperature: 0.1,
      stream: false,
    })
  );
  const decision = res.choices[0]?.message?.content?.trim().toUpperCase() ?? "";
  return decision.includes("SUPERSEDES") && !decision.includes("COEXIST");
}

/**
 * Cheap YES/NO gate: does this text contain a durable fact worth adding to the brain? Runs on the
 * judge lane (free on Ollama). Returns false on anything but a clear YES (fail toward not-studying).
 */
export async function judgeImportance(text: string): Promise<boolean> {
  const snippet = text.length > 1500 ? text.slice(0, 1500) : text;
  const res = await withRetry("judgeImportance", () =>
    judgeClient.chat.completions.create({
      model: config.judgeModel,
      messages: [
        {
          role: "system",
          content:
            "You are a memory gatekeeper for a company knowledge graph. Decide if a message " +
            "contains a DURABLE fact worth remembering long-term: a decision, ownership, a policy, " +
            "a system relationship, a deadline, or an access/config change. Casual chatter, " +
            "greetings, jokes, and acknowledgements are NOT durable. Respond with EXACTLY 'YES' or 'NO'.",
        },
        { role: "user", content: snippet },
      ],
      temperature: 0.1,
      stream: false,
    })
  );
  const decision = res.choices[0]?.message?.content?.trim().toUpperCase() ?? "";
  return decision.includes("YES") && !decision.includes("NO");
}

export interface RedundancyContext {
  sourceLabel: string;
  targetLabel: string;
  typeA: string;
  descA: string | null;
  typeB: string;
  descB: string | null;
}

/**
 * Decide whether two DIFFERENT-typed relations between the same ordered pair express the same
 * underlying fact (redundant) or distinct facts. Used to collapse accidental parallel edges
 * (e.g. RESPONSIBLE_FOR vs TRIGGERS for "gateway issues token") without destroying genuinely
 * distinct relations (e.g. DEPENDS_ON vs TRIGGERS). Returns true only on a clean REDUNDANT.
 */
export async function judgeRedundantRelation(ctx: RedundancyContext): Promise<boolean> {
  const res = await withRetry("judgeRedundantRelation", () =>
    judgeClient.chat.completions.create({
      model: config.judgeModel,
      messages: [
        {
          role: "system",
          content:
            "You audit a knowledge graph. Two relationships of DIFFERENT types connect the same " +
            "source to the same target. Decide if they express THE SAME underlying fact (one is " +
            "a redundant rephrasing of the other) or TWO genuinely distinct facts that can both " +
            "be true. Be conservative: only answer REDUNDANT if they truly mean the same thing. " +
            "Respond with EXACTLY 'REDUNDANT' or 'DISTINCT'.",
        },
        {
          role: "user",
          content:
            `Source: "${ctx.sourceLabel}"  ->  Target: "${ctx.targetLabel}"\n` +
            `Relation A [${ctx.typeA}]: ${ctx.descA ?? ""}\n` +
            `Relation B [${ctx.typeB}]: ${ctx.descB ?? ""}\n` +
            `Are A and B redundant (same fact)?`,
        },
      ],
      temperature: 0.1,
      stream: false,
    })
  );
  const decision = res.choices[0]?.message?.content?.trim().toUpperCase() ?? "";
  return decision.includes("REDUNDANT") && !decision.includes("DISTINCT");
}
