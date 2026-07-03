/**
 * Runtime (hot-reloadable) configuration — the model behind the control console's config screen.
 *
 * Every tunable belongs to a tier:
 *   - "live"    : changing it takes effect immediately (overlaid on `config` via the Proxy in
 *                 config.ts; loops re-read their interval each reschedule). No restart.
 *   - "restart" : persisted to the :LatticeConfig node and applied at the NEXT daemon boot (its
 *                 consumers capture the value once at startup, so it can't change mid-flight).
 *   - "envOnly" : bootstrap/connection values (the Bolt URL/creds we need just to REACH the node
 *                 that stores overrides). Display-only here; change them in .env.
 *
 * Persistence is a single (:LatticeConfig {id:'singleton'}) node holding a JSON map of desired
 * overrides. At boot `loadRuntimeConfig()` applies every non-envOnly stored value (so "restart"
 * knobs take effect). At runtime, "live" knobs are also applied immediately; "restart" knobs are
 * only persisted (surfaced as pending-restart) and "envOnly" knobs are rejected.
 */

import { withSession } from "./db.js";
import { config, applyRuntimeOverrides, clearRuntimeOverride, currentOverrides } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("runtime-config");

export type ConfigTier = "live" | "restart" | "envOnly";
export type ConfigType = "int" | "float" | "string" | "enum" | "bool";

export interface Knob {
  key: string;
  group: string;
  label: string;
  type: ConfigType;
  tier: ConfigTier;
  min?: number;
  max?: number;
  options?: readonly string[];
  description: string;
}

/**
 * The tunables registry. Not exhaustive over every env var — it's the set worth exposing to an
 * operator. `key` must match a property on `config`.
 */
export const TUNABLES: readonly Knob[] = [
  // --- Loop cadences (all "live": loops re-read their interval each reschedule) ---
  { key: "ingestIntervalMs", group: "Cadence", label: "Ingest interval", type: "int", tier: "live", min: 500, max: 600_000, description: "How often the ingest inbox is drained (ms)." },
  { key: "healIntervalMs", group: "Cadence", label: "Heal interval", type: "int", tier: "live", min: 5_000, max: 3_600_000, description: "How often the heal passes run (ms)." },
  { key: "dailyBatchIntervalMs", group: "Cadence", label: "Daily-batch interval", type: "int", tier: "live", min: 1_000, max: 600_000, description: "How often the daily batch-brain flush is checked (ms)." },
  { key: "brainDrainIntervalMs", group: "Cadence", label: "Brain-drain interval", type: "int", tier: "live", min: 1_000, max: 600_000, description: "How often the async brain task queue is drained (ms)." },
  { key: "communityIntervalMs", group: "Cadence", label: "Community interval", type: "int", tier: "live", min: 60_000, max: 24 * 3_600_000, description: "How often community summaries recompute (ms)." },
  { key: "insightsIntervalMs", group: "Cadence", label: "Insights interval", type: "int", tier: "live", min: 60_000, max: 7 * 24 * 3_600_000, description: "How often the insights advisor sweeps (ms)." },

  // --- Daily ingestion batching ---
  { key: "dailyBatchSize", group: "Ingestion", label: "Daily batch size", type: "int", tier: "live", min: 1, max: 200, description: "Messages collected before a brain-extraction flush." },
  { key: "dailyBatchMaxWaitMs", group: "Ingestion", label: "Daily batch max wait", type: "int", tier: "live", min: 1_000, max: 600_000, description: "Oldest-message age that forces a flush (ms)." },
  { key: "importanceMode", group: "Ingestion", label: "Importance mode", type: "enum", tier: "live", options: ["hybrid", "llm", "heuristic", "all", "off"], description: "How the brain decides what to deeply study." },
  { key: "importanceMinChars", group: "Ingestion", label: "Importance min chars", type: "int", tier: "live", min: 0, max: 10_000, description: "Docs shorter than this with no keyword hit are chatter." },
  { key: "summarizeOverChars", group: "Ingestion", label: "Summarize over chars", type: "int", tier: "live", min: 500, max: 100_000, description: "Summarize docs longer than this before extraction." },

  // --- Healers (thresholds + per-cycle judge budgets) ---
  { key: "simThreshold", group: "Healers", label: "Dedup similarity", type: "float", tier: "live", min: 0.5, max: 1, description: "Cosine above which same-type nodes go to the dedup judge." },
  { key: "crossTypeSimThreshold", group: "Healers", label: "Cross-type similarity", type: "float", tier: "live", min: 0.5, max: 1, description: "Stricter threshold for different-type node pairs." },
  { key: "dedupBudgetPerCycle", group: "Healers", label: "Dedup budget/cycle", type: "int", tier: "live", min: 0, max: 500, description: "Max dedup judge calls per heal cycle." },
  { key: "timelineBudgetPerCycle", group: "Healers", label: "Timeline budget/cycle", type: "int", tier: "live", min: 0, max: 500, description: "Max supersession judge calls per heal cycle." },
  { key: "redundancyBudgetPerCycle", group: "Healers", label: "Redundancy budget/cycle", type: "int", tier: "live", min: 0, max: 500, description: "Max redundancy judge calls per heal cycle." },

  // --- Reasoner (the inference + contradiction layer) ---
  { key: "reasonerBudgetPerCycle", group: "Reasoner", label: "Inference budget/cycle", type: "int", tier: "live", min: 0, max: 500, description: "Max inference-judge calls per heal cycle (derived edges commit only on a confirmed verdict)." },
  { key: "contradictionBudgetPerCycle", group: "Reasoner", label: "Contradiction budget/cycle", type: "int", tier: "live", min: 0, max: 500, description: "Max contradiction-judge calls per heal cycle." },

  // --- Retrieval (RAG) ---
  { key: "retrieveTopK", group: "Retrieval", label: "Top-K", type: "int", tier: "live", min: 1, max: 50, description: "Passages retrieved per query." },
  { key: "retrieveMinScore", group: "Retrieval", label: "Min score", type: "float", tier: "live", min: 0, max: 1, description: "Minimum cosine for a passage to count as relevant." },
  { key: "retrieveHops", group: "Retrieval", label: "Graph hops", type: "int", tier: "live", min: 1, max: 5, description: "Hops out from seed entities when assembling the subgraph." },
  { key: "retrieveMaxNodes", group: "Retrieval", label: "Max nodes", type: "int", tier: "live", min: 5, max: 500, description: "Hard cap on collected subgraph nodes." },

  // --- LLM throttle (live, per lane — independent chains so no lane blocks another) ---
  { key: "llmMinIntervalMs", group: "LLM", label: "Min request spacing", type: "int", tier: "live", min: 0, max: 10_000, description: "Global default spacing the per-lane intervals inherit when unset (ms)." },
  { key: "extractionMinIntervalMs", group: "LLM", label: "Extraction spacing", type: "int", tier: "live", min: 0, max: 10_000, description: "NVIDIA extraction lane spacing (ms). ~800 ≈ 75 RPM, safely under the limit." },
  { key: "judgeMinIntervalMs", group: "LLM", label: "Judge spacing", type: "int", tier: "live", min: 0, max: 10_000, description: "Judge lane (Ollama/minimax) spacing (ms). Self-paced by call latency; lower for local Ollama." },
  { key: "embeddingMinIntervalMs", group: "LLM", label: "Embedding spacing", type: "int", tier: "live", min: 0, max: 10_000, description: "Embedding lane spacing (ms). Set ~1100 for Mistral free tier (~1 req/s)." },
  { key: "extractionSamples", group: "LLM", label: "Extraction samples", type: "int", tier: "live", min: 1, max: 5, description: "Self-consistency samples per extraction (majority vote)." },

  // --- Restart-required (captured once at startup) ---
  { key: "extractionModel", group: "Models", label: "Extraction model", type: "string", tier: "restart", description: "Extraction-lane model id. Applies on next restart." },
  { key: "judgeModel", group: "Models", label: "Judge model", type: "string", tier: "restart", description: "Judge-lane model id. Applies on next restart." },
  { key: "embeddingProvider", group: "Models", label: "Embedding provider", type: "enum", tier: "restart", options: ["nvidia", "mistral", "ollama"], description: "Embedding provider. Applies on next restart." },
  { key: "qdrantUrl", group: "Stores", label: "Qdrant URL", type: "string", tier: "restart", description: "Vector store URL. Applies on next restart." },

  // --- Entity linking (retrieval-based extraction reference list) ---
  { key: "linkEnabled", group: "Entity linking", label: "Enabled", type: "bool", tier: "live", description: "Off = legacy unbounded all-entities reference list." },
  { key: "linkFullListMax", group: "Entity linking", label: "Full-list max", type: "int", tier: "live", min: 10, max: 5_000, description: "At/below this many active entities, pass the FULL list (legacy behavior); above it, top-K only." },
  { key: "linkTopK", group: "Entity linking", label: "Top-K candidates", type: "int", tier: "live", min: 5, max: 200, description: "Lexically-relevant candidates passed to extraction above the full-list threshold." },

  // --- Dynamic salience (in-memory attention signal) ---
  { key: "salienceHalflifeHours", group: "Salience", label: "Half-life (hours)", type: "float", tier: "live", min: 0.5, max: 168, description: "How fast an entity's attention decays." },
  { key: "salienceSpikeThreshold", group: "Salience", label: "Spike threshold", type: "float", tier: "live", min: 0.05, max: 1, description: "Normalized salience jump that qualifies as a spike." },

  // --- Operator alerting + org intelligence (D2) ---
  { key: "revertAlertRate", group: "Alerting", label: "Revert-rate alert", type: "float", tier: "live", min: 0, max: 1, description: "Weekly heal revert rate at/above which /alerts warns (0 disables)." },
  { key: "costAlertUsdPerDay", group: "Alerting", label: "Cost alert ($/day)", type: "float", tier: "live", min: 0, max: 100_000, description: "Projected LLM $/day above which /alerts warns (0 disables)." },
  { key: "velocityMinChanges", group: "Org intelligence", label: "Velocity min changes", type: "int", tier: "live", min: 2, max: 100, description: "Fact churn count in the window that flags a high-velocity entity." },
  { key: "siloMinDegree", group: "Org intelligence", label: "Silo min degree", type: "int", tier: "live", min: 2, max: 100, description: "Facts (all from one source class) above which an entity is a knowledge silo." },
  { key: "infoFlowLagDays", group: "Org intelligence", label: "Info-flow lag (days)", type: "int", tier: "live", min: 1, max: 365, description: "Per-class freshness gap that flags a lagging source." },

  // --- Tier-2 governance + event wake ---
  { key: "constraintsEnabled", group: "Constraints", label: "Enabled", type: "bool", tier: "live", description: "Evaluate §2.5 declarative business-rule constraints." },
  { key: "constraintIntervalMs", group: "Constraints", label: "Sweep interval", type: "int", tier: "live", min: 30_000, max: 24 * 3_600_000, description: "How often the constraint sweep runs (ms)." },
  { key: "healWakeEnabled", group: "Cadence", label: "Heal event-wake", type: "bool", tier: "live", description: "Wake the heal loop ~1-2s after each commit (vs waiting the interval)." },
  { key: "healWakeDebounceMs", group: "Cadence", label: "Heal wake debounce", type: "int", tier: "live", min: 0, max: 60_000, description: "Coalesce a burst of commits into one wake (ms)." },
  { key: "commitmentIntervalMs", group: "Cadence", label: "Commitment/WAIT interval", type: "int", tier: "live", min: 10_000, max: 3_600_000, description: "How often overdue commitments flip due + WAIT runs resume (ms)." },

  // --- Scale / payload bounds ---
  { key: "graphViewMaxNodes", group: "Scale", label: "/graph node cap", type: "int", tier: "live", min: 50, max: 20_000, description: "Max nodes the /graph projection returns (freshest-first) + induced edges." },

  // --- Connection bootstrap (display only) ---
  { key: "boltUrl", group: "Stores", label: "Memgraph Bolt URL", type: "string", tier: "envOnly", description: "Set in .env — needed to reach the store that holds overrides." },
];

const BY_KEY = new Map(TUNABLES.map((k) => [k.key, k]));

interface ConfigEntry extends Knob {
  /** Current effective value (what the daemon is using right now). */
  value: number | string | boolean;
  /** Desired value persisted in the :LatticeConfig node, if any. */
  pending: number | string | boolean | null;
  /** True when a "restart" knob has a persisted value not yet in effect. */
  requiresRestart: boolean;
  /** True when a "live" override is currently applied. */
  overridden: boolean;
}

export interface ConfigState {
  entries: ConfigEntry[];
  groups: string[];
}

export interface UpdateResult {
  applied: string[];
  pendingRestart: string[];
  errors: { key: string; message: string }[];
  state: ConfigState;
}

/** Read the persisted desired-overrides map from the singleton node. */
async function readStored(): Promise<Record<string, number | string | boolean>> {
  return withSession(async (session) => {
    const res = await session.run("MATCH (c:LatticeConfig {id:'singleton'}) RETURN c.overrides AS overrides");
    const raw = res.records[0]?.get("overrides");
    if (typeof raw !== "string" || raw === "") return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  });
}

/** Persist the desired-overrides map onto the singleton node (merge already done by caller). */
async function writeStored(map: Record<string, number | string | boolean>): Promise<void> {
  await withSession(async (session) => {
    await session.run(
      "MERGE (c:LatticeConfig {id:'singleton'}) SET c.overrides = $overrides, c.updatedAt = timestamp()",
      { overrides: JSON.stringify(map) },
    );
  });
}

/**
 * At boot: apply every persisted non-envOnly override to the live config. "restart" knobs take
 * effect here (before their consumers read them); "live" knobs are applied too. Call this BEFORE
 * the daemon initializes stores/loops so restart-tier values are in place.
 */
export async function loadRuntimeConfig(): Promise<void> {
  let stored: Record<string, number | string | boolean>;
  try {
    stored = await readStored();
  } catch (err) {
    log.warn("could not load runtime config; using env defaults", { err: (err as Error).message });
    return;
  }
  const apply: Record<string, number | string | boolean> = {};
  for (const [key, value] of Object.entries(stored)) {
    const knob = BY_KEY.get(key);
    if (!knob || knob.tier === "envOnly") continue;
    apply[key] = value;
  }
  applyRuntimeOverrides(apply);
  if (Object.keys(apply).length) log.info("runtime config applied", { keys: Object.keys(apply) });
}

/** Validate + coerce one value against its knob. Returns the coerced value or an error message. */
function coerce(knob: Knob, raw: unknown): { value?: number | string | boolean; error?: string } {
  if (knob.type === "int" || knob.type === "float") {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) return { error: "not a number" };
    const v = knob.type === "int" ? Math.round(n) : n;
    if (knob.min !== undefined && v < knob.min) return { error: `below min ${knob.min}` };
    if (knob.max !== undefined && v > knob.max) return { error: `above max ${knob.max}` };
    return { value: v };
  }
  if (knob.type === "bool") {
    // Coerce to a REAL boolean — a stored string "false" would be truthy and silently invert the flag.
    if (typeof raw === "boolean") return { value: raw };
    const s = String(raw).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(s)) return { value: true };
    if (["false", "0", "no", "off"].includes(s)) return { value: false };
    return { error: "must be true or false" };
  }
  const s = String(raw).trim();
  if (knob.type === "enum" && knob.options && !knob.options.includes(s)) {
    return { error: `must be one of ${knob.options.join(", ")}` };
  }
  if (s === "") return { error: "empty" };
  return { value: s };
}

/** Build the full config state (current values + pending overrides) for the console. */
export async function getConfigState(): Promise<ConfigState> {
  const stored = await readStored().catch(() => ({}) as Record<string, number | string | boolean>);
  const live = currentOverrides();
  const entries: ConfigEntry[] = TUNABLES.map((knob) => {
    const value = (config as Record<string, unknown>)[knob.key] as number | string | boolean;
    const pending = knob.key in stored ? stored[knob.key] : null;
    const requiresRestart = knob.tier === "restart" && pending !== null && pending !== value;
    return { ...knob, value, pending, requiresRestart, overridden: knob.key in live };
  });
  const groups = [...new Set(entries.map((e) => e.group))];
  return { entries, groups };
}

/**
 * Apply a patch of {key: value}. Live knobs take effect immediately; restart knobs are persisted
 * and reported as pending; envOnly/unknown keys are rejected. Invalid values are rejected per-key —
 * valid keys in the same patch still apply (partial success), which the console surfaces.
 */
export async function updateConfig(patch: Record<string, unknown>): Promise<UpdateResult> {
  const errors: { key: string; message: string }[] = [];
  const applied: string[] = [];
  const pendingRestart: string[] = [];

  const stored = await readStored().catch(() => ({}) as Record<string, number | string | boolean>);
  const liveApply: Record<string, number | string | boolean> = {};

  for (const [key, raw] of Object.entries(patch)) {
    const knob = BY_KEY.get(key);
    if (!knob) {
      errors.push({ key, message: "unknown knob" });
      continue;
    }
    if (knob.tier === "envOnly") {
      errors.push({ key, message: "set in .env (connection bootstrap)" });
      continue;
    }
    const { value, error } = coerce(knob, raw);
    if (error || value === undefined) {
      errors.push({ key, message: error ?? "invalid" });
      continue;
    }
    stored[key] = value;
    if (knob.tier === "live") {
      liveApply[key] = value;
      applied.push(key);
    } else {
      pendingRestart.push(key);
    }
  }

  if (applied.length || pendingRestart.length) await writeStored(stored);
  if (Object.keys(liveApply).length) applyRuntimeOverrides(liveApply);

  return { applied, pendingRestart, errors, state: await getConfigState() };
}

/** Revert a knob to its env/default base value (drops the persisted + live override). */
export async function resetConfig(key: string): Promise<ConfigState> {
  const knob = BY_KEY.get(key);
  if (knob && knob.tier !== "envOnly") {
    const stored = await readStored().catch(() => ({}) as Record<string, number | string | boolean>);
    if (key in stored) {
      delete stored[key];
      await writeStored(stored);
    }
    clearRuntimeOverride(key);
  }
  return getConfigState();
}
