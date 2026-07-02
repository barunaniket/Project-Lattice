/**
 * Formal integrity constraints (ROADMAP §2.5) — SHACL-like business rules, declarative and data-driven.
 *
 * The integrity healer repairs three HARDCODED structural violations (dangling / self-loop / bad
 * window). This layer lets a deployment define its own conformance rules as `:IntegrityConstraint`
 * nodes — "every System must have an owner", "a Person must never DEPENDS_ON a Person" — checked on
 * a daemon loop against the live graph.
 *
 * Two disciplines keep this invariant-safe:
 *   1. REPORT, never repair. A business-rule violation ("Payment Gateway has no owner") has no safe
 *      automatic fix — the missing fact lives in the company, not the graph. Violations are written
 *      as `:ConstraintViolation` records (own store, world graph untouched) that auto-RESOLVE when a
 *      later sweep finds the rule satisfied. The system proposes; a human supplies the fix.
 *   2. Declarative + whitelisted, never raw Cypher (the `skills/steps.ts` philosophy). A rule is a
 *      small JSON object; node/edge types are validated against the ontology and bound as query
 *      params, so a constraint can never inject query shapes.
 *
 * Division of labor with `cardinality.ts`: single-holder MAX-cardinality ("one active owner per
 * system") already exists as `:CardinalityConstraint` + commit-time breach detection + timeline-healer
 * RESOLUTION, because exceeding a max is a strong ownership-transfer signal worth healing. This module
 * covers the report-only rule kinds (required_edge / forbidden_edge) and exposes BOTH stores through
 * one governance surface (GET /constraints), so a deployment defines all its rules in one place.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withSession } from "../db.js";
import { config } from "../config.js";
import { ALLOWED_NODE_TYPES, ALLOWED_EDGE_TYPES } from "../extractor.js";
import { ensureCardinalityCache } from "../cardinality.js";
import { createLogger } from "../logger.js";

const log = createLogger("constraints");

// ---------------------------------------------------------------------------
// Rule language (declarative, whitelisted)
// ---------------------------------------------------------------------------

const nodeTypeField = z.string().min(1);
const edgeTypeField = z.string().min(1);

/** Every active node of `nodeType` must have >=1 active CONNECTION of `edgeType` in `direction`. */
const RequiredEdgeRule = z.object({
  kind: z.literal("required_edge"),
  nodeType: nodeTypeField,
  edgeType: edgeTypeField,
  direction: z.enum(["in", "out"]),
});

/** No active CONNECTION of `edgeType` may run sourceType -> targetType ('*' = any type). */
const ForbiddenEdgeRule = z.object({
  kind: z.literal("forbidden_edge"),
  sourceType: nodeTypeField,
  targetType: nodeTypeField,
  edgeType: edgeTypeField,
});

/**
 * Max active edges of `edgeType` into a target of `targetType` ('*' = any). NOT report-only: this
 * kind is delegated to the existing `:CardinalityConstraint` store (commit-time breach detection +
 * judge-gated healing in `healers/timeline.ts`) — accepted here so ONE API covers all rule kinds.
 */
const CardinalityMaxRule = z.object({
  kind: z.literal("cardinality_max"),
  targetType: nodeTypeField,
  edgeType: edgeTypeField,
  maxActive: z.number().int().min(1),
});

export const ConstraintRuleSchema = z.discriminatedUnion("kind", [
  RequiredEdgeRule,
  ForbiddenEdgeRule,
  CardinalityMaxRule,
]);
export type ConstraintRule = z.infer<typeof ConstraintRuleSchema>;

export type ConstraintSeverity = "error" | "warning";

export interface IntegrityConstraint {
  id: string;
  name: string;
  description: string;
  severity: ConstraintSeverity;
  rule: ConstraintRule;
  enabled: boolean;
  createdBy: string;
  updatedAt: number;
}

/**
 * Validate a rule object: shape via zod, then every referenced type against the ontology enums so a
 * typo'd constraint fails loudly at creation instead of silently matching nothing forever.
 * Returns the parsed rule or a human-readable error string.
 */
export function parseConstraintRule(raw: unknown): { rule: ConstraintRule } | { error: string } {
  const parsed = ConstraintRuleSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  const rule = parsed.data;
  const badNode = (t: string): boolean => t !== "*" && !ALLOWED_NODE_TYPES.safeParse(t).success;
  if (!ALLOWED_EDGE_TYPES.safeParse(rule.edgeType).success) {
    return { error: `unknown edgeType "${rule.edgeType}" (must be one of ${ALLOWED_EDGE_TYPES.options.join(", ")})` };
  }
  if (rule.kind === "required_edge") {
    // A required_edge must name a concrete node type — "every node must have X" is never a real rule.
    if (rule.nodeType === "*" || badNode(rule.nodeType)) return { error: `unknown nodeType "${rule.nodeType}"` };
  } else if (rule.kind === "forbidden_edge") {
    if (badNode(rule.sourceType)) return { error: `unknown sourceType "${rule.sourceType}"` };
    if (badNode(rule.targetType)) return { error: `unknown targetType "${rule.targetType}"` };
  } else if (badNode(rule.targetType)) {
    return { error: `unknown targetType "${rule.targetType}"` };
  }
  return { rule };
}

// ---------------------------------------------------------------------------
// Violations (the sweep's own store — the world graph is never touched)
// ---------------------------------------------------------------------------

export type ViolationStatus = "open" | "resolved";

export interface ConstraintViolation {
  id: string;
  key: string;
  constraintId: string;
  constraintName: string;
  severity: ConstraintSeverity;
  summary: string;
  status: ViolationStatus;
  firstSeen: number;
  lastSeen: number;
}

/** Stable dedup key so the same live violation updates one record across sweeps. */
export function violationKey(constraintId: string, subject: string): string {
  return `${constraintId}|${subject}`;
}

interface Finding {
  key: string;
  summary: string;
}

async function evaluateRequiredEdge(
  constraintId: string,
  rule: z.infer<typeof RequiredEdgeRule>,
  limit: number
): Promise<Finding[]> {
  // Direction only selects between two FIXED pattern strings — no user text enters the query shape.
  const pattern =
    rule.direction === "in"
      ? "(m:LatticeNode)-[r:CONNECTION]->(n)"
      : "(n)-[r:CONNECTION]->(m:LatticeNode)";
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (n:LatticeNode) WHERE n.type = $nodeType AND n.status = 'active'
       OPTIONAL MATCH ${pattern}
         WHERE r.type = $edgeType AND r.valid_to = $inf AND m.status = 'active'
       WITH n, count(r) AS c
       WHERE c = 0
       RETURN n.id AS id, coalesce(n.label, n.id) AS label
       LIMIT ${Math.floor(limit)}`,
      { nodeType: rule.nodeType, edgeType: rule.edgeType, inf: config.validToInfinity }
    );
    return res.records.map((rec) => ({
      key: violationKey(constraintId, rec.get("id") as string),
      summary: `${rule.nodeType} "${rec.get("label")}" has no active ${rule.edgeType} (${rule.direction}) relationship`,
    }));
  });
}

async function evaluateForbiddenEdge(
  constraintId: string,
  rule: z.infer<typeof ForbiddenEdgeRule>,
  limit: number
): Promise<Finding[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
       WHERE r.type = $edgeType AND r.valid_to = $inf
         AND a.status = 'active' AND b.status = 'active'
         AND ($sourceType = '*' OR a.type = $sourceType)
         AND ($targetType = '*' OR b.type = $targetType)
       RETURN a.id AS aid, coalesce(a.label, a.id) AS alabel,
              b.id AS bid, coalesce(b.label, b.id) AS blabel
       LIMIT ${Math.floor(limit)}`,
      {
        edgeType: rule.edgeType,
        sourceType: rule.sourceType,
        targetType: rule.targetType,
        inf: config.validToInfinity,
      }
    );
    return res.records.map((rec) => ({
      key: violationKey(constraintId, `${rec.get("aid")}->${rec.get("bid")}`),
      summary: `Forbidden relationship: "${rec.get("alabel")}" -[${rule.edgeType}]-> "${rec.get("blabel")}" (${rule.sourceType} -> ${rule.targetType} is disallowed)`,
    }));
  });
}

// ---------------------------------------------------------------------------
// Constraint store
// ---------------------------------------------------------------------------

function rowToConstraint(props: Record<string, unknown>): IntegrityConstraint | null {
  const parsed = (() => {
    try {
      return ConstraintRuleSchema.safeParse(JSON.parse((props.rule_json as string) ?? ""));
    } catch {
      return { success: false as const, error: undefined };
    }
  })();
  if (!parsed.success) return null; // a corrupted rule never evaluates; it just disappears from lists
  return {
    id: (props.id as string) ?? "",
    name: (props.name as string) ?? "",
    description: (props.description as string) ?? "",
    severity: ((props.severity as string) === "error" ? "error" : "warning") as ConstraintSeverity,
    rule: parsed.data,
    enabled: props.enabled === true,
    createdBy: (props.created_by as string) ?? "",
    updatedAt: Number(props.updated_at ?? 0),
  };
}

export async function listConstraints(): Promise<IntegrityConstraint[]> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (c:IntegrityConstraint) RETURN c ORDER BY c.name`);
    return r.records
      .map((x) => rowToConstraint(x.get("c").properties))
      .filter((c): c is IntegrityConstraint => c !== null);
  });
}

export interface CreateConstraintInput {
  name: string;
  description?: string;
  severity?: ConstraintSeverity;
  rule: unknown;
  createdBy?: string;
  enabled?: boolean;
}

/**
 * Create (or update, by unique name) a constraint. A `cardinality_max` rule is delegated to the
 * existing `:CardinalityConstraint` store and activates via its cache refresh — one API, two stores.
 */
export async function createConstraint(
  input: CreateConstraintInput
): Promise<{ ok: true; kind: ConstraintRule["kind"] } | { ok: false; error: string }> {
  const name = (input.name ?? "").trim();
  if (!name) return { ok: false, error: "constraint needs a non-empty name" };
  const parsed = parseConstraintRule(input.rule);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const rule = parsed.rule;

  if (rule.kind === "cardinality_max") {
    await withSession((s) =>
      s.run(
        `MERGE (k:CardinalityConstraint { target_type: $tt, edge_type: $et })
         ON CREATE SET k.created_at = timestamp()
         SET k.max_active = $max`,
        { tt: rule.targetType, et: rule.edgeType, max: rule.maxActive }
      )
    );
    await ensureCardinalityCache(); // commit-path detection reads the in-memory cache
    log.info("cardinality constraint upserted", { targetType: rule.targetType, edgeType: rule.edgeType });
    return { ok: true, kind: rule.kind };
  }

  await withSession((s) =>
    s.run(
      `MERGE (c:IntegrityConstraint { name: $name })
       ON CREATE SET c.id = $id, c.created_at = timestamp(), c.created_by = $createdBy
       SET c.description = $description, c.severity = $severity, c.rule_json = $ruleJson,
           c.enabled = $enabled, c.updated_at = timestamp()`,
      {
        name,
        id: "constraint_" + randomUUID(),
        createdBy: input.createdBy ?? "api",
        description: input.description ?? "",
        severity: input.severity === "error" ? "error" : "warning",
        ruleJson: JSON.stringify(rule),
        enabled: input.enabled !== false,
      }
    )
  );
  log.info("integrity constraint upserted", { name, kind: rule.kind });
  return { ok: true, kind: rule.kind };
}

/** Enable/disable a constraint. Disabling auto-resolves its open violations (no stale noise). */
export async function setConstraintEnabled(name: string, enabled: boolean): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (c:IntegrityConstraint { name: $name })
       SET c.enabled = $enabled, c.updated_at = timestamp()
       RETURN c.id AS id`,
      { name, enabled }
    );
    if (r.records.length === 0) return false;
    if (!enabled) {
      await s.run(
        `MATCH (v:ConstraintViolation { constraint_id: $cid, status: 'open' })
         SET v.status = 'resolved', v.resolved_at = timestamp()`,
        { cid: r.records[0].get("id") as string }
      );
    }
    return true;
  });
}

/** Delete a constraint and its violation history. */
export async function deleteConstraint(name: string): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (c:IntegrityConstraint { name: $name }) RETURN c.id AS id`, { name });
    if (r.records.length === 0) return false;
    const cid = r.records[0].get("id") as string;
    await s.run(`MATCH (v:ConstraintViolation { constraint_id: $cid }) DETACH DELETE v`, { cid });
    await s.run(`MATCH (c:IntegrityConstraint { name: $name }) DETACH DELETE c`, { name });
    return true;
  });
}

// ---------------------------------------------------------------------------
// The sweep (daemon loop entry)
// ---------------------------------------------------------------------------

async function upsertFindings(c: IntegrityConstraint, findings: Finding[], sawCompleteSet: boolean): Promise<void> {
  await withSession(async (s) => {
    if (findings.length > 0) {
      await s.run(
        `UNWIND $rows AS row
         MERGE (v:ConstraintViolation { key: row.key })
           ON CREATE SET v.id = row.id, v.first_seen = timestamp()
         SET v.constraint_id = $cid, v.constraint_name = $cname, v.severity = $severity,
             v.summary = row.summary, v.status = 'open', v.last_seen = timestamp()`,
        {
          rows: findings.map((f) => ({ ...f, id: "violation_" + randomUUID() })),
          cid: c.id,
          cname: c.name,
          severity: c.severity,
        }
      );
    }
    // Auto-resolve: an open violation of this constraint that this sweep no longer sees is fixed.
    // Only safe when the sweep saw the COMPLETE set — if the per-sweep cap truncated the findings,
    // an uncaptured live violation would be wrongly resolved, so we skip resolution that sweep.
    if (sawCompleteSet) {
      await s.run(
        `MATCH (v:ConstraintViolation { constraint_id: $cid, status: 'open' })
         WHERE NOT v.key IN $keys
         SET v.status = 'resolved', v.resolved_at = timestamp()`,
        { cid: c.id, keys: findings.map((f) => f.key) }
      );
    }
  });
}

/**
 * Evaluate every enabled constraint against the live graph. Read-only w.r.t. the world graph; writes
 * only `:ConstraintViolation` records. Returns the number of violations currently open across the
 * evaluated constraints. Fail-safe per constraint: one bad rule can't kill the sweep.
 */
export async function runConstraintSweep(): Promise<number> {
  if (!config.constraintsEnabled) return 0;
  const constraints = (await listConstraints()).filter((c) => c.enabled);
  if (constraints.length === 0) return 0;

  const cap = config.constraintMaxPerSweep;
  let open = 0;
  for (const c of constraints) {
    try {
      let findings: Finding[] = [];
      if (c.rule.kind === "required_edge") findings = await evaluateRequiredEdge(c.id, c.rule, cap);
      else if (c.rule.kind === "forbidden_edge") findings = await evaluateForbiddenEdge(c.id, c.rule, cap);
      else continue; // cardinality_max lives in the breach pipeline, not here

      const sawCompleteSet = findings.length < cap;
      if (!sawCompleteSet) log.warn("constraint findings truncated at cap", { name: c.name, cap });
      await upsertFindings(c, findings, sawCompleteSet);
      open += findings.length;
    } catch (err) {
      log.warn("constraint evaluation failed", { name: c.name, err: (err as Error).message });
    }
  }
  if (open > 0) log.info("constraint sweep found violations", { open, constraints: constraints.length });
  return open;
}

// ---------------------------------------------------------------------------
// Read API
// ---------------------------------------------------------------------------

function rowToViolation(props: Record<string, unknown>): ConstraintViolation {
  return {
    id: (props.id as string) ?? "",
    key: (props.key as string) ?? "",
    constraintId: (props.constraint_id as string) ?? "",
    constraintName: (props.constraint_name as string) ?? "",
    severity: ((props.severity as string) === "error" ? "error" : "warning") as ConstraintSeverity,
    summary: (props.summary as string) ?? "",
    status: ((props.status as string) === "resolved" ? "resolved" : "open") as ViolationStatus,
    firstSeen: Number(props.first_seen ?? 0),
    lastSeen: Number(props.last_seen ?? 0),
  };
}

export async function listViolations(status?: ViolationStatus, limit = 100): Promise<ConstraintViolation[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (v:ConstraintViolation) ${status ? "WHERE v.status = $status" : ""}
       RETURN v ORDER BY v.last_seen DESC LIMIT ${Math.floor(limit)}`,
      { status }
    );
    return r.records.map((x) => rowToViolation(x.get("v").properties));
  });
}

export async function openViolationCount(): Promise<number> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(`MATCH (v:ConstraintViolation { status: 'open' }) RETURN count(v) AS n`);
      return Number(r.records[0]?.get("n") ?? 0);
    });
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Seeds + test reset
// ---------------------------------------------------------------------------

/**
 * Seed example constraints ONCE, disabled — visible in GET /constraints as templates a human can
 * enable (propose/approve: shipping them silently active would spam violations on day one).
 */
export async function ensureConstraintSeeds(): Promise<void> {
  try {
    const existing = await withSession(async (s) => {
      const r = await s.run(`MATCH (c:IntegrityConstraint) RETURN count(c) AS n`);
      return Number(r.records[0]?.get("n") ?? 0);
    });
    if (existing > 0) return;
    await createConstraint({
      name: "system-has-owner",
      description: "Every active System should have an accountable owner (RESPONSIBLE_FOR into it).",
      severity: "warning",
      rule: { kind: "required_edge", nodeType: "System", edgeType: "RESPONSIBLE_FOR", direction: "in" },
      createdBy: "seed",
      enabled: false,
    });
    await createConstraint({
      name: "process-has-owner",
      description: "Every active Process should have an accountable owner (RESPONSIBLE_FOR into it).",
      severity: "warning",
      rule: { kind: "required_edge", nodeType: "Process", edgeType: "RESPONSIBLE_FOR", direction: "in" },
      createdBy: "seed",
      enabled: false,
    });
  } catch (err) {
    log.warn("constraint seeding skipped", { err: (err as Error).message });
  }
}

/** Test helper: wipe constraints + violations. */
export async function resetConstraints(): Promise<void> {
  try {
    await withSession(async (s) => {
      await s.run(`MATCH (v:ConstraintViolation) DETACH DELETE v`);
      await s.run(`MATCH (c:IntegrityConstraint) DETACH DELETE c`);
    });
  } catch (err) {
    log.warn("resetConstraints skipped", { err: (err as Error).message });
  }
}
