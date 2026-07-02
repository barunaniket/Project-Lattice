/**
 * Ontology learning / schema evolution (ROADMAP §2.1).
 *
 * The graph's type system is CLOSED-WORLD: fixed node/edge enums in the extractor. That protects
 * precision but means a genuinely new KIND of knowledge is invisible — worse, an unknown type in the
 * model's output used to fail the whole fragment parse. This module opens the world carefully:
 *
 *   CORE ontology      — the fixed enums below. Never change at runtime; everything (healers, skills,
 *                        constraints) can rely on them.
 *   PERIPHERY ontology — deployment-approved additions, stored as :OntologyType nodes. Approved types
 *                        are injected into the extraction prompt/schema and accepted by validation.
 *                        Membership is queryable (GET /ontology), so a periphery fact is always
 *                        distinguishable from a core one by its type name.
 *   PROPOSALS          — evidence, not guesses. When extraction emits a type outside core+periphery,
 *                        the node/edge is dropped (closed-world behavior preserved) but the type is
 *                        recorded as a :OntologyType proposal with a mention counter and an example —
 *                        "the model keeps wanting a Team node (37 mentions)" is a signal a human can
 *                        approve. Same propose/approve discipline as the pattern auditor: NOTHING is
 *                        auto-promoted.
 *
 * The periphery is held in an in-memory cache (warmed at daemon start, refreshed on approval) so the
 * extraction hot path never blocks on a DB read. Cold cache = empty periphery = exactly the legacy
 * closed-world behavior.
 */

import { withSession } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("ontology");

// The CORE type system. `extractor.ts` builds its zod enums from these — this module is the single
// source of truth so ontology never has to import the extractor (no cycle).
export const CORE_NODE_TYPES = ["Policy", "Condition", "Action", "Person", "System", "Process"] as const;
export const CORE_EDGE_TYPES = [
  "HAS_RULE",
  "TRIGGERS",
  "RESPONSIBLE_FOR",
  "DEPENDS_ON",
  "OVERRIDES",
  "IS_SUBCOMPONENT_OF",
  "INTERVENTION",
  "CONTRADICTS",
] as const;

export type OntologyKind = "node" | "edge";
export type OntologyTypeStatus = "proposed" | "approved" | "dismissed";

export interface OntologyTypeRecord {
  kind: OntologyKind;
  name: string;
  status: OntologyTypeStatus;
  rationale: string;
  example: string;
  mentions: number;
  proposedBy: string;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Name hygiene — a type name is a schema element, not free text.
// ---------------------------------------------------------------------------

const NODE_NAME = /^[A-Z][A-Za-z0-9]{1,39}$/; // PascalCase-ish, e.g. "Team", "Vendor"
const EDGE_NAME = /^[A-Z][A-Z0-9_]{1,39}$/; // UPPER_SNAKE, e.g. "WORKS_WITH"

/**
 * Normalize a candidate type name into canonical form, or null when it can't be a type name at all
 * (sentences, symbols, over-long strings — the garbage guard that keeps the proposal queue sane).
 */
export function normalizeTypeName(kind: OntologyKind, raw: string): string | null {
  const s = (raw ?? "").trim();
  if (!s || s.length > 60) return null;
  if (kind === "edge") {
    const up = s.toUpperCase().replace(/[\s-]+/g, "_");
    return EDGE_NAME.test(up) ? up : null;
  }
  const name = s.charAt(0).toUpperCase() + s.slice(1);
  return NODE_NAME.test(name) ? name : null;
}

function isCore(kind: OntologyKind, name: string): boolean {
  return kind === "node"
    ? (CORE_NODE_TYPES as readonly string[]).includes(name)
    : (CORE_EDGE_TYPES as readonly string[]).includes(name);
}

// ---------------------------------------------------------------------------
// Periphery cache (the extraction hot path reads this, never the DB)
// ---------------------------------------------------------------------------

let periphery: { node: Set<string>; edge: Set<string> } | null = null;

/** Load approved periphery types into the cache (no-op if already warm). */
export async function ensureOntologyCache(): Promise<void> {
  if (periphery !== null) return;
  await refreshOntologyCache();
}

/** Re-read approved periphery types from the store (called at startup and after an approval). */
export async function refreshOntologyCache(): Promise<void> {
  try {
    const next = { node: new Set<string>(), edge: new Set<string>() };
    await withSession(async (s) => {
      const r = await s.run(`MATCH (t:OntologyType { status: 'approved' }) RETURN t.kind AS kind, t.name AS name`);
      for (const rec of r.records) {
        const kind = rec.get("kind") as string;
        const name = rec.get("name") as string;
        if (kind === "node") next.node.add(name);
        else if (kind === "edge") next.edge.add(name);
      }
    });
    periphery = next;
    if (next.node.size + next.edge.size > 0) {
      log.info("periphery ontology loaded", { nodeTypes: next.node.size, edgeTypes: next.edge.size });
    }
  } catch (err) {
    // Fail-safe: keep whatever cache we had (or cold = core-only). Never let ontology break extraction.
    log.warn("ontology cache refresh failed", { err: (err as Error).message });
    if (periphery === null) periphery = { node: new Set(), edge: new Set() };
  }
}

/** Approved periphery type names (empty when the cache is cold — legacy closed-world behavior). */
export function peripheryTypes(): { node: string[]; edge: string[] } {
  return { node: [...(periphery?.node ?? [])].sort(), edge: [...(periphery?.edge ?? [])].sort() };
}

/** Is `t` a valid node type right now (core or approved periphery)? Sync — reads only the cache. */
export function knownNodeType(t: string): boolean {
  return (CORE_NODE_TYPES as readonly string[]).includes(t) || (periphery?.node.has(t) ?? false);
}

/** Is `t` a valid edge type right now (core or approved periphery)? Sync — reads only the cache. */
export function knownEdgeType(t: string): boolean {
  return (CORE_EDGE_TYPES as readonly string[]).includes(t) || (periphery?.edge.has(t) ?? false);
}

// ---------------------------------------------------------------------------
// Proposals — evidence from extraction drops + explicit proposals
// ---------------------------------------------------------------------------

export interface OntologyMention {
  kind: OntologyKind;
  name: string;
  /** A concrete instance the model produced (node label / edge description) — the reviewer's context. */
  example: string;
}

/**
 * Record unknown-type sightings from an extraction as proposal evidence. MERGEs one :OntologyType per
 * (kind, name) and bumps its mention counter — repeated sightings accumulate into a reviewable signal.
 * Garbage names (per normalizeTypeName) are silently skipped. Fail-safe: never throws into extraction.
 */
export async function recordOntologyMentions(mentions: OntologyMention[]): Promise<number> {
  const rows: Array<{ kind: string; name: string; example: string }> = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    const name = normalizeTypeName(m.kind, m.name);
    if (!name || isCore(m.kind, name)) continue;
    const key = `${m.kind}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ kind: m.kind, name, example: (m.example ?? "").slice(0, 200) });
  }
  if (rows.length === 0) return 0;
  try {
    await withSession((s) =>
      s.run(
        `UNWIND $rows AS row
         MERGE (t:OntologyType { kind: row.kind, name: row.name })
           ON CREATE SET t.status = 'proposed', t.rationale = '', t.example = row.example,
                         t.mentions = 0, t.proposed_by = 'extraction', t.created_at = timestamp()
         SET t.mentions = coalesce(t.mentions, 0) + 1, t.updated_at = timestamp()`,
        { rows }
      )
    );
    return rows.length;
  } catch (err) {
    log.warn("recordOntologyMentions failed", { err: (err as Error).message });
    return 0;
  }
}

/** Explicit human/tool proposal (POST /ontology/propose). Never downgrades an approved type. */
export async function proposeOntologyType(input: {
  kind: OntologyKind;
  name: string;
  rationale?: string;
  proposedBy?: string;
}): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const name = normalizeTypeName(input.kind, input.name);
  if (!name) {
    return {
      ok: false,
      error: `invalid ${input.kind} type name (nodes: PascalCase like "Team"; edges: UPPER_SNAKE like "WORKS_WITH")`,
    };
  }
  if (isCore(input.kind, name)) return { ok: false, error: `"${name}" is already a core ${input.kind} type` };
  await withSession((s) =>
    s.run(
      `MERGE (t:OntologyType { kind: $kind, name: $name })
       ON CREATE SET t.status = 'proposed', t.example = '', t.mentions = 0, t.created_at = timestamp()
       SET t.rationale = $rationale, t.proposed_by = $proposedBy, t.updated_at = timestamp()`,
      { kind: input.kind, name, rationale: input.rationale ?? "", proposedBy: input.proposedBy ?? "api" }
    )
  );
  log.info("ontology type proposed", { kind: input.kind, name });
  return { ok: true, name };
}

/**
 * Human review (POST /ontology/review): approve promotes the type into the live periphery (cache
 * refreshed — the very next extraction can use it); dismiss parks it (mentions keep accumulating, so
 * a wrongly-dismissed type can still make its case later).
 */
export async function reviewOntologyType(
  kind: OntologyKind,
  name: string,
  action: "approve" | "dismiss"
): Promise<boolean> {
  const canonical = normalizeTypeName(kind, name);
  if (!canonical) return false;
  const updated = await withSession(async (s) => {
    const r = await s.run(
      `MATCH (t:OntologyType { kind: $kind, name: $name })
       SET t.status = $status, t.updated_at = timestamp()
       RETURN t.name AS n`,
      { kind, name: canonical, status: action === "approve" ? "approved" : "dismissed" }
    );
    return r.records.length > 0;
  });
  if (updated) await refreshOntologyCache();
  return updated;
}

// ---------------------------------------------------------------------------
// Read API
// ---------------------------------------------------------------------------

function rowToRecord(props: Record<string, unknown>): OntologyTypeRecord {
  const status = props.status as string;
  return {
    kind: ((props.kind as string) === "edge" ? "edge" : "node") as OntologyKind,
    name: (props.name as string) ?? "",
    status: (status === "approved" || status === "dismissed" ? status : "proposed") as OntologyTypeStatus,
    rationale: (props.rationale as string) ?? "",
    example: (props.example as string) ?? "",
    mentions: Number(props.mentions ?? 0),
    proposedBy: (props.proposed_by as string) ?? "",
    updatedAt: Number(props.updated_at ?? 0),
  };
}

export interface OntologyView {
  core: { nodeTypes: string[]; edgeTypes: string[] };
  /** Approved periphery types — live in extraction right now. */
  periphery: OntologyTypeRecord[];
  /** Awaiting review, most-mentioned first (the strongest evidence on top). */
  proposals: OntologyTypeRecord[];
  dismissed: OntologyTypeRecord[];
}

export async function listOntology(): Promise<OntologyView> {
  const all = await withSession(async (s) => {
    const r = await s.run(`MATCH (t:OntologyType) RETURN t ORDER BY coalesce(t.mentions, 0) DESC, t.name`);
    return r.records.map((x) => rowToRecord(x.get("t").properties));
  });
  return {
    core: { nodeTypes: [...CORE_NODE_TYPES], edgeTypes: [...CORE_EDGE_TYPES] },
    periphery: all.filter((t) => t.status === "approved"),
    proposals: all.filter((t) => t.status === "proposed"),
    dismissed: all.filter((t) => t.status === "dismissed"),
  };
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Test helper: wipe the store and reset the cache to cold (core-only). */
export async function resetOntology(): Promise<void> {
  try {
    await withSession((s) => s.run(`MATCH (t:OntologyType) DETACH DELETE t`));
  } catch (err) {
    log.warn("resetOntology skipped", { err: (err as Error).message });
  }
  periphery = null;
}

/** Test helper: set the periphery cache directly (no DB) so pure tests can exercise the hot path. */
export function __setPeripheryForTest(p: { node?: string[]; edge?: string[] } | null): void {
  periphery = p === null ? null : { node: new Set(p.node ?? []), edge: new Set(p.edge ?? []) };
}
