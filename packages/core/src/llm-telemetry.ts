/**
 * Per-lane LLM telemetry. The three model lanes (extraction / embedding / judge) all funnel through
 * one global throttle (`throttle.ts`), so today you can't see how much each lane actually costs or how
 * long each call sits *blocked behind the shared throttle*. This records exactly that, per lane:
 *   - calls / errors / rate-limits (429s)
 *   - op latency (avg / p50 / p95) — how slow the provider actually is
 *   - throttle WAIT (avg) — how long a call waited in the shared queue before it could run
 *
 * That wait number is the smoking gun for the per-lane-throttle work: if a free judge/embedding call
 * is spending hundreds of ms waiting behind the rate-limited extraction lane, the single global chain
 * is the bottleneck. Surfaced at `GET /metrics` (`lanes`). Zero deps so extractor.ts + llm.ts can both
 * import it without a cycle; pure in-memory counters (reset on restart).
 */

export type Lane = "extraction" | "embedding" | "judge";

interface LaneAcc {
  calls: number;
  errors: number;
  rateLimited: number;
  opMsTotal: number;
  waitMsTotal: number;
  latencies: number[]; // capped ring buffer for percentiles
  lastCallAt: number;
  lastOkAt: number; // last SUCCESSFUL call — a stale value while the lane keeps erroring = an outage
  consecutiveFailures: number; // reset on any success; the silent-freeze signal when it climbs
  tokensEst: number; // estimated tokens processed (chars/4 — providers don't all echo usage)
}

const LAT_CAP = 500;
const blank = (): LaneAcc => ({ calls: 0, errors: 0, rateLimited: 0, opMsTotal: 0, waitMsTotal: 0, latencies: [], lastCallAt: 0, lastOkAt: 0, consecutiveFailures: 0, tokensEst: 0 });
const acc: Record<Lane, LaneAcc> = { extraction: blank(), embedding: blank(), judge: blank() };

// Process start anchors the $/day projection. Overridable per call for tests.
const processStartedAt = Date.now();

/** Map a withRetry/extraction call label to the lane whose PROVIDER (and rate limit) it hits — this is
 * what the per-lane throttle paces on, so it must follow the endpoint, not the call's purpose.
 * Embedding + extraction are explicit; `reasonComplete` is a reasoning call but runs on the NVIDIA
 * extraction client (insights advisor), so it shares the extraction lane; the rest (judge*,
 * chatComplete, importance/flag gates) hit the separate judge endpoint. */
export function laneFor(label: string): Lane {
  if (label === "embed" || label === "embedBatch") return "embedding";
  if (label.startsWith("extract") || label === "reasonComplete") return "extraction";
  return "judge";
}

/** Record one provider call. opMs = provider latency; waitMs = time spent blocked in the throttle. */
export function recordLaneCall(lane: Lane, opMs: number, waitMs: number, rateLimited: boolean, ok: boolean): void {
  const a = acc[lane];
  a.calls += 1;
  if (!ok) a.errors += 1;
  if (rateLimited) a.rateLimited += 1;
  a.opMsTotal += opMs;
  a.waitMsTotal += waitMs;
  a.lastCallAt = Date.now();
  if (ok) {
    a.lastOkAt = a.lastCallAt;
    a.consecutiveFailures = 0;
  } else {
    a.consecutiveFailures += 1;
  }
  a.latencies.push(opMs);
  if (a.latencies.length > LAT_CAP) a.latencies.shift();
}

// --- Per-provider judge telemetry (the failover chain). The lane-level `judge` counters above stay the
// aggregate; these break it down per provider so /metrics shows which provider is serving / rate-limited. ---
interface JudgeProviderAcc {
  calls: number;
  errors: number;
  rateLimited: number;
  /** 200-OK completions with no usable content (reasoning-model wobble) — a quota-burning failure mode. */
  emptyCompletions: number;
  opMsTotal: number;
  lastOkAt: number;
  consecutiveFailures: number;
}
const judgeProviderAcc = new Map<string, JudgeProviderAcc>();
// The provider that last served a call OK — if it isn't the primary (index 0), the chain is degraded.
let lastJudgeServed: { name: string; index: number; at: number } = { name: "", index: 0, at: 0 };

const blankProvider = (): JudgeProviderAcc => ({ calls: 0, errors: 0, rateLimited: 0, emptyCompletions: 0, opMsTotal: 0, lastOkAt: 0, consecutiveFailures: 0 });

/** Record one 200-OK-but-empty-content judge completion for a provider (F1: reasoning-model wobble). */
export function recordJudgeProviderEmpty(name: string): void {
  let a = judgeProviderAcc.get(name);
  if (!a) {
    a = blankProvider();
    judgeProviderAcc.set(name, a);
  }
  a.emptyCompletions += 1;
}

/** Record one judge PROVIDER attempt (in addition to the lane-level recordLaneCall). */
export function recordJudgeProviderCall(name: string, opMs: number, rateLimited: boolean, ok: boolean, index: number): void {
  let a = judgeProviderAcc.get(name);
  if (!a) {
    a = blankProvider();
    judgeProviderAcc.set(name, a);
  }
  a.calls += 1;
  if (!ok) a.errors += 1;
  if (rateLimited) a.rateLimited += 1;
  a.opMsTotal += opMs;
  if (ok) {
    a.lastOkAt = Date.now();
    a.consecutiveFailures = 0;
    lastJudgeServed = { name, index, at: a.lastOkAt };
  } else {
    a.consecutiveFailures += 1;
  }
}

export interface JudgeProviderStat {
  calls: number;
  errors: number;
  rateLimited: number;
  emptyCompletions: number;
  avgOpMs: number;
  lastOkAt: number | null;
  consecutiveFailures: number;
}

/** Per-provider snapshot for `/metrics` (`lanes.judge.providers`). */
export function judgeProviderStats(): Record<string, JudgeProviderStat> {
  const out: Record<string, JudgeProviderStat> = {};
  for (const [name, a] of judgeProviderAcc) {
    out[name] = {
      calls: a.calls,
      errors: a.errors,
      rateLimited: a.rateLimited,
      emptyCompletions: a.emptyCompletions,
      avgOpMs: a.calls ? Math.round(a.opMsTotal / a.calls) : 0,
      lastOkAt: a.lastOkAt || null,
      consecutiveFailures: a.consecutiveFailures,
    };
  }
  return out;
}

/** Consecutive failures for one provider (0 if never seen) — the degraded-chain signal. */
export function judgeProviderConsecutiveFailures(name: string): number {
  return judgeProviderAcc.get(name)?.consecutiveFailures ?? 0;
}

/** Who last served a judge call OK, and at what chain position (index 0 = primary). */
export function lastJudgeServedInfo(): { name: string; index: number; at: number } {
  return { ...lastJudgeServed };
}

/** Test helper: clear per-provider judge counters + last-served pointer. */
export function resetJudgeProviders(): void {
  judgeProviderAcc.clear();
  lastJudgeServed = { name: "", index: 0, at: 0 };
}

/**
 * Record the text volume a call processed (prompt + completion CHARACTERS; ~4 chars/token). Providers
 * don't uniformly echo usage (and the extraction path streams), so a deterministic character estimate
 * beats a sometimes-missing exact count — this powers trend/cost tracking, not billing.
 */
export function recordLaneTokens(lane: Lane, chars: number): void {
  if (chars > 0) acc[lane].tokensEst += Math.ceil(chars / 4);
}

// $ per 1M tokens per lane. Env-read directly (telemetry keeps zero imports to avoid cycles).
// Default 0 = free/local lane (Ollama judge, local embedding) — cost tracking is opt-in per lane.
const COST_PER_MTOK: Record<Lane, number> = {
  extraction: Number(process.env.LATTICE_COST_PER_MTOK_EXTRACTION ?? 0) || 0,
  embedding: Number(process.env.LATTICE_COST_PER_MTOK_EMBEDDING ?? 0) || 0,
  judge: Number(process.env.LATTICE_COST_PER_MTOK_JUDGE ?? 0) || 0,
};

export interface LaneCost {
  tokensEst: number;
  ratePerMtok: number;
  estCostUsd: number;
}

export interface CostSnapshot {
  perLane: Record<Lane, LaneCost>;
  totalUsd: number;
  /** Linear extrapolation of the run-so-far burn to a 24h day. */
  projectedUsdPerDay: number;
  sinceMs: number;
}

/** Estimated spend so far + $/day projection (T5 cost tracking). `now` injectable for tests. */
export function laneCosts(now = Date.now(), startedAt = processStartedAt): CostSnapshot {
  const perLane = {} as Record<Lane, LaneCost>;
  let totalUsd = 0;
  for (const lane of Object.keys(acc) as Lane[]) {
    const tokensEst = acc[lane].tokensEst;
    const ratePerMtok = COST_PER_MTOK[lane];
    const estCostUsd = +((tokensEst / 1_000_000) * ratePerMtok).toFixed(4);
    perLane[lane] = { tokensEst, ratePerMtok, estCostUsd };
    totalUsd += estCostUsd;
  }
  const elapsedMs = Math.max(60_000, now - startedAt); // floor: don't extrapolate from seconds of uptime
  return {
    perLane,
    totalUsd: +totalUsd.toFixed(4),
    projectedUsdPerDay: +((totalUsd / elapsedMs) * 24 * 60 * 60_000).toFixed(4),
    sinceMs: now - startedAt,
  };
}

/** Test helper: zero the token counters (call counters untouched — tests own their own lanes). */
export function resetLaneTokens(): void {
  for (const lane of Object.keys(acc) as Lane[]) acc[lane].tokensEst = 0;
}

function pct(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

export interface LaneStat {
  calls: number;
  errors: number;
  rateLimited: number;
  avgOpMs: number;
  p50OpMs: number;
  p95OpMs: number;
  avgThrottleWaitMs: number;
  lastCallAt: number | null;
  lastOkAt: number | null;
  consecutiveFailures: number;
}

/** Snapshot of all three lanes for `/metrics`. */
export function laneStats(): Record<Lane, LaneStat> {
  const out = {} as Record<Lane, LaneStat>;
  for (const lane of Object.keys(acc) as Lane[]) {
    const a = acc[lane];
    out[lane] = {
      calls: a.calls,
      errors: a.errors,
      rateLimited: a.rateLimited,
      avgOpMs: a.calls ? Math.round(a.opMsTotal / a.calls) : 0,
      p50OpMs: pct(a.latencies, 0.5),
      p95OpMs: pct(a.latencies, 0.95),
      avgThrottleWaitMs: a.calls ? Math.round(a.waitMsTotal / a.calls) : 0,
      lastCallAt: a.lastCallAt || null,
      lastOkAt: a.lastOkAt || null,
      consecutiveFailures: a.consecutiveFailures,
    };
  }
  return out;
}

export interface LaneAlert {
  lane: Lane;
  severity: "warning" | "critical";
  consecutiveFailures: number;
  lastOkAt: number | null;
  message: string;
}

// How many consecutive failures before a lane is "down". Read directly (telemetry keeps zero deps to
// avoid an import cycle with config/extractor/llm).
const ALERT_AFTER = Math.max(1, Number(process.env.LATTICE_LANE_ALERT_FAILURES ?? 3));

// What an outage of each lane actually breaks — so an alert says *why it matters*, not just "errors".
const LANE_IMPACT: Record<Lane, string> = {
  judge: "healers & reasoning are failing safe (no mutations) — the brain has effectively stopped self-healing",
  extraction: "fact extraction is stalled — new documents are indexed for RAG but not entering the brain graph",
  embedding: "new nodes are committing without vectors — dedup is degraded until the lane recovers",
};

/**
 * Lanes that have failed `ALERT_AFTER`+ times in a row — i.e. an ongoing outage the operator must see.
 * This is the antidote to the silent freeze: when the (free, local) judge lane dies, healers quietly do
 * nothing; surfacing it at `/health` + `/metrics` makes that visible instead of invisible.
 */
export function laneAlerts(): LaneAlert[] {
  const alerts: LaneAlert[] = [];
  for (const lane of Object.keys(acc) as Lane[]) {
    const a = acc[lane];
    if (a.consecutiveFailures >= ALERT_AFTER) {
      alerts.push({
        lane,
        severity: lane === "judge" ? "critical" : "warning",
        consecutiveFailures: a.consecutiveFailures,
        lastOkAt: a.lastOkAt || null,
        message: `${lane} lane down: ${a.consecutiveFailures} consecutive failures — ${LANE_IMPACT[lane]}`,
      });
    }
  }
  return alerts;
}
