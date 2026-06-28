/**
 * Single-shot LLM completion for agents. Reuses the brain's public config (base URL + extraction
 * model + thinking flag) so we don't duplicate model setup — but lives in the agents package so the
 * brain stays clean. Override the model per-deployment with LATTICE_AGENT_MODEL.
 *
 * Resilience: agents run on the SAME NVIDIA lane as extraction (~40 RPM per key), so a bare single-key
 * call hard-fails the moment that key 429s. This mirrors the extractor's defense — a PRIMARY + optional
 * BACKUP key(s), failing over to a fresh-quota key on a 429, with exponential backoff otherwise and a
 * bounded retry count. With a single key, behavior is a plain retry (unchanged for that case).
 */

import OpenAI from "openai";
import { config } from "@lattice/core";

const model = process.env.LATTICE_AGENT_MODEL || config.extractionModel;

// Keys: NVIDIA_API_KEYS (comma-separated) OR NVIDIA_API_KEY (+ optional NVIDIA_API_KEY_2).
const keys = (
  process.env.NVIDIA_API_KEYS
    ? process.env.NVIDIA_API_KEYS.split(",")
    : [process.env.NVIDIA_API_KEY, process.env.NVIDIA_API_KEY_2]
)
  .map((k) => (k ?? "").trim())
  .filter(Boolean);

// One client per key. `maxRetries: 0` so the SDK's own retry never compounds our explicit loop; a
// per-call timeout bounds a hung request so we can fail over instead of stalling forever.
const clients: OpenAI[] = (keys.length ? keys : [process.env.NVIDIA_API_KEY ?? ""]).map(
  (apiKey) => new OpenAI({ apiKey, baseURL: config.nvidiaBaseUrl, maxRetries: 0, timeout: config.llmTimeoutMs })
);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const isRateLimit = (err: unknown): boolean => {
  const e = err as { status?: number; message?: string };
  return e?.status === 429 || /\b429\b|rate.?limit|too many requests/i.test(e?.message ?? "");
};

export interface CompleteOptions {
  temperature?: number;
  maxTokens?: number;
}

/** Run a single system+user prompt and return the model's text — with retry + 2-key 429 failover. */
export async function complete(system: string, user: string, opts: CompleteOptions = {}): Promise<string> {
  const body = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 4096,
    // Disable chain-of-thought for the same speed reason as extraction (kimi honors this).
    ...(config.extractionThinking ? {} : { chat_template_kwargs: { thinking: false } }),
  } as any;

  const triedKeys = new Set<number>();
  let lastErr: unknown;
  for (let attempt = 0; attempt < config.llmMaxRetries; attempt++) {
    // On 429 we rotate keys (round-robin); otherwise we stay on the primary and back off.
    const idx = clients.length > 1 ? attempt % clients.length : 0;
    try {
      const res = await clients[idx].chat.completions.create(body);
      return res.choices[0]?.message?.content ?? "";
    } catch (err) {
      lastErr = err;
      const rl = isRateLimit(err);
      if (rl && clients.length > 1) {
        triedKeys.add(idx);
        // A backup key may still have quota — try it promptly before paying a full backoff.
        if (triedKeys.size < clients.length) {
          await sleep(1000);
          continue;
        }
        triedKeys.clear(); // every key is rate-limited — fall through to a real backoff
      }
      if (attempt < config.llmMaxRetries - 1) {
        await sleep(config.llmBackoffBaseMs * 2 ** attempt * (rl ? 3 : 1));
      }
    }
  }
  throw lastErr;
}
