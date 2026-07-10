/**
 * Impact analysis — the blast radius of changing an entity, and a forward projection of what's likely
 * to break. This is causal + temporal reasoning applied to change management ("Sam owns 7 systems; if
 * he leaves, here's what's affected"; "we're deprecating Legacy Auth — here are its 12 dependents").
 *
 *   computeImpact(x) — WHO/WHAT depends on x (bounded inbound BFS over DEPENDS_ON / IS_SUBCOMPONENT_OF),
 *                      plus the owners and confirmed procedures that reference it. Read-only.
 *   predictImpact(x) — uses the derived :CAUSES subgraph (causal.ts) + decay stats (temporal.ts) to say
 *                      "interventions on entities like this previously caused these kinds of effects".
 *   whatIf(x, op)    — a read-only simulation (no mutation) combining the two into a projection.
 */

import { withSession } from "./db.js";
import { config } from "./config.js";
import { loadDecayStats } from "./temporal.js";
import { edgeTypesWithTrait } from "./traits.js";
import { createLogger } from "./logger.js";

const log = createLogger("impact");

export interface ImpactDependent {
  id: string;
  label: string;
  type: string;
  via: string; // the dependency relation that connects it toward the entity
  hops: number;
}
export interface ImpactOwner {
  id: string;
  label: string;
  owns: string; // id of the affected entity they're responsible for
}
export interface ImpactProcedure {
  name: string;
  trigger: string;
}
export interface ImpactReport {
  entity: string;
  label: string | null;
  dependents: ImpactDependent[];
  owners: ImpactOwner[];
  procedures: ImpactProcedure[];
}

/**
 * Blast radius: everything that depends on `entityId`, transitively, plus its owners and the confirmed
 * procedures that mention it. Bounded BFS over INBOUND dependency edges (Y -[DEPENDS_ON]-> X means Y is
 * affected if X changes), so a hub can't explode the result.
 */
export async function computeImpact(entityId: string, hops = config.retrieveHops, maxNodes = config.retrieveMaxNodes): Promise<ImpactReport> {
  const inf = config.validToInfinity;
  // Trait-driven type sets (v0 core: depTypes=['DEPENDS_ON','IS_SUBCOMPONENT_OF'], ownerTypes=['RESPONSIBLE_FOR']).
  const depTypes = edgeTypesWithTrait("PROPAGATES_IMPACT");
  const ownerTypes = edgeTypesWithTrait("OWNERSHIP");
  return withSession(async (session) => {
    const labelRes = await session.run(`MATCH (x:LatticeNode { id: $id }) RETURN x.label AS label`, { id: entityId });
    const label = (labelRes.records[0]?.get("label") ?? null) as string | null;

    // Inbound BFS over active dependency edges.
    const hopOf = new Map<string, number>();
    const viaOf = new Map<string, string>();
    let frontier = [entityId];
    for (let hop = 1; hop <= hops && hopOf.size < maxNodes; hop++) {
      const res = await session.run(
        `MATCH (y:LatticeNode)-[r:CONNECTION]->(x:LatticeNode)
         WHERE x.id IN $frontier AND y.status = 'active' AND r.valid_to = $inf AND r.type IN $depTypes
         RETURN DISTINCT y.id AS id, r.type AS via`,
        { frontier, inf, depTypes }
      );
      const next: string[] = [];
      for (const rec of res.records) {
        const id = rec.get("id") as string;
        if (id === entityId || hopOf.has(id)) continue;
        if (hopOf.size >= maxNodes) break;
        hopOf.set(id, hop);
        viaOf.set(id, rec.get("via") as string);
        next.push(id);
      }
      if (next.length === 0) break;
      frontier = next;
    }

    const ids = [...hopOf.keys()];
    let dependents: ImpactDependent[] = [];
    if (ids.length > 0) {
      const detail = await session.run(
        `MATCH (n:LatticeNode) WHERE n.id IN $ids RETURN n.id AS id, n.label AS label, n.type AS type`,
        { ids }
      );
      dependents = detail.records.map((r) => {
        const id = r.get("id") as string;
        return { id, label: (r.get("label") ?? id) as string, type: (r.get("type") ?? "") as string, via: viaOf.get(id) ?? "", hops: hopOf.get(id) ?? 1 };
      });
      dependents.sort((a, b) => a.hops - b.hops);
    }

    // Owners of the entity and its dependents (who's accountable for the blast radius).
    const affected = [entityId, ...ids];
    const ownerRes = await session.run(
      `MATCH (p:LatticeNode)-[r:CONNECTION]->(t:LatticeNode)
       WHERE t.id IN $affected AND r.type IN $ownerTypes AND r.valid_to = $inf AND p.status = 'active'
       RETURN DISTINCT p.id AS id, p.label AS label, t.id AS owns`,
      { affected, inf, ownerTypes }
    );
    const owners: ImpactOwner[] = ownerRes.records.map((r) => ({ id: r.get("id") as string, label: (r.get("label") ?? "") as string, owns: r.get("owns") as string }));

    // Confirmed procedures that reference the entity by label (textual reference into the procedure).
    let procedures: ImpactProcedure[] = [];
    if (label) {
      const procRes = await session.run(
        `MATCH (pr:Procedure) WHERE coalesce(pr.status,'proposed') = 'confirmed'
           AND (toLower(coalesce(pr.trigger,'')) CONTAINS toLower($label)
                OR toLower(coalesce(pr.escalation,'')) CONTAINS toLower($label)
                OR any(s IN coalesce(pr.steps, []) WHERE toLower(s) CONTAINS toLower($label)))
         RETURN pr.name AS name, pr.trigger AS trigger`,
        { label }
      );
      procedures = procRes.records.map((r) => ({ name: r.get("name") as string, trigger: (r.get("trigger") ?? "") as string }));
    }

    return { entity: entityId, label, dependents, owners, procedures };
  });
}

export interface CausalPrecedent {
  cause: string;
  effect: string;
  effectType: string;
  lagDays: number;
  confidence: number;
}
export interface ImpactPrediction {
  entity: string;
  label: string | null;
  type: string | null;
  /** Causal links this entity has previously caused (direct precedent). */
  directPrecedents: CausalPrecedent[];
  /** Causal links from OTHER entities of the SAME type (analogous precedent). */
  analogousPrecedents: CausalPrecedent[];
  /** Median lifespan (days) of this entity's outgoing edge types, from decay stats. */
  typicalLifespans: Array<{ key: string; medianDays: number; n: number }>;
}

/** Predict likely downstream effects of changing `entityId` from the derived :CAUSES subgraph + decay stats. */
export async function predictImpact(entityId: string): Promise<ImpactPrediction> {
  const meta = await withSession(async (session) => {
    const res = await session.run(`MATCH (x:LatticeNode { id: $id }) RETURN x.label AS label, x.type AS type`, { id: entityId });
    return { label: (res.records[0]?.get("label") ?? null) as string | null, type: (res.records[0]?.get("type") ?? null) as string | null };
  });

  const rows = await withSession(async (session) => {
    const res = await session.run(
      `MATCH (a:LatticeNode)-[r:CAUSES]->(b:LatticeNode)
       RETURN a.id AS cause, a.type AS causeType, b.id AS effect, b.type AS effectType,
              coalesce(r.lag_days, 0) AS lagDays, coalesce(r.confidence, 0) AS confidence`
    );
    return res.records.map((r) => ({
      cause: r.get("cause") as string,
      causeType: (r.get("causeType") ?? "") as string,
      effect: r.get("effect") as string,
      effectType: (r.get("effectType") ?? "") as string,
      lagDays: Number(r.get("lagDays") ?? 0),
      confidence: Number(r.get("confidence") ?? 0),
    }));
  });

  const directPrecedents: CausalPrecedent[] = rows
    .filter((r) => r.cause === entityId)
    .map((r) => ({ cause: r.cause, effect: r.effect, effectType: r.effectType, lagDays: r.lagDays, confidence: r.confidence }));
  const analogousPrecedents: CausalPrecedent[] = meta.type
    ? rows
        .filter((r) => r.cause !== entityId && r.causeType === meta.type)
        .map((r) => ({ cause: r.cause, effect: r.effect, effectType: r.effectType, lagDays: r.lagDays, confidence: r.confidence }))
    : [];

  const decay = await loadDecayStats();
  const typicalLifespans = decay
    .filter((d) => d.medianDays > 0)
    .map((d) => ({ key: d.key, medianDays: Math.round(d.medianDays), n: d.n }))
    .sort((a, b) => a.medianDays - b.medianDays)
    .slice(0, 10);

  return { entity: entityId, label: meta.label, type: meta.type, directPrecedents, analogousPrecedents, typicalLifespans };
}

export interface WhatIfReport {
  entity: string;
  op: string;
  impact: ImpactReport;
  prediction: ImpactPrediction;
  summary: string;
}

/**
 * Read-only "what if we change/remove this?" simulation — combines the blast radius with the causal
 * prediction into a single projection. Makes NO graph mutations.
 */
export async function whatIf(entityId: string, op: "remove" | "transfer" | "change" = "remove"): Promise<WhatIfReport> {
  const [impact, prediction] = await Promise.all([computeImpact(entityId), predictImpact(entityId)]);
  const name = impact.label ?? entityId;
  const summary =
    `If you ${op} "${name}": ${impact.dependents.length} dependent(s), ${impact.owners.length} owner(s), and ` +
    `${impact.procedures.length} confirmed procedure(s) are in the blast radius. ` +
    (prediction.directPrecedents.length
      ? `Historically it has caused ${prediction.directPrecedents.length} downstream change(s).`
      : prediction.analogousPrecedents.length
        ? `Similar entities previously caused ${prediction.analogousPrecedents.length} downstream change(s).`
        : `No causal precedent on record yet.`);
  log.info("what-if computed", { entity: entityId, op, dependents: impact.dependents.length });
  return { entity: entityId, op, impact, prediction, summary };
}
