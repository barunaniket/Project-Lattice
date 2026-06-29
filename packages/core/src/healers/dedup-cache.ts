/**
 * Scope-before-load cache for the dedup healer's active-node set.
 *
 * The problem (soak finding, docs/subsystems/SCALE.md): readActiveNodes() returned EVERY active node
 * AND its embedding from Memgraph on every heal cycle. At 100k nodes × 1024-dim that is ~800MB
 * marshaled across the Bolt driver every 60s — the dominant steady-state cost — even when only a
 * handful of nodes changed since last cycle.
 *
 * The fix: keep the active NodeRows in-process and refresh by SCOPE. Each cycle we re-read only the
 * dirty scope nodes from the DB (the source of truth), upsert the active ones, evict any that became
 * tombstoned/vanished, and serve everything else from memory. A merge evicts its tombstoned duplicate
 * directly (it may be out of scope). A full re-warm every `dedupCacheRewarmCycles` cycles is a
 * self-correcting safety net, so no missed change can persist beyond a bounded window.
 *
 * Safety: the cache feeds ONLY the candidate pre-filter. The LLM judge AND the atomic merge still read
 * and verify against the live graph, so a transiently-stale entry can never cause a wrong mutation —
 * at worst one deferred or one extra judge call. Exactness: with a warm cache the node set is the same
 * one readActiveNodes() would return, so the candidate set is IDENTICAL — a pure I/O optimization.
 *
 * Concurrency: the heal loop is non-overlapping and only the dedup pass touches this module, so the
 * map is only ever mutated single-threaded from one place. Ingestion does NOT write through here — it
 * marks nodes dirty in the DB (as it already does), and the scoped refresh picks them up next cycle.
 */

import { withSession } from "../db.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";
import { prep } from "./dedup-prep.js";
import { upsertIndex, removeIndex, clearIndex, indexSize } from "./dedup-index.js";
import type { NodeRow } from "./dedup.js";

const log = createLogger("dedup-cache");

let cache = new Map<string, NodeRow>();
let warmed = false;
let cyclesSinceWarm = 0;

type Rec = { get: (k: string) => unknown };
function rowOf(r: Rec): NodeRow {
  return {
    id: r.get("id") as string,
    type: r.get("type") as string,
    label: r.get("label") as string,
    embedding: (r.get("embedding") as number[] | null) ?? null,
    createdAt: Number(r.get("createdAt") ?? 0),
  };
}

/** Full read of the active node set (warm-up, periodic re-warm, full pass, or cache disabled). */
async function fullRead(): Promise<NodeRow[]> {
  return withSession(async (session) => {
    const res = await session.run(`
      MATCH (n:LatticeNode)
      WHERE n.status = 'active'
      RETURN n.id AS id, n.type AS type, n.label AS label,
             n.embedding AS embedding, n.created_at AS createdAt
    `);
    return res.records.map(rowOf);
  });
}

async function warm(): Promise<NodeRow[]> {
  const rows = await fullRead();
  cache = new Map(rows.map((n) => [n.id, n]));
  warmed = true;
  cyclesSinceWarm = 0;
  // Rebuild the opt-in blocking index from scratch (prep + LSH-sign each node ONCE here, not every
  // cycle). Steady cycles only re-prep the scope nodes (refreshScope), so prep() stops scaling with n.
  if (config.dedupAnnEnabled) {
    clearIndex();
    for (const n of rows) if (n.embedding) upsertIndex(prep(n));
    log.info("dedup blocking index rebuilt", { size: indexSize() });
  }
  log.info("dedup cache warmed", { size: cache.size });
  return rows;
}

/** Refresh only the scope nodes from the DB: upsert the active ones, evict tombstoned/vanished ones. */
async function refreshScope(scope: Set<string>): Promise<void> {
  const ids = [...scope];
  if (ids.length === 0) return;
  const rows = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (n:LatticeNode)
       WHERE n.id IN $ids AND n.status = 'active'
       RETURN n.id AS id, n.type AS type, n.label AS label,
              n.embedding AS embedding, n.created_at AS createdAt`,
      { ids }
    );
    return res.records.map(rowOf);
  });
  const ann = config.dedupAnnEnabled;
  const stillActive = new Set(rows.map((n) => n.id));
  for (const n of rows) {
    cache.set(n.id, n);
    // Keep the index in step: re-prep + re-sign only the changed scope nodes (an active node with no
    // embedding can't be indexed — drop any stale entry for it).
    if (ann) n.embedding ? upsertIndex(prep(n)) : removeIndex(n.id);
  }
  // A scope id no longer returned-as-active (tombstoned by a merge, or deleted) drops out of both.
  for (const id of ids)
    if (!stillActive.has(id)) {
      cache.delete(id);
      if (ann) removeIndex(id);
    }
}

/**
 * The active node set for this dedup cycle.
 *  - cache disabled / cold / full pass (scope === null) → full DB read (and (re)warm).
 *  - otherwise → refresh only the dirty scope nodes, serve the rest from memory.
 * A full re-warm is forced every `dedupCacheRewarmCycles` cycles as a self-correcting safety net.
 */
export async function getActiveNodes(scope: Set<string> | null): Promise<NodeRow[]> {
  if (!config.dedupCacheEnabled) return fullRead();
  if (!warmed || scope === null) return warm();
  if (cyclesSinceWarm >= config.dedupCacheRewarmCycles) return warm();
  cyclesSinceWarm += 1;
  await refreshScope(scope);
  return [...cache.values()];
}

/** Evict ids merged away this cycle (their duplicate was tombstoned, possibly out of scope). */
export function evictFromCache(ids: string[]): void {
  const ann = config.dedupAnnEnabled;
  for (const id of ids) {
    cache.delete(id);
    if (ann) removeIndex(id);
  }
}

/** Clear the cache + blocking index. Call after a graph reset; tests use it to isolate state. */
export function resetDedupCache(): void {
  cache = new Map();
  warmed = false;
  cyclesSinceWarm = 0;
  clearIndex();
}

/** Telemetry for /metrics + the soak: size, warm state, and the embedding-dominated memory estimate. */
export function dedupCacheStats(): {
  enabled: boolean;
  warmed: boolean;
  size: number;
  estimatedBytes: number;
  cyclesSinceWarm: number;
  annIndexSize: number;
} {
  let bytes = 0;
  for (const n of cache.values()) bytes += (n.embedding?.length ?? 0) * 8 + (n.label?.length ?? 0) * 2 + 64;
  return {
    enabled: config.dedupCacheEnabled,
    warmed,
    size: cache.size,
    estimatedBytes: bytes,
    cyclesSinceWarm,
    annIndexSize: config.dedupAnnEnabled ? indexSize() : 0,
  };
}
