/**
 * Insight detectors — READ-ONLY Cypher that surfaces decision-worthy situations from the brain.
 *
 * These never mutate the graph (only MATCH/RETURN). They exist so the advisor's LLM fires ONLY on a
 * real, grounded trigger — which keeps it cheap (zero LLM calls on a clean graph) and stops it from
 * hallucinating "insights" that aren't backed by the graph. Ownership is modelled as RESPONSIBLE_FOR
 * (the edge type the extractor uses for it).
 */

import { withSession } from "../db.js";
import { computeConfidence } from "../confidence.js";
import { loadDecayStats } from "../temporal.js";
import { config } from "../config.js";

export type SituationKind =
  | "risk_spof"
  | "risk_unowned"
  | "conflict_ownership"
  | "trend_watch"
  | "stale_fact"
  | "change_velocity"
  | "knowledge_silo"
  | "info_flow_lag";

export interface SituationEvidence {
  text: string;
  confidence?: number;
}

export interface Situation {
  kind: SituationKind;
  /** Stable id so the same situation updates an existing :Insight instead of duplicating. */
  key: string;
  title: string;
  entityIds: string[];
  evidence: SituationEvidence[];
  needsExternal: boolean;
  externalQuery?: string;
}

const OWNS = "['RESPONSIBLE_FOR','OWNS']";

/** A person responsible for many active systems — single point of failure / overload. */
async function detectSpof(): Promise<Situation[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (p:LatticeNode)-[r:CONNECTION]->(t:LatticeNode)
      WHERE p.status='active' AND t.status='active'
        AND r.type IN ${OWNS} AND r.valid_to = $inf
      WITH p, collect(DISTINCT t) AS owned
      WHERE size(owned) >= $threshold
      RETURN p.id AS pid, p.label AS plabel, p.source_authority AS auth, coalesce(p.corroboration,0) AS corr,
             [x IN owned | x.id] AS ids, [x IN owned | x.label] AS labels
      `,
      { inf: config.validToInfinity, threshold: config.insightsSpofThreshold }
    );
    return res.records.map((rec) => {
      const labels = rec.get("labels") as string[];
      const conf = computeConfidence({
        sourceAuthority: rec.get("auth") != null ? Number(rec.get("auth")) : null,
        corroboration: Number(rec.get("corr") ?? 0),
      });
      return {
        kind: "risk_spof" as const,
        key: `risk_spof:${rec.get("pid")}`,
        title: `${rec.get("plabel")} owns ${labels.length} systems (single-point-of-failure risk)`,
        entityIds: [rec.get("pid"), ...(rec.get("ids") as string[])],
        evidence: [
          {
            text:
              `${rec.get("plabel")} is the sole responsible owner of ${labels.length} systems ` +
              `(${labels.join(", ")}). Concentrating ownership of multiple systems in one person is a ` +
              `single-point-of-failure and overload risk if they are unavailable.`,
            confidence: conf,
          },
        ],
        needsExternal: false,
      };
    });
  });
}

/** A System with no active owner. */
async function detectUnowned(): Promise<Situation[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (sys:LatticeNode) WHERE sys.type='System' AND sys.status='active'
      OPTIONAL MATCH (x:LatticeNode)-[r:CONNECTION]->(sys)
        WHERE r.type IN ${OWNS} AND r.valid_to = $inf AND x.status='active'
      WITH sys, count(r) AS owners
      WHERE owners = 0
      RETURN sys.id AS sid, sys.label AS slabel
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((rec) => ({
      kind: "risk_unowned" as const,
      key: `risk_unowned:${rec.get("sid")}`,
      title: `${rec.get("slabel")} has no assigned owner`,
      entityIds: [rec.get("sid")],
      evidence: [
        {
          text: `The system "${rec.get("slabel")}" has no active owner in the graph — no one is accountable for its maintenance, security, or incident response.`,
          confidence: 0.75, // deterministic structural fact (the absence is certain)
        },
      ],
      needsExternal: false,
    }));
  });
}

/** Two active owners on the same system — an ownership conflict the healer didn't resolve. */
async function detectOwnershipConflict(): Promise<Situation[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (a:LatticeNode)-[r1:CONNECTION]->(sys:LatticeNode)<-[r2:CONNECTION]-(b:LatticeNode)
      WHERE r1.type='RESPONSIBLE_FOR' AND r2.type='RESPONSIBLE_FOR'
        AND r1.valid_to = $inf AND r2.valid_to = $inf AND a.id < b.id
        AND a.status='active' AND b.status='active' AND sys.status='active'
      RETURN sys.id AS sid, sys.label AS slabel, a.id AS aid, a.label AS al, b.id AS bid, b.label AS bl
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((rec) => ({
      kind: "conflict_ownership" as const,
      key: `conflict_ownership:${rec.get("sid")}`,
      title: `Ambiguous ownership of ${rec.get("slabel")}`,
      entityIds: [rec.get("sid"), rec.get("aid"), rec.get("bid")],
      evidence: [
        {
          text: `Both "${rec.get("al")}" and "${rec.get("bl")}" are listed as current owners of "${rec.get(
            "slabel"
          )}" — only one should be.`,
          confidence: 0.7,
        },
      ],
      needsExternal: false,
    }));
  });
}

/** The most-connected systems — worth checking external trends/news that might warrant action. */
async function detectTrendWatch(topN = 3): Promise<Situation[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (sys:LatticeNode) WHERE sys.type='System' AND sys.status='active'
      OPTIONAL MATCH (sys)-[r:CONNECTION]-(:LatticeNode) WHERE r.valid_to = $inf
      WITH sys, count(r) AS degree
      WHERE degree > 0
      RETURN sys.id AS sid, sys.label AS slabel, degree ORDER BY degree DESC LIMIT ${Math.floor(topN)}
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((rec) => ({
      kind: "trend_watch" as const,
      key: `trend_watch:${rec.get("sid")}`,
      title: `External trend check: ${rec.get("slabel")}`,
      entityIds: [rec.get("sid")],
      evidence: [
        { text: `"${rec.get("slabel")}" is a highly-connected system (degree ${Number(rec.get("degree"))}).` },
      ],
      needsExternal: true,
      externalQuery: String(rec.get("slabel")),
    }));
  });
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * D1 — proactive staleness: flag facts that have OUTLIVED the measured median lifespan for their
 * (edge-type, source-class), before anyone notices they're wrong. "Sam has owned billing 87 days;
 * the median for comms-sourced ownership here is 42 — re-confirm?" Purely statistical (:DecayStat,
 * §1.2), so it proposes re-confirmation, never retirement. Returns [] until decay stats exist.
 */
export async function detectStaleFacts(): Promise<Situation[]> {
  const stats = await loadDecayStats();
  if (stats.length === 0) return [];
  const now = Date.now();
  const out: Situation[] = [];
  for (const st of stats) {
    if (out.length >= config.staleMaxPerSweep) break;
    if (!(st.medianDays > 0)) continue;
    // A fact is "probably stale" once it has lived staleFactor x the median for its kind.
    const cutoffIso = new Date(now - st.medianDays * config.staleFactor * DAY_MS).toISOString().slice(0, 10);
    const rows = await withSession((s) =>
      s.run(
        `
        MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
        WHERE r.type = $type AND coalesce(r.source_class, 'unknown') = $sc
          AND r.valid_to = $inf AND coalesce(r.inferred, false) = false
          AND a.status = 'active' AND b.status = 'active'
          AND coalesce(r.valid_from, r.document_date, '') <> ''
          AND coalesce(r.valid_from, r.document_date) <= $cutoffIso
        RETURN a.id AS aid, a.label AS al, b.id AS bid, b.label AS bl,
               coalesce(r.valid_from, r.document_date) AS since
        ORDER BY since ASC LIMIT 5
        `,
        { type: st.type, sc: st.sourceClass, inf: config.validToInfinity, cutoffIso }
      )
    );
    for (const rec of rows.records) {
      if (out.length >= config.staleMaxPerSweep) break;
      const since = rec.get("since") as string;
      const ageDays = Math.round((now - Date.parse(since)) / DAY_MS);
      out.push({
        kind: "stale_fact",
        key: `stale_fact:${rec.get("aid")}|${st.type}|${rec.get("bid")}`,
        title: `"${rec.get("al")}" ${st.type} "${rec.get("bl")}" may be stale (${ageDays}d vs median ${Math.round(st.medianDays)}d)`,
        entityIds: [rec.get("aid"), rec.get("bid")],
        evidence: [
          {
            text:
              `"${rec.get("al")}" -[${st.type}]-> "${rec.get("bl")}" has been active ${ageDays} days ` +
              `(since ${since}). The measured median lifespan for ${st.type} facts from ${st.sourceClass} ` +
              `sources is ${Math.round(st.medianDays)} days (n=${st.n}) — this fact has outlived it ` +
              `${(ageDays / st.medianDays).toFixed(1)}x and should be re-confirmed with its owner.`,
            confidence: 0.6, // a statistical prior, not a detected error
          },
        ],
        needsExternal: false,
      });
    }
  }
  return out;
}

/**
 * D2 — change velocity: entities whose facts churned unusually fast in a recent window ("the payment
 * flow changed 4x in 30 days — either it's genuinely in flux or the graph is thrashing"). Purely
 * structural over the bitemporal edges: a change = an edge asserted (valid_from) OR retired
 * (valid_to) inside the window. Deterministic; inferred edges excluded.
 */
export async function detectChangeVelocity(): Promise<Situation[]> {
  const sinceIso = new Date(Date.now() - config.velocityWindowDays * DAY_MS).toISOString().slice(0, 10);
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (n:LatticeNode)-[r:CONNECTION]-(:LatticeNode)
      WHERE n.status = 'active' AND coalesce(r.inferred, false) = false
        AND ((coalesce(r.valid_from, '') <> '' AND r.valid_from >= $sinceIso)
             OR (r.valid_to <> $inf AND r.valid_to >= $sinceIso))
      WITH n, count(r) AS changes
      WHERE changes >= $minChanges
      RETURN n.id AS id, n.label AS label, n.type AS type, changes
      ORDER BY changes DESC LIMIT 5
      `,
      { sinceIso, inf: config.validToInfinity, minChanges: config.velocityMinChanges }
    );
    return res.records.map((rec) => {
      const changes = Number(rec.get("changes"));
      return {
        kind: "change_velocity" as const,
        key: `change_velocity:${rec.get("id")}`,
        title: `"${rec.get("label")}" changed ${changes}x in the last ${config.velocityWindowDays} days`,
        entityIds: [rec.get("id")],
        evidence: [
          {
            text:
              `Facts about "${rec.get("label")}" (${rec.get("type")}) were asserted or retired ${changes} times ` +
              `since ${sinceIso} (threshold ${config.velocityMinChanges}). High churn means the area is in flux — ` +
              `documentation and procedures referencing it are likely already out of date.`,
            confidence: 0.7, // structural count over the bitemporal log (the churn itself is certain)
          },
        ],
        needsExternal: false,
      };
    });
  });
}

/**
 * D2 — knowledge silo: a well-connected entity whose facts ALL come from one source class ("only
 * Slack knows anything about the payment retry logic — if that channel history is lost or the one
 * team goes quiet, the company forgets it"). Purely structural over fact provenance.
 */
export async function detectKnowledgeSilos(): Promise<Situation[]> {
  return withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (n:LatticeNode)-[r:CONNECTION]-(:LatticeNode)
      WHERE n.status = 'active' AND r.valid_to = $inf AND coalesce(r.inferred, false) = false
      WITH n, count(r) AS degree, collect(DISTINCT coalesce(r.source_class, 'unknown')) AS classes
      WHERE degree >= $minDegree AND size(classes) = 1 AND classes[0] <> 'unknown'
      RETURN n.id AS id, n.label AS label, n.type AS type, degree, classes[0] AS onlyClass
      ORDER BY degree DESC LIMIT 5
      `,
      { inf: config.validToInfinity, minDegree: config.siloMinDegree }
    );
    return res.records.map((rec) => {
      const onlyClass = rec.get("onlyClass") as string;
      const degree = Number(rec.get("degree"));
      return {
        kind: "knowledge_silo" as const,
        key: `knowledge_silo:${rec.get("id")}`,
        title: `"${rec.get("label")}" is known only through ${onlyClass} (${degree} facts, single source class)`,
        entityIds: [rec.get("id")],
        evidence: [
          {
            text:
              `All ${degree} facts about "${rec.get("label")}" (${rec.get("type")}) come from ${onlyClass} ` +
              `sources — no wiki page, no structured record, no second channel corroborates it. If that ` +
              `source goes quiet or its history is lost, the company loses this knowledge entirely.`,
            confidence: 0.7,
          },
        ],
        needsExternal: false,
      };
    });
  });
}

/**
 * D2 — information-flow lag: one source class's newest fact about an entity trails another class's
 * by weeks ("Slack knows things about Billing the wiki won't learn for a month — the wiki is a
 * lagging copy"). Measured as the doc-date skew between per-class newest facts.
 */
export async function detectInfoFlowLag(): Promise<Situation[]> {
  const rows = await withSession(async (s) => {
    const res = await s.run(
      `
      MATCH (n:LatticeNode)-[r:CONNECTION]-(:LatticeNode)
      WHERE n.status = 'active' AND r.valid_to = $inf AND coalesce(r.inferred, false) = false
        AND coalesce(r.doc_ts, 0) > 0
      WITH n, coalesce(r.source_class, 'unknown') AS sc, max(coalesce(r.doc_ts, 0)) AS newest
      WITH n, collect({ sc: sc, newest: newest }) AS perClass
      WHERE size(perClass) >= 2
      RETURN n.id AS id, coalesce(n.label, n.id) AS label, n.type AS type, perClass
      LIMIT 200
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((rec) => ({
      id: rec.get("id") as string,
      label: rec.get("label") as string,
      type: (rec.get("type") ?? "") as string,
      perClass: (rec.get("perClass") as Array<{ sc: string; newest: number }>) ?? [],
    }));
  });

  const out: Situation[] = [];
  for (const row of rows) {
    const sorted = [...row.perClass].sort((a, b) => b.newest - a.newest);
    const freshest = sorted[0];
    const stalest = sorted[sorted.length - 1];
    const lagDays = Math.floor((freshest.newest - stalest.newest) / DAY_MS);
    if (lagDays < config.infoFlowLagDays) continue;
    out.push({
      kind: "info_flow_lag",
      key: `info_flow_lag:${row.id}`,
      title: `"${row.label}": ${stalest.sc} lags ${freshest.sc} by ${lagDays} days`,
      entityIds: [row.id],
      evidence: [
        {
          text:
            `The newest ${stalest.sc} fact about "${row.label}" (${row.type}) is ${lagDays} days older than ` +
            `the newest ${freshest.sc} fact — whoever relies on ${stalest.sc} for this entity is working ` +
            `from stale information. Consider updating the lagging source or re-confirming its facts.`,
          confidence: 0.65,
        },
      ],
      needsExternal: false,
    });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key)).slice(0, 5);
}

/** Run all read-only detectors and return the combined situation list. */
export async function detectSituations(): Promise<Situation[]> {
  const groups = await Promise.all([
    detectSpof(),
    detectUnowned(),
    detectOwnershipConflict(),
    detectTrendWatch(),
    detectStaleFacts(),
    detectChangeVelocity(),
    detectKnowledgeSilos(),
    detectInfoFlowLag(),
  ]);
  return groups.flat();
}
