/**
 * Entity linking — the "librarian" in front of extraction.
 *
 * The extractor reuses existing entity ids via a reference list injected into its prompt. That list
 * used to be EVERY active node in the graph (`getExistingSystemEntities`) — perfect at demo scale and
 * an invisible ceiling at volume: past a few thousand entities it bloats every extraction call, buries
 * the one relevant entity in a wall the model can't attend to, and eventually can't fit at all. When
 * it degrades the failure is silent: the extractor mints duplicate entities and the dedup healer
 * inherits the mess as expensive judge-gated repair.
 *
 * This module replaces the unbounded list with RETRIEVAL:
 *   - An in-memory ENTITY DIRECTORY (id/type/label only — a few MB even at 100k) kept fresh by the
 *     graph-mutation event bus (a commit marks it dirty; the next selection re-reads) with a TTL
 *     fallback. Strictly cheaper than the legacy per-extraction full DB read.
 *   - At or below `linkFullListMax` active entities, selection returns the FULL list — byte-for-byte
 *     the legacy behavior, so small graphs keep their perfect reference list.
 *   - Above it, a deterministic lexical ranker picks the top-k candidates actually mentioned by the
 *     document (token overlap + verbatim-phrase bonus, over label AND id tokens). No LLM, no
 *     embedding call, no new lane traffic in the hot path.
 *
 * Deliberate tradeoff: a purely semantic mention ("the payments thing" for "Billing Service") can be
 * missed by lexical ranking. That case falls through to the existing safety nets — the learned alias
 * table rides the prompt independently, and the dedup healer (embedding + judge, woken ~1.5s after
 * every commit by the §2.4 event wake) remains the backstop that was previously the ONLY mechanism.
 * Prevention gets the cheap 95%; the healer keeps the rest.
 */

import { withSession } from "./db.js";
import { onGraphMutation } from "./events.js";
import { getExistingSystemEntities } from "./database.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("entity-linking");

export interface EntityRef {
  id: string;
  type: string;
  label: string;
}

interface DirectoryEntry extends EntityRef {
  /** Normalized label ("iam auth gateway") for the verbatim-phrase bonus. */
  norm: string;
  /** Non-stopword tokens from label + id (snake_case parts) — the match surface. */
  tokens: string[];
}

// Tiny stopword set: enough to stop "the"/"of" from linking everything, small enough to never hide a
// real entity word. Entity labels are short noun phrases, so this list stays deliberately minimal.
const STOPWORDS = new Set([
  "the", "a", "an", "of", "and", "or", "to", "in", "on", "for", "at", "by", "with", "is", "are", "was", "were",
]);

/** Lowercase, strip non-alphanumerics to spaces, collapse whitespace. */
export function normalizeForLink(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function tokensOf(s: string): string[] {
  return normalizeForLink(s).split(" ").filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function toEntry(e: EntityRef): DirectoryEntry {
  const norm = normalizeForLink(e.label);
  // Merge label + id tokens: ids are snake_case and often carry a name variant the label spells
  // differently ("IAM Gateway" / auth_gateway) — matching either is a hit.
  const tokens = [...new Set([...tokensOf(e.label), ...tokensOf(e.id)])];
  return { ...e, norm, tokens };
}

// ---------------------------------------------------------------------------
// The ranker (pure — unit-tested directly)
// ---------------------------------------------------------------------------

/**
 * Rank directory entries by lexical relevance to `text` and return the top `k` as plain EntityRefs.
 * score = (matched tokens / entity tokens) + 0.5 verbatim-phrase bonus; kept when >= 0.5 (at least
 * half the entity's tokens appear in the doc, or its full label appears verbatim). Inclusive by
 * design: a false candidate only adds one reference line, a missed one risks a duplicate entity.
 * (Internal — exercised via selectRelevantEntities + the test directory hook.)
 */
function rankEntities(text: string, entries: DirectoryEntry[], k: number): EntityRef[] {
  const normDoc = ` ${normalizeForLink(text)} `;
  const docTokens = new Set(tokensOf(text));

  const scored: Array<{ e: DirectoryEntry; score: number }> = [];
  for (const e of entries) {
    if (e.tokens.length === 0) continue;
    let matched = 0;
    for (const t of e.tokens) if (docTokens.has(t)) matched++;
    const coverage = matched / e.tokens.length;
    const verbatim = e.norm.length >= 3 && normDoc.includes(` ${e.norm} `) ? 0.5 : 0;
    const score = coverage + verbatim;
    if (score >= 0.5) scored.push({ e, score });
  }
  scored.sort((a, b) => b.score - a.score || a.e.label.localeCompare(b.e.label));
  return scored.slice(0, Math.max(1, k)).map(({ e }) => ({ id: e.id, type: e.type, label: e.label }));
}

// ---------------------------------------------------------------------------
// The directory (event-fresh cache; pulled, never pushed)
// ---------------------------------------------------------------------------

let directory: DirectoryEntry[] | null = null;
let dirty = true;
let lastRefreshedAt = 0;
let subscribed = false;

const stats = { refreshes: 0, selections: 0, fullListServed: 0, topKServed: 0 };

async function ensureDirectory(): Promise<DirectoryEntry[]> {
  if (!subscribed) {
    subscribed = true;
    // A commit only MARKS the directory dirty (O(1)); the re-read happens lazily on the next
    // selection, so a burst of commits costs one refresh, not one per commit.
    onGraphMutation(() => {
      dirty = true;
    });
  }
  const expired = Date.now() - lastRefreshedAt > config.linkDirectoryTtlMs;
  if (directory === null || dirty || expired) {
    const rows = await withSession(async (s) => {
      const res = await s.run(
        `MATCH (n:LatticeNode) WHERE n.status = 'active' RETURN n.id AS id, n.type AS type, n.label AS label`
      );
      return res.records.map((r) => ({
        id: r.get("id") as string,
        type: (r.get("type") as string) ?? "",
        label: (r.get("label") as string) ?? (r.get("id") as string),
      }));
    });
    directory = rows.map(toEntry);
    dirty = false;
    lastRefreshedAt = Date.now();
    stats.refreshes++;
    log.debug("entity directory refreshed", { size: directory.length });
  }
  return directory;
}

/**
 * The extraction reference list for one document. Full list at small scale (legacy behavior),
 * top-k relevant candidates above `linkFullListMax`. `LATTICE_LINK_ENABLED=false` is the kill
 * switch back to the exact legacy path (direct unbounded DB read, no cache in the loop).
 */
export async function selectRelevantEntities(text: string, k = config.linkTopK): Promise<EntityRef[]> {
  if (!config.linkEnabled) return getExistingSystemEntities();
  const entries = await ensureDirectory();
  stats.selections++;
  if (entries.length <= config.linkFullListMax) {
    stats.fullListServed++;
    return entries.map(({ id, type, label }) => ({ id, type, label }));
  }
  stats.topKServed++;
  return rankEntities(text, entries, k);
}

/** Observability snapshot for /metrics. */
export function entityLinkingStats(): {
  directorySize: number;
  lastRefreshedAt: number;
  refreshes: number;
  selections: number;
  fullListServed: number;
  topKServed: number;
} {
  return { directorySize: directory?.length ?? 0, lastRefreshedAt, ...stats };
}

/** Test/reset helper: drop the cache so the next selection re-reads from the graph. */
export function resetEntityDirectory(): void {
  directory = null;
  dirty = true;
  lastRefreshedAt = 0;
  // Re-subscribe on next use — tests clear the event bus, which would otherwise orphan the dirty
  // marking forever (a duplicate listener in production is harmless: it just sets dirty twice).
  subscribed = false;
}

/** Test helper: inject a directory (no DB) so ranking and threshold behavior can be exercised purely. */
export function __setDirectoryForTest(entities: EntityRef[] | null): void {
  directory = entities === null ? null : entities.map(toEntry);
  dirty = false;
  lastRefreshedAt = entities === null ? 0 : Date.now();
}
