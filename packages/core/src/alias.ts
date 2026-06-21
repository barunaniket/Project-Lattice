/**
 * Learned canonical aliases (ROADMAP #2). Every confirmed dedup MERGE teaches that the duplicate's
 * label is an ALIAS of the survivor's canonical entity. Feeding that table back into the extraction
 * prompt makes future extractions reuse the canonical id from the start — fewer duplicates created, so
 * the graph gets cleaner at the SOURCE, not just patched after by the healer.
 */

import { withSession } from "./db.js";
import { createLogger } from "./logger.js";

const log = createLogger("alias");

export interface EntityAlias {
  alias: string;
  canonicalId: string;
  canonicalLabel: string;
}

/** Record (or refresh) an alias learned from a confirmed dedup merge. */
export async function recordAlias(alias: string, canonicalId: string, canonicalLabel: string): Promise<void> {
  if (!alias || !canonicalId || alias === canonicalLabel) return;
  try {
    await withSession((s) =>
      s.run(
        `MERGE (a:EntityAlias { alias: $alias })
         SET a.canonical_id = $cid, a.canonical_label = $clabel, a.updated_at = $now`,
        { alias, cid: canonicalId, clabel: canonicalLabel, now: Date.now() }
      )
    );
  } catch (err) {
    log.warn("recordAlias failed", { err: (err as Error).message });
  }
}

/** Load learned aliases (most recent first) to inject into the extraction prompt. */
export async function loadAliases(limit = 200): Promise<EntityAlias[]> {
  try {
    return await withSession(async (s) => {
      const r = await s.run(
        `MATCH (a:EntityAlias)
         RETURN a.alias AS alias, a.canonical_id AS cid, a.canonical_label AS clabel
         ORDER BY a.updated_at DESC LIMIT ${Math.floor(limit)}`
      );
      return r.records.map((x) => ({
        alias: x.get("alias") as string,
        canonicalId: x.get("cid") as string,
        canonicalLabel: x.get("clabel") as string,
      }));
    });
  } catch {
    return [];
  }
}

/** Render the alias table as a prompt hint (empty string when there are none). */
export function formatAliasHint(aliases: EntityAlias[]): string {
  if (aliases.length === 0) return "";
  const lines = aliases.map((a) => `- "${a.alias}" IS the same as "${a.canonicalLabel}" (use id: ${a.canonicalId})`);
  return `\n\nKNOWN ALIASES (these phrasings refer to an existing entity — reuse its canonical id, do NOT create a new node):\n${lines.join("\n")}`;
}
