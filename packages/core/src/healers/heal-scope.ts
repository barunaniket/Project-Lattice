/**
 * Dirty-set tracking for incremental healing.
 *
 * Ingestion marks the nodes it touches (`heal_dirty = true`); each heal cycle computes the dirty
 * region (those nodes + their 1-hop neighbours, since a new edge on A can create a duplicate or
 * contradiction with A's OTHER neighbours), judges only candidates inside it, then clears the flag.
 * Healer mutations re-mark their affected nodes so cascading heals propagate across cycles.
 */

import { withSession } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger("heal-scope");

// If more nodes than this are dirty (e.g. just after a bulk backfill), a full scan is simpler than
// carrying a giant scope set around — fall back to full.
const FULL_SCAN_THRESHOLD = 1500;

/** Mark nodes as needing a heal look. Called by ingestion commit and by healer mutations. */
export async function markNodesDirty(ids: string[]): Promise<void> {
  const clean = ids.filter(Boolean);
  if (clean.length === 0) return;
  try {
    await withSession((s) =>
      s.run(`MATCH (n:LatticeNode) WHERE n.id IN $ids SET n.heal_dirty = true`, { ids: clean })
    );
  } catch (err) {
    // Non-fatal: worst case a change waits for the next full pass.
    log.debug("markNodesDirty failed", { err: (err as Error).message });
  }
}

export interface DirtyScope {
  /** Node ids to examine: dirty nodes + neighbours. `null` = full scan; empty Set = nothing to do. */
  scope: Set<string> | null;
  /** The dirty nodes themselves (cleared at end of cycle). */
  dirty: string[];
}

/** Compute the region to heal this cycle. */
export async function computeDirtyScope(): Promise<DirtyScope> {
  return withSession(async (s) => {
    const dirtyRes = await s.run(`MATCH (n:LatticeNode) WHERE n.heal_dirty = true RETURN n.id AS id`);
    const dirty = dirtyRes.records.map((r) => r.get("id") as string);
    if (dirty.length === 0) return { scope: new Set<string>(), dirty }; // nothing changed
    if (dirty.length >= FULL_SCAN_THRESHOLD) return { scope: null, dirty }; // too big -> full scan
    const neighRes = await s.run(
      `MATCH (n:LatticeNode)-[:CONNECTION]-(m:LatticeNode) WHERE n.id IN $dirty RETURN collect(DISTINCT m.id) AS ids`,
      { dirty }
    );
    const neighbors = (neighRes.records[0]?.get("ids") ?? []) as string[];
    return { scope: new Set<string>([...dirty, ...neighbors]), dirty };
  });
}

/** Clear the dirty flag on the nodes examined this cycle. */
export async function clearDirty(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    await withSession((s) =>
      s.run(`MATCH (n:LatticeNode) WHERE n.id IN $ids SET n.heal_dirty = false`, { ids })
    );
  } catch (err) {
    log.debug("clearDirty failed", { err: (err as Error).message });
  }
}
