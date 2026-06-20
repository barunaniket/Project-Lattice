/**
 * Single-shot LLM completion for agents. Reuses the brain's public config (base URL + extraction
 * model + thinking flag) so we don't duplicate model setup — but lives in the agents package so the
 * brain stays clean. Override the model per-deployment with LATTICE_AGENT_MODEL.
 */

import OpenAI from "openai";
import { config } from "@lattice/core";

const model = process.env.LATTICE_AGENT_MODEL || config.extractionModel;
const client = new OpenAI({ apiKey: process.env.NVIDIA_API_KEY ?? "", baseURL: config.nvidiaBaseUrl });

export interface CompleteOptions {
  temperature?: number;
  maxTokens?: number;
}

/** Run a single system+user prompt and return the model's text. */
export async function complete(system: string, user: string, opts: CompleteOptions = {}): Promise<string> {
  const res = await client.chat.completions.create({
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 4096,
    // Disable chain-of-thought for the same speed reason as extraction (kimi honors this).
    ...(config.extractionThinking ? {} : { chat_template_kwargs: { thinking: false } }),
  } as any);
  return res.choices[0]?.message?.content ?? "";
}
