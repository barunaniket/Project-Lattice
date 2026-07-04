/**
 * Structured procedure steps + the LIVE RESOLVER — the heart of the moat.
 *
 * A :Procedure's human-readable `steps: string[]` (procedure.ts) is what a human reads. To *execute* a
 * procedure we need STRUCTURE: each step is a :Step node with a mode (INFORM/HUMAN_ACT/AGENT_ACT/VERIFY),
 * an optional gate condition, and — critically — a set of RESOLVE specs that bind variables against the
 * LIVE graph at execution time. "Get approval from the account manager" carries a resolve spec
 * {var:"approver", edgeType:"RESPONSIBLE_FOR", anchor:"Billing System"} that, when the executor runs it,
 * fires a graph query and binds `approver` to whoever owns Billing *right now*. Retire that owner and
 * re-run the SAME untouched step → it resolves to the new owner. That is why the procedure never goes
 * stale: it reads the self-healing brain, it doesn't copy it.
 *
 * SAFETY: a resolve spec is a STRUCTURED, WHITELISTED lookup — never raw Cypher from mined text. The edge
 * type rides as a bound parameter (r.type = $edgeType) and is validated against ALLOWED_EDGE_TYPES; labels
 * and node-type filters are bound params too. There is no string interpolation into Cypher, so a mined or
 * user-supplied spec can never inject. This mirrors the SQL agent's guard discipline.
 */

import type { Session } from "neo4j-driver";
import { config } from "../config.js";
import { withSession } from "../db.js";
import { createLogger } from "../logger.js";
import { ALLOWED_EDGE_TYPES, ALLOWED_NODE_TYPES } from "../extractor.js";

const log = createLogger("skills:steps");

export type StepMode = "INFORM" | "HUMAN_ACT" | "AGENT_ACT" | "VERIFY" | "WAIT";
export const STEP_MODES: StepMode[] = ["INFORM", "HUMAN_ACT", "AGENT_ACT", "VERIFY", "WAIT"];

/** Bind `var` to the node(s) at the far end of an active :CONNECTION of `edgeType` from/to `anchorLabel`. */
export interface EdgeResolve {
  kind: "edge";
  /** Variable name this lookup binds (referenced in step text as {{var}} and in conditions). */
  var: string;
  /** Semantic relation, e.g. "RESPONSIBLE_FOR". Validated against ALLOWED_EDGE_TYPES; bound as a param. */
  edgeType: string;
  /** The fixed, known entity at one end (matched by label OR id). */
  anchorLabel: string;
  /** "in": (x)-[edge]->(anchor) returns x (e.g. who is RESPONSIBLE_FOR Billing). "out": (anchor)-[edge]->(x). */
  direction: "in" | "out";
  /** Optional ALLOWED_NODE_TYPES filter on the resolved node (e.g. only a Person). */
  returnType?: string;
  /** true => bind all matches (a list); false/undefined => require EXACTLY ONE (else defer to a human). */
  multi?: boolean;
}

/** Bind `var` to a whitelisted scalar property of a fixed node (e.g. an id or label). */
export interface PropertyResolve {
  kind: "property";
  var: string;
  nodeLabel: string;
  property: "label" | "id";
}

export type ResolveSpec = EdgeResolve | PropertyResolve;

/** A safe, structured comparison gate. left/right are variable names (resolved/context) or literals. */
export interface Condition {
  left: string;
  op: ">" | ">=" | "<" | "<=" | "==" | "!=";
  right: string;
}

/** For an AGENT_ACT step: WHERE/HOW the approved draft is sent. Only used after a human approves. */
export interface ActionSpec {
  /** Outbound connector id; defaults to "dryrun" (records, never sends). e.g. "slack". */
  connector?: string;
  /** Destination — may contain {{var}} placeholders (e.g. "{{approver}}" or a literal "#refunds"). */
  target: string;
}

export interface StructuredStep {
  order: number;
  mode: StepMode;
  /** Human instruction; may contain {{var}} placeholders filled from resolved + context variables. */
  text: string;
  /** Variables to bind against the live graph before this step is presented. */
  resolve?: ResolveSpec[];
  /** Optional gate — when present and false, the step is SKIPPED (e.g. "amount > threshold"). */
  condition?: Condition;
  /** AGENT_ACT only: where the approved draft is sent (default dry-run). */
  action?: ActionSpec;
  /** WAIT only: how long to sleep — '+3d'/'+2h'/'+30m' relative, or an absolute ISO datetime. The run
   * parks durably (status 'waiting', wake_at persisted) and survives restarts; a human can always
   * advance to cut the wait short. */
  wait?: string;
}

/** Result of resolving one spec: the bound value(s) and whether it was unambiguous. */
export interface Binding {
  var: string;
  values: string[];
  /** ok=false => 0 matches (missing) or >1 on a single-valued spec (ambiguous) → the executor defers. */
  ok: boolean;
  reason?: string;
}

const INF = config.validToInfinity;

/** Resolve ONE spec against the live graph. Pure read; never mutates. */
export async function resolveSpec(session: Session, spec: ResolveSpec): Promise<Binding> {
  if (spec.kind === "property") {
    const prop = spec.property === "id" ? "id" : "label"; // whitelisted — never interpolate arbitrary props
    const r = await session.run(
      `MATCH (n:LatticeNode) WHERE (n.label = $anchor OR n.id = $anchor)
         AND (n.status IS NULL OR n.status <> 'tombstoned')
       RETURN n.${prop} AS v LIMIT 1`,
      { anchor: spec.nodeLabel }
    );
    const v = r.records[0]?.get("v");
    return v == null
      ? { var: spec.var, values: [], ok: false, reason: `no node "${spec.nodeLabel}"` }
      : { var: spec.var, values: [String(v)], ok: true };
  }

  // edge resolve — validate the (whitelisted) edge/node types, then run a fully-parameterized query.
  if (!ALLOWED_EDGE_TYPES.safeParse(spec.edgeType).success) {
    return { var: spec.var, values: [], ok: false, reason: `unknown edge type "${spec.edgeType}"` };
  }
  if (spec.returnType && !ALLOWED_NODE_TYPES.safeParse(spec.returnType).success) {
    return { var: spec.var, values: [], ok: false, reason: `unknown node type "${spec.returnType}"` };
  }
  const pattern =
    spec.direction === "in"
      ? `(x:LatticeNode)-[rel:CONNECTION]->(a:LatticeNode)`
      : `(a:LatticeNode)-[rel:CONNECTION]->(x:LatticeNode)`;
  const r = await session.run(
    `MATCH ${pattern}
     WHERE (a.label = $anchor OR a.id = $anchor)
       AND rel.type = $edgeType AND rel.valid_to = $inf
       AND (x.status IS NULL OR x.status <> 'tombstoned')
       ${spec.returnType ? "AND x.type = $rt" : ""}
     RETURN DISTINCT x.label AS v ORDER BY v`,
    { anchor: spec.anchorLabel, edgeType: spec.edgeType, inf: INF, rt: spec.returnType ?? null }
  );
  const values = r.records.map((rec) => String(rec.get("v"))).filter(Boolean);
  if (values.length === 0) {
    return { var: spec.var, values, ok: false, reason: `no active ${spec.edgeType} for "${spec.anchorLabel}"` };
  }
  if (!spec.multi && values.length > 1) {
    // Ambiguous single-valued role (two "owners") — fail safe: do NOT guess, let the executor defer.
    return { var: spec.var, values, ok: false, reason: `ambiguous: ${values.length} matches for ${spec.var}` };
  }
  return { var: spec.var, values, ok: true };
}

/** Resolve all of a step's specs. Returns the bindings (some may be ok:false → caller decides to defer). */
export async function resolveStep(session: Session, step: StructuredStep): Promise<Binding[]> {
  const out: Binding[] = [];
  for (const spec of step.resolve ?? []) out.push(await resolveSpec(session, spec));
  return out;
}

/** Coerce a token to a number when both sides look numeric (so "15000" > "5000" compares as numbers). */
function asComparable(x: string): number | string {
  const n = Number(x);
  return x.trim() !== "" && Number.isFinite(n) ? n : x;
}

/**
 * Evaluate a structured condition against the current variable map (resolved bindings + run context).
 * A var that isn't present resolves to the literal token itself (so `amount > 5000` works with a literal
 * right side). Safe: pure comparison, no eval, no DSL.
 */
export function evalCondition(cond: Condition, vars: Record<string, string>): boolean {
  const l = asComparable(cond.left in vars ? vars[cond.left] : cond.left);
  const r = asComparable(cond.right in vars ? vars[cond.right] : cond.right);
  switch (cond.op) {
    case "==": return l === r;
    case "!=": return l !== r;
    case ">": return l > r;
    case ">=": return l >= r;
    case "<": return l < r;
    case "<=": return l <= r;
  }
}

/** Fill {{var}} placeholders in a step's text from the variable map. Unknown vars are left visible as <var?>. */
export function renderText(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => (name in vars ? vars[name] : `<${name}?>`));
}

// --- Structured-step storage: :Step nodes hung off a :Procedure by :HAS_STEP (the executable template) ---

function rowToStep(p: Record<string, unknown>): StructuredStep {
  let resolve: ResolveSpec[] | undefined;
  let condition: Condition | undefined;
  let action: ActionSpec | undefined;
  try { resolve = p.resolve_json ? (JSON.parse(p.resolve_json as string) as ResolveSpec[]) : undefined; } catch { /* ignore */ }
  try { condition = p.condition_json ? (JSON.parse(p.condition_json as string) as Condition) : undefined; } catch { /* ignore */ }
  try { action = p.action_json ? (JSON.parse(p.action_json as string) as ActionSpec) : undefined; } catch { /* ignore */ }
  return {
    order: Number(p.order ?? 0),
    mode: ((p.mode as string) ?? "INFORM") as StepMode,
    text: (p.text as string) ?? "",
    resolve,
    condition,
    action,
    wait: (p.wait as string) || undefined,
  };
}

/**
 * Replace a procedure's structured steps (idempotent authoring). Detaches the old :Step nodes and writes
 * the new ones in order. A procedure WITHOUT :Step nodes simply isn't executable yet (the executor falls
 * back to /howto) — so this is the switch that makes a procedure runnable.
 */
export async function setProcedureSteps(procedureName: string, steps: StructuredStep[]): Promise<void> {
  await withSession(async (s) => {
    await s.run(
      `MATCH (pr:Procedure { name: $name })-[:HAS_STEP]->(st:Step) DETACH DELETE st`,
      { name: procedureName }
    );
    for (const step of steps) {
      await s.run(
        `MATCH (pr:Procedure { name: $name })
         CREATE (pr)-[:HAS_STEP { order: $order }]->(st:Step {
           order: $order, mode: $mode, text: $text,
           resolve_json: $resolveJson, condition_json: $conditionJson, action_json: $actionJson,
           wait: $wait
         })`,
        {
          name: procedureName,
          order: step.order,
          mode: step.mode,
          text: step.text,
          resolveJson: step.resolve ? JSON.stringify(step.resolve) : null,
          conditionJson: step.condition ? JSON.stringify(step.condition) : null,
          actionJson: step.action ? JSON.stringify(step.action) : null,
          wait: step.wait ?? null,
        }
      );
    }
    log.info("procedure steps set", { name: procedureName, steps: steps.length });
  });
}

/** Load a procedure's structured steps in order. Empty array => not executable (no structured steps). */
export async function loadSteps(procedureName: string): Promise<StructuredStep[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (pr:Procedure { name: $name })-[:HAS_STEP]->(st:Step)
       RETURN st ORDER BY st.order ASC`,
      { name: procedureName }
    );
    return r.records.map((x) => rowToStep(x.get("st").properties));
  });
}
