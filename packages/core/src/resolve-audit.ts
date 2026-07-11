/**
 * Resolution audit log (Rudolfo Ceze §3, invariant I3: every mutation audited).
 *
 * The deterministic identity layer (`entity-resolution.ts`) remaps fragment nodes onto their canonical
 * entity BEFORE commit. Those remaps used to be log-only — a gap against I3 and, once comms connectors
 * start attaching anchors, an invisible identity spine. This module writes a `:ResolveEvent` per commit
 * that made an identity decision, mirroring `heal-audit.ts`:
 *
 *   - `remapped`   — fragment ids that collapsed onto an existing canonical entity, with the anchor keys
 *                    that matched (the "one real entity = one node" moment, made auditable).
 *   - `ambiguous`  — a node whose anchors matched MULTIPLE existing entities. The resolver never guesses;
 *                    the pair(s) are handed to the dedup backstop (§3.4) and recorded here for the trail.
 *   - `conflicts`  — an anchor the connector tried to register that is already owned by a DIFFERENT active
 *                    entity (the previously-silent `upsertExternalRefs` skip, now surfaced).
 *
 * The event is written in the SAME session as the commit (inside `graphMutationLock`), so the audit is
 * atomic with the identity decision it records. The log self-trims to the newest `resolveEventRetention`
 * so it can never grow unbounded with anchor-bearing traffic (the trim runs off-lock, best-effort).
 */

import { randomUUID } from "node:crypto";
import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";
import type { CypherRunner, RemapDetail, AmbiguousGroup, AnchorConflict } from "./entity-resolution.js";

const log = createLogger("resolve-audit");

export interface ResolveEventInput {
  /** The document/source that drove this commit (provenance ref, or "unknown"). */
  sourceRef: string | null;
  documentDate: string;
  /** Only 'strong-anchor' today; Tier-2 SAME_AS merges audit through :HealEvent, not here. */
  method: string;
  resolved: number;
  ambiguous: number;
  remap: RemapDetail[];
  ambiguousGroups: AmbiguousGroup[];
  conflicts: AnchorConflict[];
}

// In-memory counters for /metrics — cheap, ephemeral, reset on restart (like entityLinkingStats).
const stats = {
  events: 0,
  resolved: 0,
  ambiguous: 0,
  conflicts: 0,
  lastEventAt: 0,
};

/**
 * Record a :ResolveEvent inside the caller's (in-lock) session, atomic with the commit it describes.
 * Returns the event id. Detail lists are JSON-encoded (like :HealEvent's before/after) so a reader can
 * reconstruct exactly what resolved. Only call when there is something to record (resolved/ambiguous/
 * conflicts all zero ⇒ don't write — today's anchor-less traffic stays a pure no-op).
 */
export async function recordResolveEvent(session: CypherRunner, ev: ResolveEventInput): Promise<string> {
  const id = "resolve_" + randomUUID();
  const ts = Date.now();
  await session.run(
    `CREATE (e:ResolveEvent {
       id: $id, method: $method, source_ref: $sourceRef, document_date: $documentDate, ts: $ts,
       resolved: $resolved, ambiguous: $ambiguous, conflicts: $conflicts,
       remap_json: $remapJson, ambiguous_json: $ambiguousJson, conflicts_json: $conflictsJson
     })`,
    {
      id,
      method: ev.method,
      sourceRef: ev.sourceRef ?? "unknown",
      documentDate: ev.documentDate ?? "",
      ts,
      resolved: ev.resolved,
      ambiguous: ev.ambiguous,
      conflicts: ev.conflicts.length,
      remapJson: JSON.stringify(ev.remap ?? []),
      ambiguousJson: JSON.stringify(ev.ambiguousGroups ?? []),
      conflictsJson: JSON.stringify(ev.conflicts ?? []),
    }
  );
  stats.events += 1;
  stats.resolved += ev.resolved;
  stats.ambiguous += ev.ambiguous;
  stats.conflicts += ev.conflicts.length;
  stats.lastEventAt = ts;
  // Self-trim off the hot path (a fresh session, not the commit's) so the lock never waits on it.
  if (stats.events % 200 === 0) void trimResolveEvents().catch(() => {});
  return id;
}

/** Keep only the newest `resolveEventRetention` events. Best-effort maintenance, run off-lock. */
export async function trimResolveEvents(): Promise<void> {
  const keep = Math.max(0, Math.floor(config.resolveEventRetention));
  await withSession((s) =>
    // SKIP must be an inlined integer literal in Memgraph (the driver sends JS numbers as floats).
    s.run(`MATCH (e:ResolveEvent) WITH e ORDER BY e.ts DESC SKIP ${keep} DETACH DELETE e`)
  );
}

export interface ResolveEventRecord {
  id: string;
  method: string;
  sourceRef: string | null;
  documentDate: string | null;
  ts: number | null;
  resolved: number;
  ambiguous: number;
  conflicts: number;
  remap: RemapDetail[];
  ambiguousGroups: AmbiguousGroup[];
  conflictDetail: AnchorConflict[];
}

/** Read the newest resolve events (for debugging / a future /resolve/events surface). */
export async function getRecentResolveEvents(limit = 50): Promise<ResolveEventRecord[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `MATCH (e:ResolveEvent) RETURN e ORDER BY e.ts DESC LIMIT ${Math.floor(limit)}`
    );
    return res.records.map((r) => {
      const e = (r.get("e") as { properties: Record<string, unknown> }).properties;
      const parse = <T>(v: unknown): T[] => {
        try {
          return v ? (JSON.parse(v as string) as T[]) : [];
        } catch {
          return [];
        }
      };
      return {
        id: e.id as string,
        method: (e.method as string) ?? "strong-anchor",
        sourceRef: (e.source_ref as string) ?? null,
        documentDate: (e.document_date as string) ?? null,
        ts: e.ts != null ? Number(e.ts) : null,
        resolved: Number(e.resolved ?? 0),
        ambiguous: Number(e.ambiguous ?? 0),
        conflicts: Number(e.conflicts ?? 0),
        remap: parse<RemapDetail>(e.remap_json),
        ambiguousGroups: parse<AmbiguousGroup>(e.ambiguous_json),
        conflictDetail: parse<AnchorConflict>(e.conflicts_json),
      };
    });
  });
}

/** Observability snapshot for /metrics — cumulative since process start. */
export function resolutionStats(): {
  events: number;
  resolved: number;
  ambiguous: number;
  conflicts: number;
  lastEventAt: number;
} {
  return { ...stats };
}

/** Test helper: reset the in-memory counters. */
export function __resetResolutionStats(): void {
  stats.events = 0;
  stats.resolved = 0;
  stats.ambiguous = 0;
  stats.conflicts = 0;
  stats.lastEventAt = 0;
}
