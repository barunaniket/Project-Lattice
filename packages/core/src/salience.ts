/**
 * Dynamic salience — a time-decaying attention signal over entities (CHARLES_MINSKY §5, the one
 * mechanism cheap and scale-agnostic enough to land early).
 *
 * Salience answers "what is the company focused on RIGHT NOW?" — not what's true (confidence), not
 * who's trustworthy (authority). Two signals feed it: MENTIONS (a commit touched the entity) and
 * QUERIES (a retrieval hit the entity). Each is an exponentially-decayed counter (half-life
 * `salienceHalflifeHours`), so attention fades on its own — no sweeper loop, decay is applied lazily
 * at read/write time.
 *
 * Deliberately ephemeral and side-effect-free:
 *   - In-memory only (a restart forgets attention — it's about NOW, not history). No DB, no audit.
 *   - NEVER used in a mutation decision. Salience modulates attention/ranking, not truth: a
 *     high-salience false fact gets looked at more, not believed more.
 *   - Bounded: at most `salienceMaxTracked` entities; the least salient is evicted on overflow.
 */

import { config } from "./config.js";

interface SalienceEntry {
  mention: number;
  query: number;
  updatedAt: number;
}

const state = new Map<string, SalienceEntry>();

// Spike detection compares current scores against a snapshot taken at most once per window.
let snapshot = new Map<string, number>();
let snapshotAt = 0;
const SPIKE_WINDOW_MS = 60 * 60_000;

function halflifeMs(): number {
  return Math.max(1, config.salienceHalflifeHours) * 60 * 60_000;
}

/** Decay an entry's counters to `now` (lazy — called on every touch/read of the entry). */
function decayed(e: SalienceEntry, now: number): SalienceEntry {
  const dt = now - e.updatedAt;
  if (dt <= 0) return e;
  const factor = Math.pow(2, -dt / halflifeMs());
  return { mention: e.mention * factor, query: e.query * factor, updatedAt: now };
}

function rawScore(e: SalienceEntry, now: number): number {
  const d = decayed(e, now);
  return config.salienceMentionWeight * d.mention + config.salienceQueryWeight * d.query;
}

function bump(id: string, kind: "mention" | "query", now: number): void {
  const prev = state.get(id);
  const e = prev ? decayed(prev, now) : { mention: 0, query: 0, updatedAt: now };
  if (kind === "mention") e.mention += 1;
  else e.query += 1;
  e.updatedAt = now;
  state.set(id, e);

  // Bounded memory: evict the least salient entry when over cap (rare, O(n) only on overflow).
  if (state.size > config.salienceMaxTracked) {
    let worstId: string | null = null;
    let worst = Infinity;
    for (const [k, v] of state) {
      const s = rawScore(v, now);
      if (s < worst) {
        worst = s;
        worstId = k;
      }
    }
    if (worstId !== null) state.delete(worstId);
  }
}

/** A commit touched these entities (called from the commit path — pure in-memory, never throws). */
export function recordMentions(ids: string[], now = Date.now()): void {
  for (const id of new Set(ids)) if (id) bump(id, "mention", now);
}

/** A retrieval surfaced these entities as seed hits (called from retrieve()). */
export function recordQueryHits(ids: string[], now = Date.now()): void {
  for (const id of new Set(ids)) if (id) bump(id, "query", now);
}

export interface SalienceView {
  id: string;
  /** 0..1, normalized against the currently most-salient entity. */
  salience: number;
  /** Decayed raw signal components (for the breakdown view). */
  mentions: number;
  queries: number;
}

/** The top-n most salient entities right now, normalized 0..1 against the leader. */
export function topSalient(n = 50, now = Date.now()): SalienceView[] {
  const rows: Array<{ id: string; raw: number; d: SalienceEntry }> = [];
  for (const [id, e] of state) {
    const raw = rawScore(e, now);
    if (raw < 0.01) {
      state.delete(id); // fully faded — housekeeping piggybacks on reads
      continue;
    }
    rows.push({ id, raw, d: decayed(e, now) });
  }
  rows.sort((a, b) => b.raw - a.raw || a.id.localeCompare(b.id));
  const max = rows[0]?.raw ?? 1;
  return rows.slice(0, Math.max(1, n)).map((r) => ({
    id: r.id,
    salience: +(r.raw / max).toFixed(4),
    mentions: +r.d.mention.toFixed(3),
    queries: +r.d.query.toFixed(3),
  }));
}

/** One entity's current salience (0 when untracked/faded). */
export function salienceOf(id: string, now = Date.now()): number {
  const e = state.get(id);
  if (!e) return 0;
  const all = topSalient(Number.MAX_SAFE_INTEGER, now);
  return all.find((r) => r.id === id)?.salience ?? 0;
}

/**
 * Entities whose normalized salience rose by >= `salienceSpikeThreshold` since the last snapshot
 * (refreshed at most once per hour, lazily) — "what suddenly got hot".
 */
export function salienceSpikes(now = Date.now()): Array<SalienceView & { delta: number }> {
  const current = topSalient(Number.MAX_SAFE_INTEGER, now);
  const spikes = current
    .map((r) => ({ ...r, delta: +(r.salience - (snapshot.get(r.id) ?? 0)).toFixed(4) }))
    .filter((r) => r.delta >= config.salienceSpikeThreshold)
    .sort((a, b) => b.delta - a.delta);
  if (now - snapshotAt >= SPIKE_WINDOW_MS) {
    snapshot = new Map(current.map((r) => [r.id, r.salience]));
    snapshotAt = now;
  }
  return spikes;
}

/** Test/reset helper. */
export function resetSalience(): void {
  state.clear();
  snapshot = new Map();
  snapshotAt = 0;
}
