/**
 * Temporal reasoning — reading the brain THROUGH TIME, not just as it is now.
 *
 * Two capabilities on top of the bitemporal edge model (valid_from / valid_to):
 *   1. reconstructTimeline(entity) — the chronological STORY of how an entity's relationships changed
 *      (asserted → superseded → retired), so "how did ownership of billing change?" is answerable.
 *   2. runDecayStats() — measures how long facts of each (edge-type, source-class) ACTUALLY live, from
 *      the population of retired edges, and stores the median as a :DecayStat. This feeds confidence
 *      recency (a per-type half-life instead of one global guess) and proactive-staleness alerts.
 *
 * Point-in-time queries (valid_from <= t < valid_to) live in retrieve.ts / graph-view.ts — this module
 * is the narrative + statistics layer. All reads are read-only; runDecayStats only upserts :DecayStat.
 */

import { withSession } from "./db.js";
import { config } from "./config.js";
import { chatComplete } from "./llm.js";
import { createLogger } from "./logger.js";

const log = createLogger("temporal");

const DAY_MS = 24 * 60 * 60_000;

export interface TimelineEvent {
  /** ISO date the event happened (valid_from for an assertion, valid_to for a retirement). */
  date: string;
  kind: "asserted" | "retired";
  source: string;
  type: string;
  target: string;
  description: string | null;
  inferred: boolean;
  /** True if this relationship is still active now (valid_to = Infinity). */
  current: boolean;
}

export interface EntityTimeline {
  entity: string;
  events: TimelineEvent[];
  /** Optional one-paragraph narration (only when narrate=true). */
  narrative?: string;
}

/**
 * Reconstruct the chronological story of how one entity's relationships changed over time. Pulls every
 * edge touching the entity (active + retired, both directions), then emits an `asserted` event at each
 * edge's valid_from and a `retired` event at each retired edge's valid_to, sorted by date.
 */
export async function reconstructTimeline(entityId: string, opts: { narrate?: boolean } = {}): Promise<EntityTimeline> {
  const inf = config.validToInfinity;
  const rows = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (s:LatticeNode)-[r:CONNECTION]->(t:LatticeNode)
       WHERE s.id = $id OR t.id = $id
       RETURN s.id AS source, t.id AS target, r.type AS type, r.description AS description,
              coalesce(r.valid_from, r.document_date, '') AS validFrom, r.valid_to AS validTo,
              coalesce(r.inferred, false) AS inferred`,
      { id: entityId }
    );
    return res.records.map((r) => ({
      source: r.get("source") as string,
      target: r.get("target") as string,
      type: r.get("type") as string,
      description: (r.get("description") ?? null) as string | null,
      validFrom: (r.get("validFrom") ?? "") as string,
      validTo: (r.get("validTo") ?? inf) as string,
      inferred: r.get("inferred") === true,
    }));
  });

  const events: TimelineEvent[] = [];
  for (const e of rows) {
    const current = e.validTo === inf;
    if (e.validFrom) {
      events.push({ date: e.validFrom, kind: "asserted", source: e.source, type: e.type, target: e.target, description: e.description, inferred: e.inferred, current });
    }
    if (!current && e.validTo) {
      events.push({ date: e.validTo, kind: "retired", source: e.source, type: e.type, target: e.target, description: e.description, inferred: e.inferred, current: false });
    }
  }
  // Chronological order (string compare is correct for same-format YYYY-MM-DD dates).
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const timeline: EntityTimeline = { entity: entityId, events };

  if (opts.narrate && events.length > 0) {
    const lines = events
      .map((e) => `${e.date}: ${e.kind === "asserted" ? "began" : "ended"} — ${e.source} -[${e.type}]-> ${e.target}${e.inferred ? " (inferred)" : ""}`)
      .join("\n");
    const narrative = await chatComplete(
      "You are the company brain. Given a chronological list of relationship changes for one entity, " +
        "write a short factual narrative (2-4 sentences) of how it evolved. Use ONLY the events given; do not invent.",
      `ENTITY: ${entityId}\n\nCHANGES (oldest first):\n${lines}`,
      { temperature: 0.2, maxTokens: 250 }
    );
    if (narrative) timeline.narrative = narrative;
  }

  return timeline;
}

export interface DecayStat {
  key: string; // `${type}|${sourceClass}`
  type: string;
  sourceClass: string;
  medianDays: number;
  n: number;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Measure knowledge decay: over RETIRED edges, compute the median lifespan (valid_to − valid_from, in
 * days) grouped by (edge type, source class), and upsert a :DecayStat per group. Returns the number of
 * groups written. This is the empirical "how long does this kind of fact last here?" signal.
 */
export async function runDecayStats(): Promise<number> {
  const inf = config.validToInfinity;
  const rows = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (:LatticeNode)-[r:CONNECTION]->(:LatticeNode)
       WHERE r.valid_to <> $inf AND r.valid_to IS NOT NULL AND r.valid_from IS NOT NULL
       RETURN r.type AS type, coalesce(r.source_class, 'unknown') AS sourceClass,
              r.valid_from AS validFrom, r.valid_to AS validTo`,
      { inf }
    );
    return res.records.map((r) => ({
      type: r.get("type") as string,
      sourceClass: r.get("sourceClass") as string,
      validFrom: r.get("validFrom") as string,
      validTo: r.get("validTo") as string,
    }));
  });

  const byGroup = new Map<string, { type: string; sourceClass: string; lifespans: number[] }>();
  for (const r of rows) {
    const from = Date.parse(r.validFrom);
    const to = Date.parse(r.validTo);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
    const days = (to - from) / DAY_MS;
    const key = `${r.type}|${r.sourceClass}`;
    const g = byGroup.get(key) ?? { type: r.type, sourceClass: r.sourceClass, lifespans: [] };
    g.lifespans.push(days);
    byGroup.set(key, g);
  }

  let written = 0;
  for (const [key, g] of byGroup) {
    if (g.lifespans.length < config.decayMinSamples) continue;
    const medianDays = median(g.lifespans);
    await withSession((s) =>
      s.run(
        `MERGE (d:DecayStat { key: $key })
         SET d.type = $type, d.source_class = $sourceClass, d.median_days = $medianDays, d.n = $n, d.updated_at = $now`,
        { key, type: g.type, sourceClass: g.sourceClass, medianDays, n: g.lifespans.length, now: Date.now() }
      )
    );
    written += 1;
  }
  if (written > 0) log.info("decay stats updated", { groups: written });
  await refreshDecayCache();
  return written;
}

/** Load all decay stats (for the /decay endpoint and the confidence recency cache). */
export async function loadDecayStats(): Promise<DecayStat[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (d:DecayStat) WHERE coalesce(d.n, 0) >= $min
       RETURN d.key AS key, d.type AS type, d.source_class AS sourceClass, d.median_days AS medianDays, d.n AS n`,
      { min: config.decayMinSamples }
    );
    return res.records.map((r) => ({
      key: r.get("key") as string,
      type: r.get("type") as string,
      sourceClass: (r.get("sourceClass") ?? "unknown") as string,
      medianDays: Number(r.get("medianDays") ?? 0),
      n: Number(r.get("n") ?? 0),
    }));
  });
}

// In-memory cache of decay half-lives so confidence.ts can apply a per-(type,class) recency decay
// without a DB round-trip on every fact. Refreshed by runDecayStats and on first access.
let decayCache: Map<string, number> | null = null;

async function refreshDecayCache(): Promise<void> {
  try {
    const stats = await loadDecayStats();
    const m = new Map<string, number>();
    for (const s of stats) if (s.medianDays > 0) m.set(s.key, s.medianDays);
    decayCache = m;
  } catch {
    decayCache = decayCache ?? new Map();
  }
}

/**
 * The recency half-life (days) for a fact of a given (edge type, source class). Uses the measured
 * median lifespan when available, else the global fallback. Synchronous + cached so confidence scoring
 * (a hot, pure-ish path) never blocks; call refreshDecayCache()/runDecayStats() to update.
 */
export function decayHalflifeFor(type?: string | null, sourceClass?: string | null): number {
  if (decayCache && type) {
    const hit = decayCache.get(`${type}|${sourceClass ?? "unknown"}`);
    if (hit && hit > 0) return hit;
  }
  return config.recencyHalflifeDays;
}

/** Prime the decay cache at daemon startup (no-op safe if the DB is empty). */
export async function ensureDecayCache(): Promise<void> {
  if (decayCache === null) await refreshDecayCache();
}
