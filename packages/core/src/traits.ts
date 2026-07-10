/**
 * Behavioral trait registry — the roles/traits domain-generality unlock.
 *
 * Healers used to key off specific edge-type NAMES (timeline looked for 'RESPONSIBLE_FOR', causal for
 * 'INTERVENTION'), which makes the reasoning blind to any new domain's types. A TRAIT is a behavioral
 * capability an edge type carries — "does this type behave like a supersession / a causal trigger / a
 * dependency?" — so a healer asks for a CAPABILITY and gets the set of edge-type NAMES that provide it.
 * A new domain's `DEPRECATES` edge then inherits timeline-healing the moment it's tagged, with NO
 * healer code change.
 *
 * v0 ships a HARDCODED core map that reproduces today's behavior EXACTLY. The in-memory cache mirrors
 * ontology.ts's periphery cache (module-level `let ... | null`, ensure/refresh, sync accessors) so a
 * future DB/periphery-sourced trait map is a drop-in behind the SAME accessors — no healer changes.
 *
 * SAFETY: `edgeTypesWithTrait` only ever returns names that (a) match the edge-name regex and (b) are a
 * known edge type (core or approved periphery). A learned/garbage type can therefore never smuggle a
 * DESTRUCTIVE trait (SINGLE_HOLDER / CAUSAL_TRIGGER / PROPAGATES_IMPACT / OWNERSHIP / ASYMMETRIC) into a
 * healer's Cypher. In v0 the map is core-only, so nothing but the fixed core carries any trait. When a
 * DB-backed source lands (a later phase), destructive traits on LEARNED types MUST require human
 * review — never auto-adopt. (ARGUMENTATIVE is non-destructive: it only EXCLUDES a type from healing.)
 */

import { CORE_EDGE_TYPES, knownEdgeType } from "./ontology.js";
import { createLogger } from "./logger.js";

const log = createLogger("traits");

export type EdgeTrait =
  | "SINGLE_HOLDER" // target holds ≤1 active edge of this type (ownership cardinality) — timeline source-pattern
  | "OWNERSHIP" // identifies an accountable owner — impact owner lookup, reasoner ownership rule
  | "CAUSAL_TRIGGER" // a deliberate change / intervention — causal cause side
  | "PROPAGATES_IMPACT" // dependency direction impact/change flows along — causal propagation, impact blast radius
  | "ARGUMENTATIVE" // stated disagreement; excluded from supersession/redundancy healing (non-destructive)
  | "ASYMMETRIC" // directional relation whose reciprocal is a logical conflict — contradiction detector
  | "TRANSITIVE" // composes transitively (A→B, B→C ⟹ A→C) — reasoner transitive inference
  | "CONTAINMENT"; // hierarchical parent/child — reasoner ownership-through-hierarchy

/**
 * The hardcoded CORE edge-type → traits map. Reproduces today's healer behavior byte-for-byte:
 *   RESPONSIBLE_FOR    -> SINGLE_HOLDER (timeline source-pattern), OWNERSHIP (impact/reasoner)
 *   INTERVENTION       -> CAUSAL_TRIGGER (causal cause side)
 *   DEPENDS_ON         -> PROPAGATES_IMPACT (causal/impact), ASYMMETRIC (contradiction), TRANSITIVE (reasoner)
 *   IS_SUBCOMPONENT_OF -> PROPAGATES_IMPACT (causal/impact), ASYMMETRIC (contradiction), CONTAINMENT (reasoner)
 *   OVERRIDES          -> ASYMMETRIC (contradiction)
 *   CONTRADICTS        -> ARGUMENTATIVE (timeline + redundancy exclusion)
 *   HAS_RULE, TRIGGERS -> (no behavioral traits today)
 */
const CORE_EDGE_TRAITS: Readonly<Record<string, readonly EdgeTrait[]>> = {
  RESPONSIBLE_FOR: ["SINGLE_HOLDER", "OWNERSHIP"],
  INTERVENTION: ["CAUSAL_TRIGGER"],
  DEPENDS_ON: ["PROPAGATES_IMPACT", "ASYMMETRIC", "TRANSITIVE"],
  IS_SUBCOMPONENT_OF: ["PROPAGATES_IMPACT", "ASYMMETRIC", "CONTAINMENT"],
  OVERRIDES: ["ASYMMETRIC"],
  CONTRADICTS: ["ARGUMENTATIVE"],
};

/**
 * Per-edge-type SPECIFICITY for redundancy tie-breaking (higher = more specific, wins). Reproduces the
 * old ordered `TYPE_PRIORITY` array in redundancy.ts (OVERRIDES most specific … DEPENDS_ON least).
 * Unlisted types default to 0 (least specific), matching the old "not found → lowest priority" behavior.
 */
const CORE_EDGE_SPECIFICITY: Readonly<Record<string, number>> = {
  OVERRIDES: 6,
  RESPONSIBLE_FOR: 5,
  HAS_RULE: 4,
  IS_SUBCOMPONENT_OF: 3,
  TRIGGERS: 2,
  DEPENDS_ON: 1,
};

// Edge-name hygiene — same shape as ontology.ts. A trait-carrying name must be a valid schema element
// AND a known edge type before it can be inlined/bound into Cypher.
const EDGE_NAME = /^[A-Z][A-Z0-9_]{1,39}$/;

// In-memory cache, mirroring ontology.ts's `periphery`. Cold = null. v0 seeds the core map; a future DB
// source overwrites these in refreshTraitCache() without touching any accessor or healer.
let traits: Record<string, readonly EdgeTrait[]> | null = null;
let specificity: Record<string, number> | null = null;

/** Warm the trait cache (no-op if already warm). Call at daemon start, alongside ensureOntologyCache. */
export async function ensureTraitCache(): Promise<void> {
  if (traits !== null) return;
  await refreshTraitCache();
}

/** (Re)load the trait map. v0: seed the hardcoded core map. Async so a DB read is a drop-in later. */
export async function refreshTraitCache(): Promise<void> {
  traits = { ...CORE_EDGE_TRAITS };
  specificity = { ...CORE_EDGE_SPECIFICITY };
  log.info("trait registry loaded", { edgeTypes: Object.keys(traits).length });
}

/** The active trait map — warm cache, or the correct CORE map when cold (never empty/wrong). */
function activeTraits(): Record<string, readonly EdgeTrait[]> {
  return traits ?? CORE_EDGE_TRAITS;
}

// A name is safe to inline into Cypher only if it's a real edge type (core or approved periphery). In
// v0 every trait name is core, so this is always true — but the guard is what keeps a future DB-sourced
// trait map from injecting an unvalidated string into a healer query.
function isKnownEdgeName(name: string): boolean {
  try {
    return (CORE_EDGE_TYPES as readonly string[]).includes(name) || knownEdgeType(name);
  } catch {
    return (CORE_EDGE_TYPES as readonly string[]).includes(name);
  }
}

/**
 * Edge type names that carry `trait` — sorted, deduped, and VALIDATED (regex + known edge type). Safe
 * to bind/inline into Cypher: every returned name is a real schema element, never raw input. In v0 all
 * returned names are `CORE_EDGE_TYPES` literals, so the healers see exactly the arrays they hardcoded.
 */
export function edgeTypesWithTrait(trait: EdgeTrait): string[] {
  const out = new Set<string>();
  for (const [name, ts] of Object.entries(activeTraits())) {
    if (!ts.includes(trait)) continue;
    if (!EDGE_NAME.test(name)) continue; // schema-element hygiene
    if (!isKnownEdgeName(name)) continue; // core or approved periphery only
    out.add(name);
  }
  return [...out].sort();
}

/** Does edge type `type` carry `trait`? (Sync — reads only the cache.) */
export function edgeTypeHasTrait(type: string, trait: EdgeTrait): boolean {
  return (activeTraits()[type] ?? []).includes(trait);
}

/** Redundancy tie-break specificity (higher wins); unlisted types default to 0. */
export function edgeSpecificity(type: string): number {
  return (specificity ?? CORE_EDGE_SPECIFICITY)[type] ?? 0;
}

/** Test hook — set the trait map directly (mirrors ontology.__setPeripheryForTest). null = cold. */
export function __setTraitsForTest(map: Record<string, readonly EdgeTrait[]> | null): void {
  traits = map;
  if (map === null) specificity = null;
}
