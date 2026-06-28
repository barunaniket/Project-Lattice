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
}

const LAT_CAP = 500;
const blank = (): LaneAcc => ({ calls: 0, errors: 0, rateLimited: 0, opMsTotal: 0, waitMsTotal: 0, latencies: [], lastCallAt: 0, lastOkAt: 0, consecutiveFailures: 0 });
const acc: Record<Lane, LaneAcc> = { extraction: blank(), embedding: blank(), judge: blank() };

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
