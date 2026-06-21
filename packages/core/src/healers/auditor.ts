/**
 * Daily pattern auditor (ROADMAP #5). The healer's ceiling is its FIXED detector set (timeline / dedup /
 * redundancy / integrity) — a genuinely new KIND of inconsistency is invisible because nothing flags it.
 * Once per day an LLM samples the graph for weirdness none of those detectors catch and PROPOSES new
 * detector patterns (a Cypher shape + rationale) into a :ProposedPattern review queue.
 *
 * READ-ONLY against the world graph (only writes its own :ProposedPattern label) and human-in-the-loop:
 * proposals are reviewed and, if good, codified into a real detector by hand. Never auto-added (a bad
 * auto-detector could mass-mutate the graph). Fail-safe: empty/garbled LLM output -> nothing proposed.
 */

import { randomUUID } from "node:crypto";
import { withSession } from "../db.js";
import { chatComplete } from "../llm.js";
import { config } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:auditor");

export type ProposedPatternStatus = "open" | "accepted" | "dismissed";

export interface ProposedPattern {
  id: string;
  name: string;
  description: string;
  cypher: string;
  status: ProposedPatternStatus;
  updatedAt: number;
}

async function sampleGraph(limit: number): Promise<string> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (a:LatticeNode)-[r:CONNECTION]->(b:LatticeNode)
       WHERE a.status = 'active' AND b.status = 'active' AND r.valid_to = $inf
       RETURN a.label AS al, a.type AS at, r.type AS rt, r.description AS rd, b.label AS bl, b.type AS bt
       ORDER BY coalesce(r.updated_at, 0) DESC LIMIT ${Math.floor(limit)}`,
      { inf: config.validToInfinity }
    );
    return r.records
      .map((x) => `(${x.get("al")}:${x.get("at")}) -[${x.get("rt")}]-> (${x.get("bl")}:${x.get("bt")})${x.get("rd") ? `  // ${x.get("rd")}` : ""}`)
      .join("\n");
  });
}

const SYSTEM =
  "You audit a company knowledge graph for INCONSISTENCIES that its existing detectors miss. The existing " +
  "detectors already catch: (1) timeline supersession, (2) duplicate nodes, (3) redundant parallel edges, " +
  "(4) integrity (dangling edges, self-loops, bad date windows). Propose ONLY genuinely NEW kinds of " +
  "weirdness none of those catch — contradictions, impossible relationships, suspicious structures. For " +
  "each (max 3) output ONE line, EXACTLY:\n" +
  "PATTERN: <short name> | WHY: <one sentence> | SHAPE: <a Cypher MATCH ... WHERE ... shape that finds it>\n" +
  "If nothing new stands out, reply with exactly: NONE";

/** One auditor sweep. Returns the number of patterns proposed. Read-only against the world graph. */
export async function runPatternAudit(): Promise<number> {
  const sample = await sampleGraph(config.auditSampleSize);
  if (!sample) return 0;

  const out = await chatComplete(SYSTEM, `GRAPH SAMPLE (current relationships):\n${sample}`, {
    temperature: 0.2,
    maxTokens: 500,
  });
  if (!out || /^\s*NONE\s*$/i.test(out.trim())) {
    log.info("pattern audit complete", { proposed: 0 });
    return 0;
  }

  const lines = out.split("\n").map((l) => l.trim()).filter((l) => /^PATTERN:/i.test(l));
  let written = 0;
  for (const line of lines.slice(0, 3)) {
    const m = line.match(/PATTERN:\s*(.*?)\s*\|\s*WHY:\s*(.*?)\s*\|\s*SHAPE:\s*(.*)$/i);
    if (!m) continue;
    const [, name, why, shape] = m;
    try {
      await withSession((s) =>
        s.run(
          `MERGE (p:ProposedPattern { name: $name })
           ON CREATE SET p.id = $id, p.status = 'open', p.created_at = $now
           SET p.description = $why, p.cypher = $shape, p.updated_at = $now`,
          { name: name.slice(0, 120), why, shape, id: randomUUID(), now: Date.now() }
        )
      );
      written++;
    } catch (err) {
      log.warn("store proposed pattern failed", { err: (err as Error).message });
    }
  }
  log.info("pattern audit complete", { proposed: written });
  return written;
}

function rowToPattern(n: Record<string, unknown>): ProposedPattern {
  return {
    id: (n.id as string) ?? "",
    name: (n.name as string) ?? "",
    description: (n.description as string) ?? "",
    cypher: (n.cypher as string) ?? "",
    status: ((n.status as string) ?? "open") as ProposedPatternStatus,
    updatedAt: Number(n.updated_at ?? 0),
  };
}

export async function listProposedPatterns(status?: ProposedPatternStatus): Promise<ProposedPattern[]> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (p:ProposedPattern) ${status ? "WHERE p.status = $status" : ""} RETURN p ORDER BY p.updated_at DESC`,
      { status }
    );
    return r.records.map((x) => rowToPattern(x.get("p").properties));
  });
}

export async function setProposedPatternStatus(name: string, status: ProposedPatternStatus): Promise<boolean> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (p:ProposedPattern { name: $name }) SET p.status = $status, p.updated_at = $now RETURN p.name AS n`,
      { name, status, now: Date.now() }
    );
    return r.records.length > 0;
  });
}

export async function proposedPatternCount(): Promise<number> {
  try {
    return await withSession(async (s) => {
      const r = await s.run("MATCH (p:ProposedPattern) RETURN count(p) AS n");
      return Number(r.records[0]?.get("n") ?? 0);
    });
  } catch {
    return 0;
  }
}

export async function resetProposedPatterns(): Promise<void> {
  try {
    await withSession((s) => s.run("MATCH (p:ProposedPattern) DETACH DELETE p"));
  } catch (err) {
    log.warn("resetProposedPatterns skipped", { err: (err as Error).message });
  }
}
