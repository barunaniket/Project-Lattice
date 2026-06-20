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
import { config } from "../config.js";

export type SituationKind = "risk_spof" | "risk_unowned" | "conflict_ownership" | "trend_watch";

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
      WHERE coalesce(p.status,'active')='active' AND coalesce(t.status,'active')='active'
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
      MATCH (sys:LatticeNode) WHERE sys.type='System' AND coalesce(sys.status,'active')='active'
      OPTIONAL MATCH (x:LatticeNode)-[r:CONNECTION]->(sys)
        WHERE r.type IN ${OWNS} AND r.valid_to = $inf AND coalesce(x.status,'active')='active'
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
        AND coalesce(a.status,'active')='active' AND coalesce(b.status,'active')='active'
        AND coalesce(sys.status,'active')='active'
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
      MATCH (sys:LatticeNode) WHERE sys.type='System' AND coalesce(sys.status,'active')='active'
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

/** Run all read-only detectors and return the combined situation list. */
export async function detectSituations(): Promise<Situation[]> {
  const groups = await Promise.all([
    detectSpof(),
    detectUnowned(),
    detectOwnershipConflict(),
    detectTrendWatch(),
  ]);
  return groups.flat();
}
