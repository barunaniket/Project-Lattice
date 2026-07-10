/**
 * Entity Resolution — the identity layer (Rudolfo Ceze §3, invariant I6: one real entity = one node,
 * resolved BEFORE commit).
 *
 * DETERMINISTIC TIER (this module, v1). Before a fragment is committed, every node carrying a STRONG
 * external identifier (email / slack_uid / crm_id / …) is resolved to its canonical `:LatticeNode` via
 * the `:ExternalRef` unique index. A shared anchor means "the same real entity" — no LLM, 100% precision.
 * The node's fragment id is remapped to the canonical id and its edges are redirected, so a duplicate is
 * never minted. Nodes with NO external_refs flow through untouched — this is a **no-op for all of today's
 * extraction traffic**, so the change is additive and behavior-preserving.
 *
 * Identity index: `(:ExternalRef {key})-[:IDENTIFIES]->(:LatticeNode)`, `key = "reftype:value"`
 * (normalized), `ExternalRef.key` UNIQUE — so one anchor identifies exactly one entity, DB-enforced.
 *
 * SAFETY. We merge ONLY on a shared strong anchor. We NEVER merge on label/embedding similarity here —
 * that is the judge-gated Tier 2 (a later ship). Two entities holding *different* strong anchors are
 * never merged (no shared key ⇒ no merge, by construction). If one node's anchors point at MULTIPLE
 * existing entities, that is ambiguous (the graph already holds duplicates): we do NOT guess — we leave
 * it for the dedup healer and log it. The later tiers (judge, human-defer) and the `:Mention`/`:Entity`
 * split build on this deterministic core.
 */

import { createLogger } from "./logger.js";
import type { GraphFragment } from "./extractor.js";

const log = createLogger("entity-resolution");

/** Minimal structural type for a Memgraph session (avoids coupling to the driver's Session type here). */
export interface CypherRunner {
  run(query: string, params?: Record<string, unknown>): Promise<{ records: Array<{ get(key: string): unknown }> }>;
}

// Whitelisted STRONG-anchor ref types. A type not on this list is ignored (never an identity anchor) —
// this is the guard that keeps an LLM-hallucinated or malformed "external_ref" out of the identity index.
export const STRONG_REF_TYPES = new Set([
  "email",
  "slack_uid",
  "crm_id",
  "github_login",
  "employee_id",
  "domain",
  "phone",
]);

const REF_VALUE = /^\S+$/; // non-empty, no whitespace

/** Normalize a (type, value) pair into a canonical `"type:value"` anchor key, or null if not a valid anchor. */
export function normalizeRef(type: string, value: string): string | null {
  const t = (type ?? "").trim().toLowerCase();
  const v = (value ?? "").trim().toLowerCase();
  if (!STRONG_REF_TYPES.has(t) || !v || !REF_VALUE.test(v)) return null;
  return `${t}:${v}`;
}

/** Normalize a raw `"type:value"` key (as carried on a fragment node's `external_refs`) → canonical or null. */
export function normalizeRefKey(raw: string): string | null {
  const i = (raw ?? "").indexOf(":");
  if (i <= 0) return null;
  return normalizeRef(raw.slice(0, i), raw.slice(i + 1));
}

/** The canonical, deduped, VALIDATED anchor keys a fragment node carries. */
export function nodeRefKeys(node: { external_refs?: string[] }): string[] {
  if (!node.external_refs?.length) return [];
  const out = new Set<string>();
  for (const raw of node.external_refs) {
    const k = normalizeRefKey(raw);
    if (k) out.add(k);
  }
  return [...out];
}

export interface RemapResult {
  /** fragmentNodeId -> canonicalEntityId, only for nodes that actually resolved to an EXISTING entity. */
  remap: Map<string, string>;
  ambiguous: number;
}

/**
 * PURE (unit-testable): given fragment nodes + a map (anchor key -> existing canonical entity id),
 * compute the id remap. A node whose anchors point at exactly ONE existing entity resolves to it; zero ⇒
 * a new node (no remap); multiple distinct entities ⇒ ambiguous (no remap — leave to the dedup healer).
 */
export function computeIdentityRemap(
  nodes: Array<{ id: string; external_refs?: string[] }>,
  refToEntity: Map<string, string>
): RemapResult {
  const remap = new Map<string, string>();
  let ambiguous = 0;
  for (const n of nodes) {
    const keys = nodeRefKeys(n);
    if (keys.length === 0) continue;
    const hits = new Set<string>();
    for (const k of keys) {
      const e = refToEntity.get(k);
      if (e) hits.add(e);
    }
    if (hits.size === 1) {
      const canonical = [...hits][0];
      if (canonical !== n.id) remap.set(n.id, canonical);
    } else if (hits.size > 1) {
      ambiguous++;
      log.warn("ambiguous identity anchors (node matches multiple entities); deferring to dedup healer", {
        node: n.id,
        entities: [...hits],
      });
    }
  }
  return { remap, ambiguous };
}

/** Apply an id remap to a fragment IN PLACE: collapse nodes onto their canonical id (unioning refs) + redirect edges. */
export function applyRemap(fragment: GraphFragment, remap: Map<string, string>): void {
  if (remap.size === 0) return;
  const canon = (id: string): string => remap.get(id) ?? id;
  // Collapse duplicate fragment nodes that now share a canonical id, unioning their external_refs.
  const byId = new Map<string, GraphFragment["nodes"][number]>();
  for (const n of fragment.nodes) {
    const id = canon(n.id);
    const existing = byId.get(id) as (GraphFragment["nodes"][number] & { external_refs?: string[] }) | undefined;
    if (existing) {
      const refs = new Set([...(existing.external_refs ?? []), ...((n as { external_refs?: string[] }).external_refs ?? [])]);
      (existing as { external_refs?: string[] }).external_refs = [...refs];
    } else {
      byId.set(id, { ...n, id });
    }
  }
  fragment.nodes = [...byId.values()];
  for (const e of fragment.edges) {
    e.source = canon(e.source);
    e.target = canon(e.target);
  }
}

/** Look up existing canonical entities for the given anchor keys via the `:ExternalRef` identity index. */
async function lookupRefs(session: CypherRunner, keys: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (keys.length === 0) return map;
  const res = await session.run(
    `UNWIND $keys AS k
     MATCH (x:ExternalRef { key: k })-[:IDENTIFIES]->(n:LatticeNode)
     WHERE n.status = 'active'
     RETURN k AS key, n.id AS id`,
    { keys }
  );
  for (const r of res.records) map.set(r.get("key") as string, r.get("id") as string);
  return map;
}

/**
 * Deterministic pre-commit resolution. Reads the identity index, computes the remap, and applies it to
 * the fragment IN PLACE. A single cheap guard makes this a no-op when no node carries an anchor (today's
 * traffic). Runs inside the caller's session (and therefore inside `graphMutationLock`) so read+remap is
 * atomic with the commit that follows.
 */
export async function resolveFragmentIdentity(
  session: CypherRunner,
  fragment: GraphFragment
): Promise<{ resolved: number; ambiguous: number }> {
  const allKeys = new Set<string>();
  for (const n of fragment.nodes) for (const k of nodeRefKeys(n as { external_refs?: string[] })) allKeys.add(k);
  if (allKeys.size === 0) return { resolved: 0, ambiguous: 0 };
  const refToEntity = await lookupRefs(session, [...allKeys]);
  const { remap, ambiguous } = computeIdentityRemap(fragment.nodes as Array<{ id: string; external_refs?: string[] }>, refToEntity);
  applyRemap(fragment, remap);
  if (remap.size > 0 || ambiguous > 0) log.info("entity resolution (deterministic)", { resolved: remap.size, ambiguous });
  return { resolved: remap.size, ambiguous };
}

/**
 * After nodes are committed, register each committed node's anchors in the identity index:
 * `(:ExternalRef {key})-[:IDENTIFIES]->(:LatticeNode)` + the denormalized `n.external_refs` list.
 * Idempotent (MERGE). One-anchor-one-entity is preserved: an anchor already owned by a DIFFERENT entity
 * is skipped (only reached in the ambiguous case, which the resolver deliberately did not remap).
 */
export async function upsertExternalRefs(session: CypherRunner, fragment: GraphFragment): Promise<void> {
  const rows: Array<{ id: string; keys: string[] }> = [];
  for (const n of fragment.nodes) {
    const keys = nodeRefKeys(n as { external_refs?: string[] });
    if (keys.length) rows.push({ id: n.id, keys });
  }
  if (rows.length === 0) return;
  await session.run(
    `UNWIND $rows AS row
     MATCH (n:LatticeNode { id: row.id })
     UNWIND row.keys AS key
       MERGE (x:ExternalRef { key: key })
       WITH n, x, key
       OPTIONAL MATCH (x)-[:IDENTIFIES]->(owner:LatticeNode)
       WITH n, x, key, owner
       WHERE owner IS NULL OR owner.id = n.id
       MERGE (x)-[:IDENTIFIES]->(n)
       SET n.external_refs = CASE WHEN key IN coalesce(n.external_refs, [])
                                  THEN n.external_refs ELSE coalesce(n.external_refs, []) + key END`,
    { rows }
  );
}
