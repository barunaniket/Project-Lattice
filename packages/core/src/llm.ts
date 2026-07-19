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
import { config, type JudgeProviderSpec } from "./config.js";
import { createLogger } from "./logger.js";
import { sleep, throttle, throttleKey, isRateLimit, withTimeout } from "./throttle.js";
import {
  laneFor,
  recordLaneCall,
  recordLaneTokens,
  recordJudgeProviderCall,
  recordJudgeProviderEmpty,
  judgeProviderConsecutiveFailures,
  lastJudgeServedInfo,
} from "./llm-telemetry.js";

const log = createLogger("llm");

// Separate client for the judge lane (dedup/supersession/redundancy). Points at config.judgeBaseUrl
// so these high-volume calls can run on a local/cheap endpoint (e.g. Ollama) instead of the
// rate-limited extraction provider.
const judgeClient = new OpenAI({
  baseURL: config.judgeBaseUrl,
  apiKey: config.judgeApiKey || process.env.NVIDIA_API_KEY || "not-needed",
});

// --- Judge-lane failover chain (Rudolfo §4.5). An ordered list of providers, each its own client +
// pacing. UNSET LATTICE_JUDGE_PROVIDERS ⇒ a single provider that reuses judgeClient — byte-identical to
// today. Keys are read from apiKeyEnv here (never stored on config), so /config can't leak them. ---
// Minimal structural client shape so tests can inject a fake (a real OpenAI client satisfies it).
interface JudgeClient {
  chat: { completions: { create: (params: any) => Promise<any> } };
}
export interface ResolvedJudgeProvider {
  name: string;
  model: string;
  minIntervalMs: number;
  thinking?: boolean;
  maxTokens?: number;
  client: JudgeClient;
}

/**
 * F2: a configured provider whose `apiKeyEnv` names an UNSET/empty env var used to be silently defaulted
 * to "not-needed" — a chain shorter/weaker than the operator declared, surfacing only as a runtime
 * degraded alert. Fail LOUD at build (surfaced at startup by `assertJudgeChainValid`) naming the provider
 * + the var. Local Ollama needs no real key — set a dummy value (documented in the README).
 */
/** Resolve configured provider specs into clients (F2's fail-loud lives here). Exported for tests. */
export function resolveJudgeProviders(specs: JudgeProviderSpec[]): ResolvedJudgeProvider[] {
  return specs.map((s) => {
    const key = process.env[s.apiKeyEnv];
    if (!key || !key.trim()) {
      throw new Error(
        `LATTICE_JUDGE_PROVIDERS: provider '${s.name}' names apiKeyEnv '${s.apiKeyEnv}', but that env var is ` +
          `unset/empty. Set it before starting the daemon (a dummy value is fine for a local Ollama endpoint).`
      );
    }
    return {
      name: s.name,
      model: s.model,
      minIntervalMs: s.minIntervalMs ?? config.judgeMinIntervalMs,
      thinking: s.thinking,
      maxTokens: s.maxTokens,
      // maxRetries: 0 — runJudgeFailover owns retry + failover; the SDK's hidden retries would muddy it
      // (same reasoning as the extraction clients). Key read from the env NAME, never persisted.
      client: new OpenAI({ baseURL: s.baseUrl, apiKey: key, timeout: config.llmTimeoutMs, maxRetries: 0 }),
    };
  });
}

function buildJudgeProviders(): ResolvedJudgeProvider[] {
  const specs = config.judgeProviders;
  if (specs.length === 0) {
    // Default: exactly today's single judge client (same base URL, model, key resolution, pacing).
    return [{ name: "default", model: config.judgeModel, minIntervalMs: config.judgeMinIntervalMs, client: judgeClient }];
  }
  return resolveJudgeProviders(specs);
}

/**
 * F1: the usable completion text. Reasoning models (minimax-m3:cloud via Ollama's OpenAI-compat endpoint,
 * measured) return `message.content: ""` under load with the actual text — verdict JSON included — in
 * `message.reasoning` / `reasoning_content`. Prefer content; fall back to the reasoning field so a real
 * verdict is recovered instead of being lost to a fail-safe. Only ever RECOVERS a verdict, never invents.
 */
export function completionText(res: any): string {
  const msg = res?.choices?.[0]?.message ?? {};
  const content = typeof msg.content === "string" ? msg.content.trim() : "";
  if (content) return content;
  const reasoning =
    typeof msg.reasoning === "string" ? msg.reasoning : typeof msg.reasoning_content === "string" ? msg.reasoning_content : "";
  return (reasoning ?? "").trim();
}

/** A 200-OK completion with no usable text (after the reasoning fallback) — retried far LESS than a
 *  transport error, since retrying the same provider rarely helps and burns quota (F1 retry economics). */
class EmptyCompletionError extends Error {}

/** Validate the configured judge chain (triggers F2's fail-loud). Called at daemon startup so a
 *  misconfigured provider crashes the boot with a clear error, not a silent degraded chain at runtime. */
export function assertJudgeChainValid(): void {
  judgeProviders();
}

let _judgeProviders: ResolvedJudgeProvider[] | null = null;
function judgeProviders(): ResolvedJudgeProvider[] {
  return (_judgeProviders ??= buildJudgeProviders());
}

/** Ordered provider names (primary first) — for /metrics + the degraded-chain alert. */
export function judgeProviderNames(): string[] {
  return judgeProviders().map((p) => p.name);
}

/** The reasoning-off kwarg for a provider (kimi-style `chat_template_kwargs.thinking=false`), or none. */
function thinkingKwargs(p: ResolvedJudgeProvider): Record<string, unknown> {
  return p.thinking === false ? { chat_template_kwargs: { thinking: false } } : {};
}

/** Test hook: inject fake providers (or null to rebuild from config). Not for production use. */
export function __setJudgeProvidersForTest(providers: ResolvedJudgeProvider[] | null): void {
  _judgeProviders = providers;
}

// Per-provider embedding defaults so LATTICE_EMBEDDING_PROVIDER alone is enough; explicit
// LATTICE_EMBEDDING_* env vars override these.
const EMBED_PRESETS: Record<string, { baseUrl: string; model: string; key: () => string }> = {
  nvidia: { baseUrl: "https://integrate.api.nvidia.com/v1", model: "nvidia/nv-embedqa-e5-v5", key: () => process.env.NVIDIA_API_KEY || "" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", model: "mistral-embed-2312", key: () => process.env.MISTRAL_API_KEY || "" },
  ollama: { baseUrl: "http://localhost:11434/v1", model: "bge-m3", key: () => "ollama" },
};
const embedPreset = EMBED_PRESETS[config.embeddingProvider] ?? EMBED_PRESETS.nvidia;
const embeddingBaseUrl = config.embeddingBaseUrl || embedPreset.baseUrl;
const embeddingModel = config.embeddingModel || embedPreset.model;

// Separate embedding client so embeddings can run on a different provider (Mistral/Ollama/NVIDIA)
// from extraction.
const embedClient = new OpenAI({
  baseURL: embeddingBaseUrl,
  apiKey: config.embeddingApiKey || embedPreset.key() || "not-needed",
});

// Only NVIDIA's NeMo Retriever embedders are asymmetric (need an input_type). Mistral/Ollama are
// symmetric, and sending input_type to them errors — so we attach it only for the nvidia provider.
function embedExtras(inputType: "passage" | "query"): Record<string, unknown> {
  return config.embeddingProvider === "nvidia" ? { input_type: inputType } : {};
}

/**
 * Run an async op with bounded retries, exponential backoff, and a hard per-attempt timeout.
 * Deterministic backoff (no jitter) keeps it test-friendly.
 */
export async function withRetry<T>(label: string, op: () => Promise<T>): Promise<T> {
  const lane = laneFor(label);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
    const tQueue = Date.now();
    let tCall = 0;
    let waited = 0;
    try {
      await throttle(lane);
      tCall = Date.now();
      waited = tCall - tQueue; // how long this call sat blocked behind its lane's throttle
      const result = await withTimeout(op(), config.llmTimeoutMs, label);
      recordLaneCall(lane, Date.now() - tCall, waited, false, true);
      return result;
    } catch (err) {
      recordLaneCall(lane, tCall ? Date.now() - tCall : 0, waited, isRateLimit(err), false);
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

/**
 * Embed a single string into a dense vector. NVIDIA NeMo Retriever embedders are ASYMMETRIC:
 * documents must be embedded as "passage" and search queries as "query", or relevance collapses.
 * Defaults to "passage" (documents/labels); the retriever passes "query" for the search side.
 * Symmetric providers (Mistral/Ollama) ignore the input_type.
 */
export async function embed(text: string, inputType: "passage" | "query" = "passage"): Promise<number[]> {
  const res = await withRetry("embed", () =>
    embedClient.embeddings.create({
      model: embeddingModel,
      input: text,
      encoding_format: "float", // force float arrays (the SDK's base64 default mis-decodes on Mistral)
      ...embedExtras(inputType),
    } as any)
  );
  recordLaneTokens("embedding", text.length);
  return res.data[0].embedding as number[];
}

/**
 * Embed many strings, batched to `config.embeddingBatchSize` per request. This is what makes
 * bulk ingestion efficient on rate-limited providers (e.g. Mistral's 1 req/s + huge token quota):
 * one request embeds dozens of chunks. Returns vectors in input order.
 */
export async function embedBatch(texts: string[], inputType: "passage" | "query" = "passage"): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += config.embeddingBatchSize) {
    const batch = texts.slice(i, i + config.embeddingBatchSize);
    const res = await withRetry("embedBatch", () =>
      embedClient.embeddings.create({
        model: embeddingModel,
        input: batch,
        encoding_format: "float",
        ...embedExtras(inputType),
      } as any)
    );
    // The API preserves order and echoes an `index`; sort defensively before collecting.
    const sorted = [...res.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    for (const d of sorted) out.push(d.embedding as number[]);
    recordLaneTokens("embedding", batch.reduce((n, t) => n + t.length, 0));
  }
  return out;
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
 * A judge's full decision — not just the verdict, but WHY. Every audited heal stores one of these on
 * its :HealEvent (see heal-audit.ts), turning the audit log into an *argument trace* a human can
 * evaluate: what the judge decided, how sure it was, its reasoning, and the alternatives it weighed.
 */
export interface JudgeVerdict {
  /** The boolean decision (positive keyword present, negative absent). */
  verdict: boolean;
  /** The judge's self-reported certainty, 0..1 (a calibration signal — see calibration.ts). */
  confidence: number;
  /** One-sentence justification for the verdict. */
  reasoning: string;
  /** Other interpretations the judge considered and rejected. */
  alternatives: string[];
}

function clampConf(x: unknown): number {
  const n = typeof x === "number" ? x : Number(x);
  if (!Number.isFinite(n)) return 0.7; // a parsed verdict with no usable confidence: assume moderate
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/** The JSON-output contract appended to every structured judge's system prompt. */
function jsonInstruction(positive: string, negative: string): string {
  return (
    ` Respond with ONLY a JSON object (no other text): ` +
    `{"verdict": "${positive}" or "${negative}", "confidence": a number 0..1 for how certain you are, ` +
    `"reasoning": a one-sentence justification, "alternatives": an array of other interpretations you ` +
    `considered and rejected (may be empty)}.`
  );
}

/** Escape a keyword for safe embedding in a RegExp (verdict keywords are alphabetic today — belt & braces). */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Negators that flip a following positive keyword ("NO MATCH", "NOT A MATCH", "DOES NOT MATCH", "ISN'T…").
const NEGATOR = `(?:NO|NOT|NEVER|CANNOT|CAN'?T|DO(?:ES|N)?'?T|DID(?:N)?'?T|IS(?:N)?'?T|ARE(?:N)?'?T|WAS(?:N)?'?T|WERE(?:N)?'?T)`;

/**
 * Classify an uppercased judge decision into positive (true) / negative (false) / unknown (null).
 * Uses WORD-BOUNDARY matching and — crucially — detects a NEGATOR before the positive keyword. The old
 * `includes(positive) && !includes(negative)` read "NO MATCH" / "NOT A MATCH" as a positive MATCH,
 * which is fail-UNSAFE on a destructive heal (it would drive a wrong merge or retirement). Ambiguous
 * (both keywords, or neither present) → null, so the caller fails safe.
 */
export function classifyDecision(decision: string, positive: string, negative: string): boolean | null {
  const D = (decision ?? "").toUpperCase();
  const pos = escapeRe(positive.toUpperCase());
  const neg = escapeRe(negative.toUpperCase());
  // Leading word-boundary only (no trailing) so a suffixed form still matches — "MATCHES" for "MATCH",
  // "COEXISTS" for "COEXIST" — while a mid-word hit like "REMATCH"/"MISMATCH" is still excluded.
  const hasPos = new RegExp(`\\b${pos}`).test(D);
  const hasNeg = new RegExp(`\\b${neg}`).test(D);
  if (hasPos && !hasNeg) {
    const negated = new RegExp(`\\b${NEGATOR}\\b\\s+(?:A\\s+|AN\\s+|THE\\s+)?${pos}`).test(D);
    return !negated;
  }
  if (hasNeg && !hasPos) return false;
  return null; // neither, or both keywords present — not a clear verdict
}

/**
 * Parse a judge response into a JudgeVerdict. Robust to three shapes: (1) the JSON contract above;
 * (2) a bare keyword (older/looser models); (3) garbage. On an unparseable OR ambiguous (incl. negated)
 * response we FAIL SAFE — verdict:false, confidence:0 — so the caller never mutates on a response it
 * couldn't cleanly read. (Network errors are handled separately: withRetry throws and the healer's
 * try/catch fails safe there.)
 */
export function parseVerdict(raw: string, positive: string, negative: string): JudgeVerdict {
  // Robust to reasoning models (matches extractor.ts): drop any chain-of-thought before the verdict and
  // code fences — a reasoning judge's text (esp. minimax's `reasoning` field) typically ENDS with the
  // verdict JSON, so keep the tail after the last </think>. The keyword fallback below still catches
  // a MATCH/DISTINCT that isn't clean JSON, and an ambiguous/absent verdict still fails safe.
  let s = raw ?? "";
  const lastThink = s.lastIndexOf("</think>");
  if (lastThink !== -1) s = s.slice(lastThink + "</think>".length);
  const text = s.replace(/```json|```/g, "").trim();
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const decision = String(obj.verdict ?? obj.decision ?? "");
      const v = classifyDecision(decision, positive, negative);
      if (v !== null) {
        return {
          verdict: v,
          confidence: clampConf(obj.confidence),
          reasoning: typeof obj.reasoning === "string" ? obj.reasoning : "",
          alternatives: Array.isArray(obj.alternatives) ? obj.alternatives.map((a) => String(a)) : [],
        };
      }
    } catch {
      /* fall through to keyword parse */
    }
  }
  // Bare-keyword fallback (back-compat with models that ignore the JSON ask).
  const v = classifyDecision(text, positive, negative);
  if (v !== null) {
    return { verdict: v, confidence: 0.7, reasoning: "", alternatives: [] };
  }
  // Unparseable -> fail safe (no mutation).
  return { verdict: false, confidence: 0, reasoning: `unparseable judge output: ${text.slice(0, 120)}`, alternatives: [] };
}

// Consecutive-failure threshold that marks a lane/provider "down" (mirrors llm-telemetry's ALERT_AFTER).
const JUDGE_ALERT_AFTER = Math.max(1, Number(process.env.LATTICE_LANE_ALERT_FAILURES ?? 3));

export interface JudgeCallOpts {
  maxRetries: number;
  backoffBaseMs: number;
  timeoutMs: number;
  /** Retry cap for an EMPTY-content completion (F1 retry economics) — far lower than maxRetries.
   *  Optional so existing callers/tests are unchanged; defaults to `maxRetries` when unset. */
  emptyMaxRetries?: number;
}

/**
 * Run a judge completion through the provider FAILOVER chain. Each provider gets its own bounded retry
 * (paced on its own `judge:<name>` chain, so a slow/spaced fallback never delays a faster one); on that
 * provider's exhaustion the next takes over; ALL exhausted ⇒ throw — the existing fail-safe path (callers
 * treat a judge error as: no mutation, NO memo). With a single provider this is byte-for-byte the old
 * withRetry behavior. `validate` lets a caller mark a 200-but-useless response (e.g. empty content)
 * retryable. Exported so tests can drive it with fake providers + tight opts (no network, no sleeps).
 */
export async function runJudgeFailover(
  providers: ResolvedJudgeProvider[],
  label: string,
  body: Record<string, unknown>,
  opts: JudgeCallOpts,
  validate?: (res: any) => boolean
): Promise<any> {
  let lastErr: unknown;
  for (let pi = 0; pi < providers.length; pi++) {
    const p = providers[pi];
    for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
      const tQueue = Date.now();
      let tCall = 0;
      let waited = 0;
      try {
        await throttleKey("judge:" + p.name, p.minIntervalMs);
        tCall = Date.now();
        waited = tCall - tQueue;
        const res = await withTimeout(
          p.client.chat.completions.create({
            ...body,
            model: p.model,
            ...thinkingKwargs(p),
            // Per-provider token headroom (F1): reasoning models burn budget before emitting the verdict.
            ...(p.maxTokens ? { max_tokens: p.maxTokens } : {}),
          }),
          opts.timeoutMs,
          label
        );
        if (validate && !validate(res)) throw new EmptyCompletionError("empty/invalid judge completion");
        recordLaneCall("judge", Date.now() - tCall, waited, false, true);
        recordJudgeProviderCall(p.name, Date.now() - tCall, false, true, pi);
        return res;
      } catch (err) {
        const empty = err instanceof EmptyCompletionError;
        recordLaneCall("judge", tCall ? Date.now() - tCall : 0, waited, isRateLimit(err), false);
        recordJudgeProviderCall(p.name, tCall ? Date.now() - tCall : 0, isRateLimit(err), false, pi);
        if (empty) recordJudgeProviderEmpty(p.name);
        lastErr = err;
        // F1 retry economics: an empty completion isn't a transport failure — cap its retries low and
        // fail over sooner (retrying the same provider rarely fills content, it just burns quota).
        const cap = empty ? opts.emptyMaxRetries ?? opts.maxRetries : opts.maxRetries;
        if (attempt < cap) {
          // Rate-limit errors get extra backoff so we stop hammering a throttled endpoint.
          const delay = opts.backoffBaseMs * 2 ** attempt * (isRateLimit(err) ? 3 : 1);
          log.warn("judge call failed, retrying", { label, provider: p.name, attempt, delay, empty, err: (err as Error).message });
          if (delay > 0) await sleep(delay);
          continue;
        }
        break; // this provider is exhausted for this failure type — fail over to the next (or throw)
      }
    }
    if (pi < providers.length - 1) {
      log.warn("judge provider exhausted; failing over", { label, from: p.name, to: providers[pi + 1].name });
    }
  }
  log.error("judge lane exhausted all providers", { label, providers: providers.length });
  throw lastErr;
}

/** Judge completion through the CONFIGURED provider chain (the production entry — reads config opts). */
async function judgeCompletion(label: string, body: Record<string, unknown>, validate?: (res: any) => boolean): Promise<any> {
  return runJudgeFailover(
    judgeProviders(),
    label,
    body,
    {
      maxRetries: config.llmMaxRetries,
      backoffBaseMs: config.llmBackoffBaseMs,
      timeoutMs: config.llmTimeoutMs,
      emptyMaxRetries: config.judgeEmptyMaxRetries,
    },
    validate
  );
}

/**
 * Is the judge chain degraded — the primary failing / a fallback serving? Only meaningful with >1
 * provider (a single provider's total outage is the existing judge-lane-down alert, not "degraded").
 * Surfaced at /alerts so the operator sees "primary down, running on fallback N".
 */
export function judgeChainStatus(): { providers: string[]; degraded: boolean; primary: string; servingFrom: string | null } {
  const names = judgeProviderNames();
  if (names.length <= 1) return { providers: names, degraded: false, primary: names[0] ?? "", servingFrom: null };
  const primary = names[0];
  const primaryFailing = judgeProviderConsecutiveFailures(primary) >= JUDGE_ALERT_AFTER;
  const last = lastJudgeServedInfo();
  const servingFallback = !!last.name && last.name !== primary && last.index > 0;
  const degraded = primaryFailing || servingFallback;
  return { providers: names, degraded, primary, servingFrom: degraded ? last.name || null : null };
}

/** Shared judge call: append the JSON contract, run through the judge failover chain, parse the trace. */
async function callJudge(
  label: string,
  system: string,
  user: string,
  positive: string,
  negative: string
): Promise<JudgeVerdict> {
  const res = await judgeCompletion(label, {
    messages: [
      { role: "system", content: system + jsonInstruction(positive, negative) },
      { role: "user", content: user },
    ],
    temperature: 0.1,
    stream: false,
  });
  return parseVerdict(completionText(res), positive, negative);
}

/**
 * Ask the judge model whether two labels denote the same concept.
 * Returns a clean MATCH verdict only on an unambiguous match; anything else (incl. an unparseable
 * response) is DISTINCT so the healer fails safe (never merges on uncertainty).
 */
export async function judgeDuplicate(labelA: string, labelB: string): Promise<JudgeVerdict> {
  return callJudge(
    "judgeDuplicate",
    "You are the structural consistency auditor for Project Lattice's memory graph. " +
      "Determine if two textual descriptions represent the EXACT same systemic condition, " +
      "component, or policy rule despite phrasing differences.",
    `Do these two entities represent the same system concept?\n1. "${labelA}"\n2. "${labelB}"`,
    "MATCH",
    "DISTINCT"
  );
}

export interface SameEntityContext {
  /** What the incoming source called this reference (the mention's display name). */
  mentionName: string;
  /** The provisional entity's type (Person/System/…) and the source class that raised the mention. */
  mentionType: string;
  mentionSourceClass?: string | null;
  /** An existing entity that weak signals (name/alias/embedding) proposed as the same real thing. */
  candidateLabel: string;
  candidateType: string;
  /** Why this candidate was proposed ("normalized-name" | "alias" | "embedding") — context, not proof. */
  signal: string;
}

/**
 * The Tier-2 identity judge (Rudolfo §3.4): do two references denote the SAME real-world entity —
 * a person/system/team — accounting for name variants (Bob/Robert), handles, and role context, NOT
 * merely similar-sounding? This can MERGE two entities, so the bar is high: MATCH only when the
 * evidence genuinely identifies them as one thing; on any doubt (incl. an unparseable response) the
 * verdict is DISTINCT so the async worker fails safe (never merges on uncertainty). Runs on the judge
 * lane, OFF the mutation lock (the worker calls it outside `graphMutationLock`).
 */
export async function judgeSameEntity(ctx: SameEntityContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeSameEntity",
    "You are the identity-resolution judge for a company knowledge graph. Decide whether two " +
      "references denote the SAME real-world entity (the same individual person, the same system, the " +
      "same team) — accounting for name variants (e.g. Bob/Robert, initials, handles) and role context " +
      "— versus two genuinely DIFFERENT entities that merely share a similar name or type. Merging is " +
      "destructive, so be conservative: answer MATCH only when the evidence genuinely identifies them as " +
      "one and the same; when unsure, answer DISTINCT.",
    `Do these two references denote the same real-world ${ctx.mentionType === ctx.candidateType ? ctx.mentionType.toLowerCase() : "entity"}?\n` +
      `1. "${ctx.mentionName}" [${ctx.mentionType}${ctx.mentionSourceClass ? `, source: ${ctx.mentionSourceClass}` : ""}] (a new mention)\n` +
      `2. "${ctx.candidateLabel}" [${ctx.candidateType}] (an existing entity; proposed by ${ctx.signal})`,
    "MATCH",
    "DISTINCT"
  );
}

/**
 * General-purpose chat completion on the JUDGE lane (minimax/Ollama) — NOT the rate-limited NVIDIA
 * extraction lane. Used for community summaries and query routing (reasoning tasks that shouldn't
 * compete with extraction). Returns the trimmed text, or "" on any failure (callers fail safe).
 */
export async function chatComplete(
  system: string,
  user: string,
  opts: { temperature?: number; maxTokens?: number } = {}
): Promise<string> {
  try {
    // An empty completion (200 OK, no content) is a transient failure — commonly the model returning
    // nothing under load. The `validate` predicate marks it retryable, so the failover chain re-attempts
    // (and fails over on exhaustion); the outer catch returns "" as before, keeping callers fail-safe.
    const res = await judgeCompletion(
      "chatComplete",
      {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: opts.temperature ?? 0.2,
        max_tokens: opts.maxTokens ?? 512,
        stream: false,
      },
      (r) => !!completionText(r) // empty ONLY if neither content nor reasoning has usable text
    );
    const out = completionText(res);
    recordLaneTokens("judge", system.length + user.length + out.length);
    return out;
  } catch (err) {
    log.warn("chatComplete failed", { err: (err as Error).message });
    return "";
  }
}

/**
 * Reasoning completion on the NVIDIA EXTRACTION lane (the `openai` client). Used by the insights
 * advisor. Kept on this lane deliberately (user is cost-constrained — no extra provider); it's cheap
 * because the advisor only calls it on a detected trigger + a per-sweep budget. Returns "" on failure.
 */
export async function reasonComplete(
  system: string,
  user: string,
  opts: { temperature?: number; maxTokens?: number } = {}
): Promise<string> {
  try {
    const res = await withRetry("reasonComplete", () =>
      openai.chat.completions.create({
        model: config.insightsModel || config.extractionModel,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: opts.temperature ?? 0.3,
        max_tokens: opts.maxTokens ?? 600,
        stream: false,
        // Disable the model's chain-of-thought (same configurable kwarg shape the extractor uses).
        ...(config.extractionThinking ? {} : { chat_template_kwargs: config.extractionThinkingKwargs }),
      } as unknown as Parameters<typeof openai.chat.completions.create>[0])
    );
    const out = (res as { choices: { message?: { content?: string } }[] }).choices[0]?.message?.content?.trim() ?? "";
    recordLaneTokens("extraction", system.length + user.length + out.length);
    return out;
  } catch (err) {
    log.warn("reasonComplete failed", { err: (err as Error).message });
    return "";
  }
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
  /** Source authority (0..1) of each edge — lets the judge favor the higher-trust source on a tie. */
  olderAuthority?: number | null;
  newerAuthority?: number | null;
}

function authorityNote(a?: number | null): string {
  return a == null ? "" : `  [source trust ${Math.round(a * 100)}%]`;
}

/**
 * Decide whether a newer relation REPLACES an older one (so the older is no longer true), vs
 * the two simply coexisting. This is the gate that stops the timeline healer from falsely
 * retiring multi-valued relations (e.g. a gateway can trigger BOTH logs AND a token).
 * Returns true only on an explicit SUPERSEDES; anything else (incl. errors) -> false (no retire).
 */
export async function judgeSupersession(ctx: SupersessionContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeSupersession",
    "You audit a knowledge graph's timeline. A single entity normally has MANY " +
      "simultaneous, independent relationships, so two relations from the same source are " +
      "usually BOTH still true. Only answer SUPERSEDES when the newer relation genuinely " +
      "REPLACES/CONTRADICTS the older one — e.g. a reroute ('to X instead of Y'), a policy " +
      "override, a changed owner, or an OWNERSHIP HANDOFF/TAKEOVER (the newer text says someone " +
      "'took over', 'now owns', or 'replaced' the previous holder — the previous relation no " +
      "longer holds) — making the older relation no longer hold. If both can be true at once " +
      "(a system legitimately has many owners/dependencies/triggers), answer COEXISTS. When the " +
      "evidence is genuinely ambiguous (unclear dates, similar wording), prefer the higher " +
      "source-trust assertion — a high-trust source (an official doc) should outweigh a low-trust " +
      "one (a chat guess).",
    `Source: "${ctx.sourceLabel}"  (relation type: ${ctx.type})\n` +
      `OLDER (${ctx.olderDate}): -> "${ctx.olderTargetLabel}"  // ${ctx.olderDesc ?? ""}${authorityNote(ctx.olderAuthority)}\n` +
      `NEWER (${ctx.newerDate}): -> "${ctx.newerTargetLabel}"  // ${ctx.newerDesc ?? ""}${authorityNote(ctx.newerAuthority)}\n` +
      `Does the NEWER relation supersede the OLDER one?`,
    "SUPERSEDES",
    "COEXIST"
  );
}

/**
 * Cheap YES/NO gate: does this text contain a durable fact worth adding to the brain? Runs on the
 * judge lane (free on Ollama). Returns false on anything but a clear YES (fail toward not-studying).
 */
export async function judgeImportance(text: string): Promise<boolean> {
  const snippet = text.length > 1500 ? text.slice(0, 1500) : text;
  const res = await judgeCompletion("judgeImportance", {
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
  });
  const decision = completionText(res).toUpperCase();
  return decision.includes("YES") && !decision.includes("NO");
}

/**
 * Cheap per-chunk flag for the bulk path: does THIS chunk contain a durable fact worth extracting
 * into the brain? Runs on the (free) judge lane. Returns false on anything but a clear YES.
 * Distinct from judgeImportance (whole-doc) — this is fired only on borderline chunks.
 */
export async function judgeChunkHasFact(text: string): Promise<boolean> {
  const snippet = text.length > 1200 ? text.slice(0, 1200) : text;
  const res = await judgeCompletion("judgeChunkHasFact", {
    messages: [
      {
        role: "system",
        content:
          "You scan a document chunk for a knowledge graph. Answer YES if it states a DURABLE " +
          "fact — a named entity's decision, ownership, policy, dependency, deadline, or system " +
          "relationship. Answer NO for boilerplate, narration, pleasantries, or vague text. " +
          "Respond with EXACTLY 'YES' or 'NO'.",
      },
      { role: "user", content: snippet },
    ],
    temperature: 0.1,
    stream: false,
  });
  const decision = completionText(res).toUpperCase();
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
export async function judgeRedundantRelation(ctx: RedundancyContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeRedundantRelation",
    "You audit a knowledge graph. Two relationships of DIFFERENT types connect the same " +
      "source to the same target. Decide if they express THE SAME underlying fact (one is " +
      "a redundant rephrasing of the other) or TWO genuinely distinct facts that can both " +
      "be true. Guidance: when both describe the SAME production/ownership of the target — e.g. " +
      "'is responsible for issuing X' and 'triggers/issues/produces X' on the same pair — they " +
      "are REDUNDANT. But genuinely different relations like 'depends on X' vs 'triggers X' are " +
      "DISTINCT. Be conservative on truly unclear cases.",
    `Source: "${ctx.sourceLabel}"  ->  Target: "${ctx.targetLabel}"\n` +
      `Relation A [${ctx.typeA}]: ${ctx.descA ?? ""}\n` +
      `Relation B [${ctx.typeB}]: ${ctx.descB ?? ""}\n` +
      `Are A and B redundant (same fact)?`,
    "REDUNDANT",
    "DISTINCT"
  );
}

export interface InferenceContext {
  subjectLabel: string;
  objectLabel: string;
  /** The edge type the brain wants to assert as a derived fact. */
  relationType: string;
  /** What kind of inference (transitive, ownership, ...). */
  inferenceType: string;
  /** Human-readable premise statements the conclusion rests on. */
  premises: string[];
}

/**
 * The gate for the reasoner: should a DERIVED conclusion be committed as an inferred fact? This is
 * the most dangerous mutation in the system (the brain asserting something nobody wrote), so the bar
 * is high: confirm ONLY if the conclusion genuinely follows from the premises AND is a meaningful,
 * durable company fact — not a vacuous transitive artifact. Returns true only on a clean CONFIRM;
 * anything else (incl. errors, handled by the caller) -> false (no inference committed).
 */
export async function judgeInference(ctx: InferenceContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeInference",
    "You audit a company knowledge graph's REASONING. The brain wants to add a DERIVED " +
      "relationship that was NOT explicitly stated, inferred from existing facts. Confirm it " +
      "ONLY if BOTH hold: (1) the conclusion genuinely and necessarily follows from the " +
      "premises, and (2) it is a meaningful, durable fact a person would find useful — not a " +
      "trivial or vacuous chain (e.g. 'depends on' is transitive and useful; 'is responsible " +
      "for' is NOT automatically transitive through a sub-component). Be conservative: when in " +
      "doubt, REJECT.",
    `PREMISES:\n${ctx.premises.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}\n\n` +
      `PROPOSED DERIVED FACT (${ctx.inferenceType}): ` +
      `"${ctx.subjectLabel}" -[${ctx.relationType}]-> "${ctx.objectLabel}"\n` +
      `Does this conclusion validly and usefully follow?`,
    "CONFIRM",
    "REJECT"
  );
}

export interface CausalContext {
  /** The earlier change (an intervention or a retirement) on the cause entity. */
  cause: string;
  /** The later change observed on a downstream dependent. */
  effect: string;
  /** How the two entities are connected in the graph (the dependency path). */
  link: string;
  /** Days between the cause and the effect. */
  lagDays: number;
}

/**
 * The gate for the causal layer: did an earlier change PLAUSIBLY CAUSE a later downstream change, or are
 * they merely COINCIDENT (close in time but unrelated)? Conservative — correlation is not causation, so
 * confirm CAUSES only when there's a credible mechanism via the stated dependency. Returns a clean
 * CAUSES verdict only; anything else (incl. an unparseable response) -> no causal link.
 */
export async function judgeCausalLink(ctx: CausalContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeCausalLink",
    "You audit a company knowledge graph's CAUSAL reasoning. You are shown an earlier CHANGE and a " +
      "later CHANGE on a downstream entity that depends on the first, plus the time lag. Decide whether " +
      "the earlier change PLAUSIBLY CAUSED the later one (there is a credible mechanism via the " +
      "dependency, and the timing fits), or whether they are merely COINCIDENT (correlated in time but " +
      "with no real causal link). Correlation is NOT causation — be conservative and answer COINCIDENT " +
      "when there is no plausible mechanism or the lag is implausible.",
    `EARLIER CHANGE (cause): ${ctx.cause}\n` +
      `DEPENDENCY PATH: ${ctx.link}\n` +
      `LATER CHANGE (effect): ${ctx.effect}\n` +
      `LAG: ${ctx.lagDays} day(s)\n` +
      `Did the earlier change cause the later one?`,
    "CAUSES",
    "COINCIDENT"
  );
}

export interface ContradictionContext {
  statementA: string;
  statementB: string;
  authorityA?: number | null;
  authorityB?: number | null;
}

/**
 * Decide whether two currently-active facts genuinely CONTRADICT (cannot both be true at the same
 * time) vs simply COEXIST. Used by the contradiction healer to retire the weaker of two conflicting
 * facts. Conservative: a company normally holds many simultaneous truths, so only answer CONTRADICT
 * on a real logical conflict. Returns true only on a clean CONTRADICT; anything else -> false.
 */
export async function judgeContradiction(ctx: ContradictionContext): Promise<JudgeVerdict> {
  return callJudge(
    "judgeContradiction",
    "You audit a company knowledge graph for CONTRADICTIONS. Two facts are both currently " +
      "marked active (true now). Decide if they logically CONFLICT — they cannot both be true " +
      "at the same time (e.g. 'X is deprecated' vs 'X is the current standard') — or whether " +
      "they can COEXIST (most pairs do). KEY RULE: for an ASYMMETRIC relation (OVERRIDES, " +
      "DEPENDS_ON, IS_SUBCOMPONENT_OF), if A relates to B AND B relates to A by the SAME type, " +
      "that is a CONTRADICTION — they cannot mutually override, mutually depend on, or mutually " +
      "contain each other. When genuinely ambiguous, prefer COEXIST.",
    `FACT A:${authorityNote(ctx.authorityA)} ${ctx.statementA}\n` +
      `FACT B:${authorityNote(ctx.authorityB)} ${ctx.statementB}\n` +
      `Do A and B contradict each other?`,
    "CONTRADICT",
    "COEXIST"
  );
}
