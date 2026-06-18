/**
 * Healer: chronological reconciliation (supersession-gated).
 *
 * When the same source asserts the same relationship TYPE to two different targets and both are
 * still open (valid_to = Infinity), the older one MIGHT be superseded — but it might equally be
 * one of many simultaneous, still-true relationships (a gateway can trigger both logs AND a
 * token). So detection only produces CANDIDATES; an LLM (`judgeSupersession`) must confirm the
 * newer relation actually REPLACES the older before we retire it.
 *
 * Failure mode is safe: COEXISTS / uncertainty / error -> no retirement. COEXISTS verdicts are
 * memoized (:CoexistPair) so settled pairs aren't re-judged every cycle. Each retirement is
 * atomic + audited; revert re-opens the window.
 */

import { createHash } from "node:crypto";
import { withSession } from "../db.js";
import { graphMutationLock } from "../lock.js";
import { config } from "../config.js";
import { judgeSupersession } from "../llm.js";
import { recordHeal, TimelineBefore } from "../heal-audit.js";
import { createLogger } from "../logger.js";

const log = createLogger("healer:timeline");

interface Candidate {
  source: string;
  sourceLabel: string;
  type: string;
  oldTarget: string;
  oldTargetLabel: string;
  oldDesc: string | null;
  oldDate: string | null;
  newTarget: string;
  newTargetLabel: string;
  newDesc: string | null;
  newDate: string | null;
  newValidFrom: string;
}

function coexistKey(c: Candidate): string {
  return createHash("sha256")
    .update(
      `${c.source}|${c.type}|${c.oldTarget}|${c.oldDate}|${c.newTarget}|${c.newDate}|${c.oldDesc}|${c.newDesc}`
    )
    .digest("hex");
}

/** Detect superseded-but-still-open candidate pairs (read only — takes no lock). */
async function detect(): Promise<Candidate[]> {
  return withSession(async (session) => {
    const res = await session.run(
      `
      MATCH (src:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
            (src)-[r2:CONNECTION]->(other:LatticeNode)
      WHERE r1.type = r2.type
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND r1.doc_ts < r2.doc_ts
        AND dest.id <> other.id
      RETURN src.id AS source, src.label AS sourceLabel, r1.type AS type,
             dest.id AS oldTarget, dest.label AS oldTargetLabel, r1.description AS oldDesc, r1.document_date AS oldDate,
             other.id AS newTarget, other.label AS newTargetLabel, r2.description AS newDesc, r2.document_date AS newDate,
             r2.valid_from AS newValidFrom
      `,
      { inf: config.validToInfinity }
    );
    return res.records.map((r) => ({
      source: r.get("source"),
      sourceLabel: r.get("sourceLabel"),
      type: r.get("type"),
      oldTarget: r.get("oldTarget"),
      oldTargetLabel: r.get("oldTargetLabel"),
      oldDesc: r.get("oldDesc") ?? null,
      oldDate: r.get("oldDate") ?? null,
      newTarget: r.get("newTarget"),
      newTargetLabel: r.get("newTargetLabel"),
      newDesc: r.get("newDesc") ?? null,
      newDate: r.get("newDate") ?? null,
      newValidFrom: r.get("newValidFrom"),
    }));
  });
}

async function loadCoexistMemo(): Promise<Set<string>> {
  return withSession(async (session) => {
    const res = await session.run(`MATCH (p:CoexistPair) RETURN p.key AS key`);
    return new Set(res.records.map((r) => r.get("key") as string));
  });
}

async function saveCoexistMemo(key: string): Promise<void> {
  await withSession((s) =>
    s.run(`MERGE (p:CoexistPair { key: $key }) ON CREATE SET p.created_at = $now`, { key, now: Date.now() })
  );
}

/** Atomically retire one stale edge + write its audit record. Returns true if it acted. */
async function retire(c: Candidate): Promise<boolean> {
  return graphMutationLock.runExclusive(() =>
    withSession((session) =>
      session.executeWrite(async (tx) => {
        const res = await tx.run(
          `MATCH (s:LatticeNode { id: $source })-[r:CONNECTION { type: $type }]->(t:LatticeNode { id: $target })
           WHERE r.valid_to = $inf
           SET r.valid_to = $newValidFrom
           RETURN count(r) AS n`,
          {
            source: c.source,
            target: c.oldTarget,
            type: c.type,
            inf: config.validToInfinity,
            newValidFrom: c.newValidFrom,
          }
        );
        if (Number(res.records[0]?.get("n") ?? 0) === 0) return false;

        const before: TimelineBefore = {
          source: c.source,
          target: c.oldTarget,
          type: c.type,
          document_date: c.oldDate ?? "",
          prevValidTo: config.validToInfinity,
        };
        await recordHeal(tx, "timeline", `${c.source}-[${c.type}]->${c.oldTarget}`, before, {
          newValidTo: c.newValidFrom,
          newerTarget: c.newTarget,
        });
        log.info("retired superseded edge (LLM-confirmed)", {
          source: c.source,
          type: c.type,
          oldTarget: c.oldTarget,
          newerTarget: c.newTarget,
        });
        return true;
      })
    )
  );
}

/** Run one timeline-healing pass. Returns the number of edges retired. */
export async function runTimelineHealer(): Promise<number> {
  const candidates = await detect();
  if (candidates.length === 0) return 0;

  const coexistMemo = await loadCoexistMemo();
  const retiredKeys = new Set<string>(); // (source|type|oldTarget) already retired this cycle
  let judgeCalls = 0;
  let healed = 0;

  for (const c of candidates) {
    const edgeKey = `${c.source}|${c.type}|${c.oldTarget}`;
    if (retiredKeys.has(edgeKey)) continue;

    const memo = coexistKey(c);
    if (coexistMemo.has(memo)) continue;

    if (judgeCalls >= config.timelineBudgetPerCycle) {
      log.info("timeline judge budget reached; remaining pairs deferred", {
        budget: config.timelineBudgetPerCycle,
      });
      break;
    }
    judgeCalls += 1;

    let supersedes: boolean;
    try {
      supersedes = await judgeSupersession({
        sourceLabel: c.sourceLabel,
        type: c.type,
        olderTargetLabel: c.oldTargetLabel,
        olderDesc: c.oldDesc,
        olderDate: c.oldDate,
        newerTargetLabel: c.newTargetLabel,
        newerDesc: c.newDesc,
        newerDate: c.newDate,
      });
    } catch (err) {
      // LLM unreachable -> fail safe: do NOT retire, and do NOT memo (retry next cycle).
      log.warn("supersession judge failed; leaving edge active", { err: (err as Error).message });
      continue;
    }

    if (!supersedes) {
      await saveCoexistMemo(memo);
      coexistMemo.add(memo);
      continue;
    }

    if (await retire(c)) {
      retiredKeys.add(edgeKey);
      healed += 1;
    }
  }

  if (judgeCalls > 0) log.info("timeline pass complete", { candidates: candidates.length, judgeCalls, healed });
  return healed;
}
