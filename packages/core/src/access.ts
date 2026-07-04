/**
 * Access control v1 (T2 — the enterprise sales blocker), built to the design-review corrections:
 *
 *   PRINCIPALS — static bearer tokens from LATTICE_TOKENS ("token:name:role,...", roles
 *   viewer|editor|admin). Tokens are SHA-256-digested at load and compared constant-time (every
 *   entry is always compared — no early-exit timing oracle; digests are fixed-length so
 *   timingSafeEqual never throws). LATTICE_TOKENS is read directly from the environment here —
 *   deliberately NOT a config knob, so it can never surface through /config or /metrics.
 *
 *   FAIL-CLOSED MIGRATION — once ANY token (or the legacy controlToken) is configured, an absent or
 *   unknown bearer resolves to NULL (HTTP 401); anonymous is NOT a viewer. With nothing configured
 *   the daemon stays fully open (legacy dev behavior, everything admin) — current deployments are
 *   unchanged until they opt in.
 *
 *   VISIBILITY — :VisibilityRule { source_class, min_role } gives fact-level visibility by
 *   provenance class. Enforcement happens BELOW synthesis (retrieve() filters passages + graph facts
 *   before any LLM sees them — the API layer cannot post-filter generated prose). Derived facts
 *   (inferred edges) can't cheaply prove their premises' visibility, so they use the conservative
 *   proxy: visible only to roles that satisfy EVERY configured rule (most-restrictive-wins,
 *   fail-closed). v1 limits (documented): entity LABELS in graph views aren't per-fact filtered, and
 *   aggregate endpoints are coarse-gated by route role rather than fact-filtered in Cypher.
 *
 *   AUDIT — :QueryAudit per content-bearing read (who asked what, when, result count), self-trimming.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("access");

export type Role = "viewer" | "editor" | "admin";
const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3 };

export function roleRank(role: Role): number {
  return RANK[role];
}

export interface Principal {
  name: string;
  role: Role;
}

interface TokenEntry {
  digest: Buffer; // sha256 of the token — raw tokens are never kept in memory
  name: string;
  role: Role;
}

/** PURE-ish parse of a LATTICE_TOKENS spec. Malformed entries are rejected (fail-closed) + reported. */
export function parseTokenEntries(spec: string): { entries: TokenEntry[]; errors: string[] } {
  const entries: TokenEntry[] = [];
  const errors: string[] = [];
  for (const part of (spec ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const bits = part.split(":");
    if (bits.length !== 3) {
      errors.push(`"${part.slice(0, 12)}…": expected token:name:role`);
      continue;
    }
    const [token, name, role] = bits.map((b) => b.trim());
    if (token.length < 8) {
      errors.push(`"${name}": token too short (min 8 chars)`);
      continue;
    }
    if (!name) {
      errors.push("entry with empty principal name");
      continue;
    }
    if (role !== "viewer" && role !== "editor" && role !== "admin") {
      errors.push(`"${name}": unknown role "${role}"`);
      continue;
    }
    entries.push({ digest: createHash("sha256").update(token).digest(), name, role });
  }
  return { entries, errors };
}

let tokenEntries: TokenEntry[] | null = null;

function loadedTokens(): TokenEntry[] {
  if (tokenEntries === null) {
    const { entries, errors } = parseTokenEntries(process.env.LATTICE_TOKENS ?? "");
    for (const e of errors) log.error("LATTICE_TOKENS entry rejected (fail-closed)", { problem: e });
    tokenEntries = entries;
    if (entries.length > 0) log.info("access principals loaded", { principals: entries.length });
  }
  return tokenEntries;
}

/** Is any authentication configured at all? False = legacy fully-open dev mode. */
export function authConfigured(): boolean {
  return loadedTokens().length > 0 || config.controlToken !== "";
}

/**
 * Resolve a presented bearer token to a principal. NULL means 401 (only possible once auth is
 * configured). Constant-time: the presented token is digested once, then compared against EVERY
 * configured digest (no early exit).
 */
export function resolvePrincipal(presented: string | null): Principal | null {
  const tokens = loadedTokens();
  if (!authConfigured()) return { name: "anonymous", role: "admin" }; // legacy open mode
  if (!presented) return null;
  const digest = createHash("sha256").update(presented).digest();

  let matched: Principal | null = null;
  if (config.controlToken !== "") {
    const controlDigest = createHash("sha256").update(config.controlToken).digest();
    if (timingSafeEqual(digest, controlDigest)) matched = { name: "control", role: "admin" };
  }
  for (const entry of tokens) {
    if (timingSafeEqual(digest, entry.digest) && matched === null) {
      matched = { name: entry.name, role: entry.role };
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Visibility rules (fact-level, by provenance source_class)
// ---------------------------------------------------------------------------

export interface VisibilityRule {
  sourceClass: string;
  minRole: Role;
}

let ruleCache: Map<string, Role> | null = null;
let ruleCacheAt = 0;
// True when we have NEVER successfully loaded rules and the last load attempt threw. In that state the
// accessors below fail CLOSED (deny all but admin) instead of treating "no cache" as "no rules = open".
let ruleCacheLoadFailed = false;
const RULE_TTL_MS = 60_000;

export async function ensureVisibilityCache(): Promise<void> {
  if (ruleCache !== null && Date.now() - ruleCacheAt < RULE_TTL_MS) return;
  try {
    const next = new Map<string, Role>();
    await withSession(async (s) => {
      const r = await s.run(`MATCH (v:VisibilityRule) RETURN v.source_class AS sc, v.min_role AS role`);
      for (const rec of r.records) {
        const role = rec.get("role") as string;
        if (role === "viewer" || role === "editor" || role === "admin") {
          next.set(rec.get("sc") as string, role);
        }
      }
    });
    ruleCache = next;
    ruleCacheAt = Date.now();
    ruleCacheLoadFailed = false;
  } catch (err) {
    // FAIL CLOSED on a COLD-START failure: never install a permissive empty cache (that would make every
    // source class world-visible — a real leak, since passages come from Qdrant even when the Memgraph
    // rule query fails). Mark the load failed so the accessors deny all but admin until a load succeeds.
    // If we already have a prior good cache, keep serving it (last-known-good), as before.
    log.warn("visibility rule cache refresh failed", {
      err: (err as Error).message,
      failClosed: ruleCache === null,
    });
    if (ruleCache === null) ruleCacheLoadFailed = true;
  }
}

/** The minimum role needed to see a fact of this source class (default: viewer — open unless ruled). */
export function minRoleForClass(sourceClass: string | null | undefined): Role {
  if (ruleCacheLoadFailed) return "admin"; // rules never loaded (cold-start failure) — fail closed
  if (!sourceClass) return "viewer"; // legacy/unclassed facts stay at the default tier
  return ruleCache?.get(sourceClass) ?? "viewer";
}

/** Can `role` see a fact of `sourceClass`? (Sync — reads the warmed cache.) */
export function canSeeClass(role: Role, sourceClass: string | null | undefined): boolean {
  return RANK[role] >= RANK[minRoleForClass(sourceClass)];
}

/**
 * Derived/inferred facts: their premises' visibility isn't cheaply provable, so they're visible only
 * to roles satisfying EVERY configured rule — most-restrictive-wins, fail-closed.
 */
export function canSeeInferred(role: Role): boolean {
  return RANK[role] >= RANK[maxConfiguredRole()];
}

/** The highest role any rule demands (viewer when no rules exist). Also gates global/community mode. */
export function maxConfiguredRole(): Role {
  if (ruleCacheLoadFailed) return "admin"; // fail closed: global mode & inferred facts gate to admin
  let max: Role = "viewer";
  for (const role of ruleCache?.values() ?? []) if (RANK[role] > RANK[max]) max = role;
  return max;
}

export async function setVisibilityRule(sourceClass: string, minRole: Role): Promise<void> {
  await withSession((s) =>
    s.run(
      `MERGE (v:VisibilityRule { source_class: $sc })
       ON CREATE SET v.created_at = timestamp()
       SET v.min_role = $role, v.updated_at = timestamp()`,
      { sc: sourceClass, role: minRole }
    )
  );
  ruleCacheAt = 0; // next ensure re-reads
  log.info("visibility rule set", { sourceClass, minRole });
}

export async function deleteVisibilityRule(sourceClass: string): Promise<boolean> {
  const removed = await withSession(async (s) => {
    const r = await s.run(`MATCH (v:VisibilityRule { source_class: $sc }) DETACH DELETE v RETURN count(*) AS n`, {
      sc: sourceClass,
    });
    return Number(r.records[0]?.get("n") ?? 0) > 0;
  });
  ruleCacheAt = 0;
  return removed;
}

export async function listVisibilityRules(): Promise<VisibilityRule[]> {
  await ensureVisibilityCache();
  return [...(ruleCache ?? new Map<string, Role>())].map(([sourceClass, minRole]) => ({ sourceClass, minRole }));
}

// ---------------------------------------------------------------------------
// Query audit (who saw what, when)
// ---------------------------------------------------------------------------

const AUDIT_CAP = 5000;
let auditWrites = 0;

/** Record one content-bearing read. Fail-safe + self-trimming; callers fire-and-forget. */
export async function recordQueryAudit(input: {
  principal: string;
  kind: string; // "ask" | "query" | "graph" | "explain"
  q: string;
  results: number;
}): Promise<void> {
  try {
    await withSession((s) =>
      s.run(
        `CREATE (:QueryAudit { id: $id, principal: $principal, kind: $kind, q: $q, results: $results, at: timestamp() })`,
        {
          id: "audit_" + randomUUID(),
          principal: input.principal.slice(0, 80),
          kind: input.kind,
          q: (input.q ?? "").slice(0, 300),
          results: Math.max(0, input.results),
        }
      )
    );
    if (++auditWrites % 100 === 0) {
      await withSession((s) =>
        s.run(
          `MATCH (a:QueryAudit) WITH a ORDER BY a.at DESC SKIP ${AUDIT_CAP} DETACH DELETE a`
        )
      );
    }
  } catch (err) {
    log.warn("query audit write failed", { err: (err as Error).message });
  }
}

export interface QueryAuditRecord {
  principal: string;
  kind: string;
  q: string;
  results: number;
  at: number;
}

export async function listQueryAudit(limit = 100): Promise<QueryAuditRecord[]> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (a:QueryAudit) RETURN a ORDER BY a.at DESC LIMIT ${Math.floor(limit)}`);
    return r.records.map((x) => {
      const p = x.get("a").properties as Record<string, unknown>;
      return {
        principal: (p.principal as string) ?? "",
        kind: (p.kind as string) ?? "",
        q: (p.q as string) ?? "",
        results: Number(p.results ?? 0),
        at: Number(p.at ?? 0),
      };
    });
  });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Test hook: inject visibility rules without a DB. Null restores cold state. */
export function __setVisibilityRulesForTest(rules: Record<string, Role> | null): void {
  ruleCache = rules === null ? null : new Map(Object.entries(rules));
  ruleCacheAt = rules === null ? 0 : Date.now();
}

/** Test hook: override the token table (null = re-read LATTICE_TOKENS on next use). */
export function __setTokensForTest(spec: string | null): void {
  tokenEntries = spec === null ? null : parseTokenEntries(spec).entries;
}

export async function resetAccess(): Promise<void> {
  try {
    await withSession(async (s) => {
      await s.run(`MATCH (v:VisibilityRule) DETACH DELETE v`);
      await s.run(`MATCH (a:QueryAudit) DETACH DELETE a`);
    });
  } catch (err) {
    log.warn("resetAccess skipped", { err: (err as Error).message });
  }
  ruleCache = null;
  ruleCacheAt = 0;
}
