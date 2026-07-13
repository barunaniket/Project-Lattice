/**
 * Per-lane LLM request throttle (dependency-free so both extractor.ts and llm.ts can use it without
 * an import cycle — it imports only `config` and a TYPE from llm-telemetry).
 *
 * Each of the three model lanes (extraction / embedding / judge) gets its OWN promise chain and its
 * own `lastCallAt`, so consecutive calls *within a lane* are spaced ≥ that lane's min-interval apart
 * while calls *across lanes* run concurrently. This is the fix for the head-of-line blocking that froze
 * the soak twice: previously one global chain meant a free judge or embedding call had to wait behind
 * the rate-limited NVIDIA extraction lane. Now extraction is paced for NVIDIA (~75 RPM) on its own
 * chain and never holds up healing or retrieval. Per-lane spacing comes from config (live-tunable), so
 * read it at call time — a console hot-reload takes effect on the next call.
 */

import { config } from "./config.js";
import type { Lane } from "./llm-telemetry.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Reject after `ms` if `p` hasn't settled — a hard ceiling on any single async op (an LLM call, a
 * stream open). The timer is cleared on settle so it never leaks or holds the event loop open. NOTE:
 * this rejects the wrapper but does NOT abort the underlying request; pair it with the client's own
 * `timeout` (AbortSignal) when you also need to free the socket. Lives here (dependency-free) so both
 * llm.ts and extractor.ts can share it without an import cycle.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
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

interface LaneChain {
  chain: Promise<void>;
  lastCallAt: number;
}

const chains: Record<Lane, LaneChain> = {
  extraction: { chain: Promise.resolve(), lastCallAt: 0 },
  embedding: { chain: Promise.resolve(), lastCallAt: 0 },
  judge: { chain: Promise.resolve(), lastCallAt: 0 },
};

/** The configured minimum spacing (ms) for a lane. Read live so console tuning applies immediately. */
function intervalFor(lane: Lane): number {
  switch (lane) {
    case "extraction":
      return config.extractionMinIntervalMs;
    case "embedding":
      return config.embeddingMinIntervalMs;
    case "judge":
      return config.judgeMinIntervalMs;
  }
}

/**
 * Wait for this lane's turn. Defaults to the judge lane (the catch-all, matching `laneFor`) so a
 * stray callsite never accidentally paces itself on the rate-limited extraction chain.
 */
export function throttle(lane: Lane = "judge"): Promise<void> {
  const lc = chains[lane];
  lc.chain = lc.chain.then(async () => {
    const wait = intervalFor(lane) - (Date.now() - lc.lastCallAt);
    if (wait > 0) await sleep(wait);
    lc.lastCallAt = Date.now();
  });
  return lc.chain;
}

/** The currently-configured spacing per lane (ms) — surfaced at /metrics alongside lane telemetry. */
export function laneIntervals(): Record<Lane, number> {
  return { extraction: intervalFor("extraction"), embedding: intervalFor("embedding"), judge: intervalFor("judge") };
}

// Arbitrary keyed pacing chains, on top of the fixed lanes. The judge-lane failover uses one chain per
// PROVIDER (key `judge:<name>`, its own interval), so a slow/spaced fallback (e.g. Gemini's RPM) never
// delays a faster provider (e.g. the NVIDIA fallback) — the per-provider-independence the brief requires.
const keyedChains = new Map<string, LaneChain>();

/** Wait for this key's turn, spacing consecutive calls on the SAME key ≥ `intervalMs` apart. */
export function throttleKey(key: string, intervalMs: number): Promise<void> {
  let lc = keyedChains.get(key);
  if (!lc) {
    lc = { chain: Promise.resolve(), lastCallAt: 0 };
    keyedChains.set(key, lc);
  }
  const cur = lc;
  cur.chain = cur.chain.then(async () => {
    const wait = intervalMs - (Date.now() - cur.lastCallAt);
    if (wait > 0) await sleep(wait);
    cur.lastCallAt = Date.now();
  });
  return cur.chain;
}

/** True for provider rate-limit errors (HTTP 429), which deserve extra backoff. */
export function isRateLimit(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 429 || /429/.test((err as Error)?.message ?? "");
}
