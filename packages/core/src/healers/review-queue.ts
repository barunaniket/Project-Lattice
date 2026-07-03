/**
 * Heal review queue — the escape hatch for decisions the healer is NOT confident enough to make
 * automatically.
 *
 * The dedup judge is conservative by design (a wrong merge is destructive and hard to undo), so it
 * refuses to merge genuinely-ambiguous aliases ("Metrics Service" vs "Metrics API"). Without this
 * queue those pairs stay split FOREVER and silently. Instead, when structural similarity is strong
 * but the judge ruled DISTINCT, we record a :HealProposal for a human to confirm — turning a silent
 * permanent split into a reviewable item. Accepting applies the merge (and teaches the alias);
 * dismissing leaves them separate.
 */

import { randomUUID } from "node:crypto";
import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { unpackEmbedding } from "../embedding-codec.js";
import { mergeNodes, chooseSurvivor, type NodeRow } from "./dedup.js";
import { recordAlias } from "../alias.js";
import { createLogger } from "../logger.js";

const log = createLogger("heal-review");

export type HealProposalStatus = "open" | "accepted" | "dismissed";

export interface HealProposal {
  id: string;
  kind: "merge";
  aId: string;
  bId: string;
  aLabel: string;
  bLabel: string;
  sim: number;
  reason: string;
  status: HealProposalStatus;
  createdAt: number;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Record a merge a human should review (idempotent per pair; reopens if previously resolved-but-still-split). */
export async function proposeMerge(
  aId: string,
  bId: string,
  aLabel: string,
  bLabel: string,
  sim: number,
  reason: string
): Promise<void> {
  const key = pairKey(aId, bId);
  try {
    await withSession((s) =>
      s.run(
        `MERGE (p:HealProposal { key: $key })
         ON CREATE SET p.id = $id, p.kind = 'merge', p.a_id = $aId, p.b_id = $bId,
                       p.a_label = $aLabel, p.b_label = $bLabel, p.sim = $sim, p.reason = $reason,
                       p.status = 'open', p.created_at = $now
         ON MATCH SET p.sim = $sim, p.reason = $reason,
                      p.status = CASE WHEN p.status = 'dismissed' THEN 'dismissed' ELSE 'open' END`,
        { key, id: "hp_" + randomUUID().slice(0, 12), aId, bId, aLabel, bLabel, sim, reason, now: Date.now() }
      )
    );
  } catch (err) {
    log.debug("proposeMerge failed", { err: (err as Error).message });
  }
}

/** List proposals, newest first, optionally filtered by status. */
export async function listHealProposals(status?: HealProposalStatus): Promise<HealProposal[]> {
  return withSession(async (s) => {
    const res = await s.run(
      status
        ? `MATCH (p:HealProposal { status: $status }) RETURN p ORDER BY p.created_at DESC`
        : `MATCH (p:HealProposal) RETURN p ORDER BY p.created_at DESC`,
      { status }
    );
    return res.records.map((r) => {
      const p = r.get("p").properties;
      return {
        id: p.id,
        kind: p.kind,
        aId: p.a_id,
        bId: p.b_id,
        aLabel: p.a_label,
        bLabel: p.b_label,
        sim: Number(p.sim ?? 0),
        reason: p.reason ?? "",
        status: p.status,
        createdAt: Number(p.created_at ?? 0),
      };
    });
  });
}

async function loadNodeRow(id: string): Promise<NodeRow | null> {
  return withSession(async (s) => {
    const r = await s.run(
      `MATCH (n:LatticeNode { id: $id }) WHERE n.status = 'active'
       RETURN n.id AS id, n.type AS type, n.label AS label, n.embedding AS embedding, n.created_at AS createdAt`,
      { id }
    );
    const x = r.records[0];
    if (!x) return null;
    return {
      id: x.get("id"),
      type: x.get("type"),
      label: x.get("label"),
      embedding: unpackEmbedding(x.get("embedding")),
      createdAt: Number(x.get("createdAt") ?? 0),
    };
  });
}

/**
 * Resolve a proposal. accept=true performs the merge (human override of the judge) atomically and
 * teaches the alias so extraction stops recreating the split; accept=false leaves them separate.
 * Returns false if the proposal is missing or its nodes are gone.
 */
export async function resolveHealProposal(id: string, accept: boolean): Promise<boolean> {
  const found = await withSession((s) =>
    s.run(`MATCH (p:HealProposal { id: $id }) RETURN p.a_id AS a, p.b_id AS b, p.status AS status`, { id })
  );
  const rec = found.records[0];
  if (!rec) return false;
  if (rec.get("status") !== "open") return false; // already resolved

  if (accept) {
    const a = await loadNodeRow(rec.get("a"));
    const b = await loadNodeRow(rec.get("b"));
    if (!a || !b) return false;
    const { survivor, duplicate } = chooseSurvivor(a, b);
    await mergeNodes(survivor, duplicate);
    await recordAlias(duplicate.label, survivor.id, survivor.label);
    log.info("heal proposal accepted -> merged", { id, survivor: survivor.id, duplicate: duplicate.id });
  }
  await withSession((s) =>
    s.run(`MATCH (p:HealProposal { id: $id }) SET p.status = $status, p.resolved_at = $now`, {
      id,
      status: accept ? "accepted" : "dismissed",
      now: Date.now(),
    })
  );
  return true;
}

/** Count of open proposals (for the console badge). */
export async function openProposalCount(): Promise<number> {
  return withSession(async (s) => {
    const r = await s.run(`MATCH (p:HealProposal { status: 'open' }) RETURN count(p) AS n`);
    return Number(r.records[0]?.get("n") ?? 0);
  });
}
