/**
 * Backup / restore — disaster recovery for a brain that runs 24×7 for months.
 *
 * Memgraph's own durability (WAL + periodic snapshots into the compose volume) protects against
 * restarts; THIS protects against everything else — a corrupted volume, a bad bulk operation, a
 * machine move, or "snapshot before the risky experiment". One JSON file holds the ENTIRE graph:
 * every label (LatticeNode, HealEvent, memos, proposals, runs, …), every relationship, every
 * property — so the heal audit trail and learning stores survive with the facts.
 *
 * Restore strategy (Cypher can't parameterize labels/rel-types): rows are grouped by their
 * validated label-combo / rel-type and written with literal labels; relationships resolve their
 * endpoints through a temporary indexed `:__Restore(__ridx)` label that is stripped at the end.
 * Restore REFUSES to run on a non-empty graph unless `wipe: true` — it is the explicit
 * "replace everything" operation, never a merge.
 */

import { writeFileSync, readFileSync } from "node:fs";
import { withSession } from "./db.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("backup");

const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BATCH = 2000;

export interface GraphBackup {
  version: 1;
  createdAt: number;
  boltUrl: string;
  nodes: Array<{ idx: number; labels: string[]; props: Record<string, unknown> }>;
  rels: Array<{ from: number; to: number; type: string; props: Record<string, unknown> }>;
  /** Qdrant snapshot names triggered alongside (informational — they live in the qdrant volume). */
  qdrantSnapshots: Record<string, string>;
}

/** Export the whole graph (all labels) + trigger Qdrant snapshots. Returns the backup object. */
export async function backupGraph(): Promise<GraphBackup> {
  const nodes: GraphBackup["nodes"] = [];
  const idxOf = new Map<string, number>(); // internal element id -> export index

  await withSession(async (s) => {
    let skip = 0;
    for (;;) {
      const r = await s.run(`MATCH (n) RETURN id(n) AS iid, labels(n) AS labels, properties(n) AS props
                             ORDER BY id(n) SKIP ${skip} LIMIT ${BATCH}`);
      if (r.records.length === 0) break;
      for (const rec of r.records) {
        const idx = nodes.length;
        idxOf.set(String(rec.get("iid")), idx);
        nodes.push({ idx, labels: (rec.get("labels") as string[]) ?? [], props: rec.get("props") as Record<string, unknown> });
      }
      skip += BATCH;
    }
  });

  const rels: GraphBackup["rels"] = [];
  await withSession(async (s) => {
    let skip = 0;
    for (;;) {
      const r = await s.run(`MATCH (a)-[rel]->(b) RETURN id(a) AS fa, id(b) AS fb, type(rel) AS t, properties(rel) AS props
                             ORDER BY id(rel) SKIP ${skip} LIMIT ${BATCH}`);
      if (r.records.length === 0) break;
      for (const rec of r.records) {
        const from = idxOf.get(String(rec.get("fa")));
        const to = idxOf.get(String(rec.get("fb")));
        if (from === undefined || to === undefined) continue; // node page raced a delete — skip cleanly
        rels.push({ from, to, type: rec.get("t") as string, props: rec.get("props") as Record<string, unknown> });
      }
      skip += BATCH;
    }
  });

  // Best-effort Qdrant snapshots (they persist inside the qdrant volume; failure never blocks a backup).
  const qdrantSnapshots: Record<string, string> = {};
  for (const collection of [config.qdrantCollection, config.communitiesCollection, config.agentMemoryCollection]) {
    try {
      const res = await fetch(`${config.qdrantUrl}/collections/${collection}/snapshots`, { method: "POST" });
      if (res.ok) {
        const body = (await res.json()) as { result?: { name?: string } };
        if (body.result?.name) qdrantSnapshots[collection] = body.result.name;
      }
    } catch {
      /* qdrant down or collection missing — the graph backup still stands alone */
    }
  }

  log.info("graph backup collected", { nodes: nodes.length, rels: rels.length, qdrant: Object.keys(qdrantSnapshots).length });
  return { version: 1, createdAt: Date.now(), boltUrl: config.boltUrl, nodes, rels, qdrantSnapshots };
}

/** Write a backup to disk (pretty small graphs stay diffable; big ones stay loadable). */
export async function backupToFile(path: string): Promise<GraphBackup> {
  const backup = await backupGraph();
  writeFileSync(path, JSON.stringify(backup));
  log.info("backup written", { path });
  return backup;
}

function labelKey(labels: string[]): string {
  return [...labels].sort().join(":");
}

/**
 * Restore a backup into the graph. Fail-closed: refuses on a non-empty graph unless `wipe` is set.
 * Returns {nodes, rels} counts written.
 */
export async function restoreGraph(backup: GraphBackup, opts: { wipe?: boolean } = {}): Promise<{ nodes: number; rels: number }> {
  if (backup.version !== 1) throw new Error(`unsupported backup version ${(backup as { version: unknown }).version}`);
  for (const n of backup.nodes) {
    if (!n.labels.every((l) => SAFE_NAME.test(l))) throw new Error(`unsafe label in backup: ${n.labels.join(",")}`);
  }
  for (const r of backup.rels) {
    if (!SAFE_NAME.test(r.type)) throw new Error(`unsafe relationship type in backup: ${r.type}`);
  }

  await withSession(async (s) => {
    const count = await s.run(`MATCH (n) RETURN count(n) AS n`);
    const existing = Number(count.records[0]?.get("n") ?? 0);
    if (existing > 0 && !opts.wipe) {
      throw new Error(`graph is not empty (${existing} nodes) — pass wipe to replace it`);
    }
    if (existing > 0) await s.run(`MATCH (n) DETACH DELETE n`);
  });

  // Nodes, grouped by label combination so labels can be written as (validated) literals. Every node
  // gets the temporary :__Restore label + __ridx so relationships can resolve endpoints via an index.
  const byLabels = new Map<string, GraphBackup["nodes"]>();
  for (const n of backup.nodes) {
    const key = labelKey(n.labels);
    const group = byLabels.get(key) ?? [];
    group.push(n);
    byLabels.set(key, group);
  }
  await withSession(async (s) => {
    try {
      await s.run(`CREATE INDEX ON :__Restore(__ridx)`);
    } catch {
      /* already exists */
    }
    for (const [key, group] of byLabels) {
      const labels = key ? key.split(":").map((l) => `:${l}`).join("") : "";
      for (let i = 0; i < group.length; i += BATCH) {
        await s.run(
          `UNWIND $rows AS row
           CREATE (n${labels}:__Restore)
           SET n = row.props, n.__ridx = row.idx`,
          { rows: group.slice(i, i + BATCH).map((n) => ({ idx: n.idx, props: n.props })) }
        );
      }
    }
  });

  // Relationships, grouped by (validated) type literal; endpoints resolved via the :__Restore index.
  const byType = new Map<string, GraphBackup["rels"]>();
  for (const r of backup.rels) {
    const group = byType.get(r.type) ?? [];
    group.push(r);
    byType.set(r.type, group);
  }
  await withSession(async (s) => {
    for (const [type, group] of byType) {
      for (let i = 0; i < group.length; i += BATCH) {
        await s.run(
          `UNWIND $rows AS row
           MATCH (a:__Restore { __ridx: row.from }), (b:__Restore { __ridx: row.to })
           CREATE (a)-[r:${type}]->(b)
           SET r = row.props`,
          { rows: group.slice(i, i + BATCH).map((r) => ({ from: r.from, to: r.to, props: r.props })) }
        );
      }
    }
    // Strip the scaffolding.
    await s.run(`MATCH (n:__Restore) REMOVE n:__Restore, n.__ridx`);
  });

  log.info("graph restored", { nodes: backup.nodes.length, rels: backup.rels.length });
  return { nodes: backup.nodes.length, rels: backup.rels.length };
}

export async function restoreFromFile(path: string, opts: { wipe?: boolean } = {}): Promise<{ nodes: number; rels: number }> {
  const backup = JSON.parse(readFileSync(path, "utf8")) as GraphBackup;
  return restoreGraph(backup, opts);
}
