/**
 * Expertise finding (D2 organizational intelligence) — "who knows most about X?", answered from the
 * graph itself, deterministically (no LLM).
 *
 * The signal is the bitemporal fact record: every ACTIVE edge between a person and the entity is
 * current involvement; every RETIRED edge is history the person lived through (the previous owner of
 * billing still knows billing — often better than anyone). Score = 2x active + 1x past, so current
 * involvement leads but institutional memory still ranks. Inferred edges are excluded — expertise
 * must rest on asserted facts, not the reasoner's derivations.
 */

import { withSession } from "../db.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("expertise");

export interface ExpertiseEntry {
  id: string;
  label: string;
  /** Active (currently-valid) facts connecting this person to the entity. */
  activeFacts: number;
  /** Retired facts — past involvement (institutional memory). */
  pastFacts: number;
  /** 2x active + 1x past. */
  score: number;
  /** The relation types the person is/was connected through (e.g. RESPONSIBLE_FOR, INTERVENTION). */
  viaTypes: string[];
  /** Most recent fact date (valid_from / document_date), "" when undated. */
  lastSeen: string;
}

export interface ExpertiseView {
  entity: { id: string; label: string } | null;
  experts: ExpertiseEntry[];
}

/**
 * Rank the people most connected to an entity (by id, or case-insensitive label match).
 * Returns { entity: null } when the entity isn't in the graph.
 */
export async function findExperts(entityRef: string, limit = 5): Promise<ExpertiseView> {
  const ref = (entityRef ?? "").trim();
  if (!ref) return { entity: null, experts: [] };

  return withSession(async (s) => {
    const found = await s.run(
      `MATCH (x:LatticeNode)
       WHERE x.status = 'active' AND (x.id = $ref OR toLower(x.label) = toLower($ref))
       RETURN x.id AS id, coalesce(x.label, x.id) AS label LIMIT 1`,
      { ref }
    );
    if (found.records.length === 0) return { entity: null, experts: [] };
    const entity = { id: found.records[0].get("id") as string, label: found.records[0].get("label") as string };

    const res = await s.run(
      `MATCH (p:LatticeNode)-[r:CONNECTION]-(x:LatticeNode { id: $id })
       WHERE p.type = 'Person' AND p.status = 'active' AND coalesce(r.inferred, false) = false
       WITH p,
            sum(CASE WHEN r.valid_to = $inf THEN 1 ELSE 0 END) AS active,
            sum(CASE WHEN r.valid_to <> $inf THEN 1 ELSE 0 END) AS past,
            collect(DISTINCT r.type) AS types,
            max(coalesce(r.valid_from, r.document_date, '')) AS lastSeen
       WITH p, active, past, active * 2 + past AS score, types, lastSeen
       WHERE score > 0
       RETURN p.id AS id, coalesce(p.label, p.id) AS label, active, past, score, types, lastSeen
       ORDER BY score DESC, active DESC, label
       LIMIT ${Math.floor(limit)}`,
      { id: entity.id, inf: config.validToInfinity }
    );
    const experts: ExpertiseEntry[] = res.records.map((rec) => ({
      id: rec.get("id") as string,
      label: rec.get("label") as string,
      activeFacts: Number(rec.get("active")),
      pastFacts: Number(rec.get("past")),
      score: Number(rec.get("score")),
      viaTypes: ((rec.get("types") as string[]) ?? []).filter(Boolean).sort(),
      lastSeen: (rec.get("lastSeen") as string) ?? "",
    }));
    log.info("expertise computed", { entity: entity.id, experts: experts.length });
    return { entity, experts };
  });
}
