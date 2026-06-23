/**
 * Thin, targeted label normalizer for the dedup candidate gate.
 *
 * The dedup pre-filter missed pairs like "K8s" vs "Kubernetes Cluster" (cosine 0.816, below the gate;
 * the acronym detector only understands initialisms, not numeronyms). The fix is NOT to lower the
 * threshold (that floods the judge) — it's to CLEAN the name before comparing, so cryptic short-forms
 * line up with their full names. Normalization is a transform, not a new gate, so it stays
 * high-precision: it only makes obviously-equivalent names match, and the LLM judge remains the
 * final word on every candidate.
 *
 * Deliberately small + tech-stack-specific (a generic abbreviation library would bloat us with
 * corporate acronyms and CREATE false merges). The dangerous patterns — clipping ("Cat"→"Category")
 * and typo/edit-distance — are intentionally NOT handled here; they're the ones that flood the judge.
 */

// Domain abbreviations that are NOT derivable by rule (the "Q became a G" cases). Keep this tight.
const TECH_DICT: Record<string, string> = {
  k8s: "kubernetes",
  k8: "kubernetes",
  postgres: "postgresql",
  postgre: "postgresql",
  mongo: "mongodb",
  es: "elasticsearch",
  pg: "postgresql",
};

// Version / environment tags stripped from the END so "Payments API v2" ~ "Payments API".
const STRIP_TOKENS = new Set([
  "prod", "production", "staging", "stage", "dev", "development", "test", "qa", "beta", "alpha", "canary",
]);

/** Drop a trailing plural 's' on real words (keep ss/us/is endings: "class", "status", "axis"). */
function singularize(t: string): string {
  if (t.length > 3 && t.endsWith("s") && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

/**
 * Normalize a label to a canonical token string: split CamelCase/snake_case, lowercase, expand the
 * tiny tech dictionary, strip version/env tags, singularize. "UserServiceV2" / "user_service" /
 * "User Services" all collapse to "user service".
 */
export function normalizeLabel(label: string): string {
  const spaced = label
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // userService -> user Service
    .replace(/[_\-./]+/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ");
  const expanded = spaced
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !STRIP_TOKENS.has(t) && !/^v\d+$/.test(t))
    .map(singularize)
    // Dictionary expansion runs LAST so canonical forms (kubernetes, postgresql) are never singularized.
    .map((t) => TECH_DICT[t] ?? t);
  // Collapse the redundant suffix fragment left when a dict-expanded camelCase name re-emits its own
  // tail: "MongoDB" -> "mongo db" -> "mongodb db", "PostgreSQL" -> "postgre sql" -> "postgresql sql".
  // Drop a token already contained as the suffix of the previous (longer, expanded) token.
  const out: string[] = [];
  for (const t of expanded) {
    const prev = out[out.length - 1];
    if (prev && prev.length > t.length && prev.endsWith(t)) continue;
    out.push(t);
  }
  return out.join(" ").trim();
}

/** Does a single token look like a numeronym of a full word? "k8s" -> "kubernetes" (k + 8 letters + s). */
function isNumeronymOf(num: string, full: string): boolean {
  const m = num.match(/^([a-z])(\d+)([a-z])$/i);
  if (!m) return false;
  const mid = Number(m[2]);
  return (
    full.length === mid + 2 &&
    full[0].toLowerCase() === m[1].toLowerCase() &&
    full[full.length - 1].toLowerCase() === m[3].toLowerCase()
  );
}

/** True if any token of one label is a numeronym of any token of the other (K8s ~ Kubernetes). */
export function isNumeronymPair(a: string, b: string): boolean {
  const at = a.toLowerCase().split(/\s+/).filter(Boolean);
  const bt = b.toLowerCase().split(/\s+/).filter(Boolean);
  for (const x of at) for (const y of bt) if (isNumeronymOf(x, y) || isNumeronymOf(y, x)) return true;
  return false;
}
