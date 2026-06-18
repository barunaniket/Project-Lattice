/**
 * Global LLM request throttle (dependency-free so both extractor.ts and llm.ts can use it without
 * an import cycle). Chains all provider calls so consecutive requests are spaced at least
 * config.llmMinIntervalMs apart, keeping us under rate limits (NVIDIA free tier 429s easily).
 */

import { config } from "./config.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let throttleChain: Promise<void> = Promise.resolve();
let lastCallAt = 0;

export function throttle(): Promise<void> {
  throttleChain = throttleChain.then(async () => {
    const wait = config.llmMinIntervalMs - (Date.now() - lastCallAt);
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
  });
  return throttleChain;
}

/** True for provider rate-limit errors (HTTP 429), which deserve extra backoff. */
export function isRateLimit(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 429 || /429/.test((err as Error)?.message ?? "");
}
