/**
 * Default-deny route table (access v1). Every endpoint the daemon serves is listed here with the
 * MINIMUM role required; a path that matches nothing is DENIED — a new endpoint must be classified
 * before it can serve anything (the design review's fix for "an allowlist of 6 routes on a 40-route
 * default-open server leaks by default").
 *
 * Tiers:
 *   viewer — content Q&A on rule-filtered facts (/ask, /query, /graph, ...).
 *   editor — analysis/aggregate surfaces that can't be fact-filtered (impact, expertise, explain,
 *            reports, procedures, ...) plus domain actions (resolve, advance, act).
 *   admin  — operations: config, bootstrap, imports, access rules, audit, constraint/ontology governance.
 *
 * `/health` is intentionally public (liveness probes carry no fact content beyond loop names).
 */

import type { Role } from "@lattice/core";

interface RouteRule {
  pattern: RegExp;
  role: Role;
  /** Restrict to specific methods (undefined = any). */
  methods?: string[];
}

// Ordered — first match wins. Keep admin/action rules ABOVE broader GET rules for the same prefix.
const RULES: RouteRule[] = [
  // --- admin: operations + governance ---
  { pattern: /^\/config(\/|$)/, role: "admin" },
  { pattern: /^\/bootstrap(\/|$)/, role: "admin" },
  { pattern: /^\/connectors\/[^/]+\/import$/, role: "admin" },
  { pattern: /^\/access(\/|$)/, role: "admin" },
  { pattern: /^\/audit$/, role: "admin" },
  { pattern: /^\/constraints$/, role: "admin", methods: ["POST"] },
  { pattern: /^\/constraints\/act$/, role: "admin" },
  { pattern: /^\/ontology\/review$/, role: "admin" },

  // --- editor: domain actions ---
  { pattern: /^\/insights\/act$/, role: "editor" },
  { pattern: /^\/contradictions\/resolve$/, role: "editor" },
  { pattern: /^\/commitments(\/act)?$/, role: "editor", methods: ["POST"] },
  { pattern: /^\/proposed-patterns\/act$/, role: "editor" },
  { pattern: /^\/procedures\/(act|refresh)$/, role: "editor" },
  { pattern: /^\/procedures\/run(\/|$)/, role: "editor" },
  { pattern: /^\/resolve\/act$/, role: "editor" }, // Tier-3 human confirm/reject (editor or admin)
  { pattern: /^\/heal\/(proposals\/resolve|unfreeze)$/, role: "editor" },
  { pattern: /^\/ontology\/propose$/, role: "editor" },
  { pattern: /^\/constraints\/refresh$/, role: "editor" },

  // --- editor: aggregate/analysis reads (coarse-gated — their outputs can't be fact-filtered) ---
  { pattern: /^\/explain\/[\w-]+$/, role: "editor" },
  { pattern: /^\/impact$/, role: "editor" },
  { pattern: /^\/expertise$/, role: "editor" },
  { pattern: /^\/insights$/, role: "editor" },
  { pattern: /^\/insights\/refresh$/, role: "editor" },
  { pattern: /^\/contradictions$/, role: "editor" },
  { pattern: /^\/learning$/, role: "editor" },
  { pattern: /^\/report(\/|$)/, role: "editor" },
  { pattern: /^\/communities$/, role: "editor" },
  { pattern: /^\/decay(\/refresh)?$/, role: "editor" },
  { pattern: /^\/calibration(\/refresh)?$/, role: "editor" },
  { pattern: /^\/howto$/, role: "editor" },
  { pattern: /^\/procedures$/, role: "editor" },
  { pattern: /^\/procedures\/runs$/, role: "editor" },
  { pattern: /^\/resolve\/queue$/, role: "editor" }, // Tier-3 human-defer review queue
  { pattern: /^\/proposed-patterns(\/refresh)?$/, role: "editor" },
  { pattern: /^\/ontology$/, role: "editor" },
  { pattern: /^\/constraints(\/violations)?$/, role: "editor", methods: ["GET"] },
  { pattern: /^\/commitments$/, role: "editor", methods: ["GET"] },
  { pattern: /^\/heal\/(stats|proposals|frozen)$/, role: "editor" },
  { pattern: /^\/sources$/, role: "editor" },
  { pattern: /^\/alerts$/, role: "editor" },
  { pattern: /^\/connectors$/, role: "editor" },
  { pattern: /^\/timeline$/, role: "editor" },

  // --- viewer: fact-filtered Q&A + own identity + ops counters ---
  { pattern: /^\/(ask|query|graph)$/, role: "viewer" },
  { pattern: /^\/salience(\/spikes)?$/, role: "viewer" },
  { pattern: /^\/whoami$/, role: "viewer" },
  { pattern: /^\/metrics$/, role: "viewer" },
  { pattern: /^\/health$/, role: "viewer" }, // also served pre-auth as a public liveness probe
];

/** Minimum role for a request, or null = unknown route → DENY (default-deny). */
export function requiredRoleFor(method: string, pathname: string): Role | null {
  for (const rule of RULES) {
    if (!rule.pattern.test(pathname)) continue;
    if (rule.methods && !rule.methods.includes(method.toUpperCase())) continue;
    return rule.role;
  }
  return null;
}
