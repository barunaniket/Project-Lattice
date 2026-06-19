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
  // The OLDER edge to retire if the judge confirms supersession.
  retireSource: string;
  retireType: string;
  retireTarget: string;
  newValidFrom: string;
  // Judge framing: a fixed "subject" with an older vs newer related entity.
  pattern: "target" | "source";
  subjectLabel: string; // the entity that stays fixed across the change
  type: string;
  olderLabel: string; // the older related entity (whose edge we'd retire)
  olderDesc: string | null;
  olderDate: string | null;
  newerLabel: string; // the newer related entity that may supersede it
  newerDesc: string | null;
  newerDate: string | null;
}

function coexistKey(c: Candidate): string {
  return createHash("sha256")
    .update(
      `${c.pattern}|${c.retireSource}|${c.type}|${c.retireTarget}|${c.olderDate}|${c.newerLabel}|${c.newerDate}|${c.olderDesc}|${c.newerDesc}`
    )
    .digest("hex");
}

/**
 * Detect superseded-but-still-open candidate pairs (read only — takes no lock). TWO shapes:
 *   - 'target': same SOURCE asserts the same type to two different targets (the original pattern —
 *     "routing now uses Protocol B instead of Protocol A").
 *   - 'source': two different SOURCES assert the same type to the same TARGET (ownership transfer —
 *     "Anna owns the car", later "Ben owns the car"). The older source's edge is the retire target.
 * Both are only CANDIDATES; judgeSupersession confirms SUPERSEDES vs COEXISTS before any retirement.
 */
async function detect(): Promise<Candidate[]> {
  return withSession(async (session) => {
    const targetRes = await session.run(
      `
      MATCH (src:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
            (src)-[r2:CONNECTION]->(other:LatticeNode)
      WHERE r1.type = r2.type
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND r1.doc_ts < r2.doc_ts
        AND dest.id <> other.id
      RETURN src.id AS retireSource, src.label AS subjectLabel, r1.type AS type,
             dest.id AS retireTarget, dest.label AS olderLabel, r1.description AS olderDesc, r1.document_date AS olderDate,
             other.label AS newerLabel, r2.description AS newerDesc, r2.document_date AS newerDate,
             r2.valid_from AS newValidFrom
      `,
      { inf: config.validToInfinity }
    );

    const sourceRes = await session.run(
      `
      MATCH (src1:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
            (src2:LatticeNode)-[r2:CONNECTION]->(dest)
      WHERE r1.type = r2.type
        AND r1.valid_to = $inf AND r2.valid_to = $inf
        AND r1.doc_ts < r2.doc_ts
        AND src1.id <> src2.id
      RETURN src1.id AS retireSource, dest.label AS subjectLabel, r1.type AS type,
             dest.id AS retireTarget, src1.label AS olderLabel, r1.description AS olderDesc, r1.document_date AS olderDate,
             src2.label AS newerLabel, r2.description AS newerDesc, r2.document_date AS newerDate,
             r2.valid_from AS newValidFrom
      `,
      { inf: config.validToInfinity }
    );

    const map = (pattern: "target" | "source") => (r: any): Candidate => ({
      retireSource: r.get("retireSource"),
      retireType: r.get("type"),
      retireTarget: r.get("retireTarget"),
      newValidFrom: r.get("newValidFrom"),
      pattern,
      subjectLabel: r.get("subjectLabel"),
      type: r.get("type"),
      olderLabel: r.get("olderLabel"),
      olderDesc: r.get("olderDesc") ?? null,
      olderDate: r.get("olderDate") ?? null,
      newerLabel: r.get("newerLabel"),
      newerDesc: r.get("newerDesc") ?? null,
      newerDate: r.get("newerDate") ?? null,
    });

    return [...targetRes.records.map(map("target")), ...sourceRes.records.map(map("source"))];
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
            source: c.retireSource,
            target: c.retireTarget,
            type: c.retireType,
            inf: config.validToInfinity,
            newValidFrom: c.newValidFrom,
          }
        );
        if (Number(res.records[0]?.get("n") ?? 0) === 0) return false;

        const before: TimelineBefore = {
          source: c.retireSource,
          target: c.retireTarget,
          type: c.retireType,
          document_date: c.olderDate ?? "",
          prevValidTo: config.validToInfinity,
        };
        await recordHeal(tx, "timeline", `${c.retireSource}-[${c.retireType}]->${c.retireTarget}`, before, {
          newValidTo: c.newValidFrom,
          pattern: c.pattern,
          supersededBy: c.newerLabel,
        });
        log.info("retired superseded edge (LLM-confirmed)", {
          pattern: c.pattern,
          source: c.retireSource,
          type: c.retireType,
          target: c.retireTarget,
          supersededBy: c.newerLabel,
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
    const edgeKey = `${c.retireSource}|${c.retireType}|${c.retireTarget}`;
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
        sourceLabel: c.subjectLabel,
        type: c.type,
        olderTargetLabel: c.olderLabel,
        olderDesc: c.olderDesc,
        olderDate: c.olderDate,
        newerTargetLabel: c.newerLabel,
        newerDesc: c.newerDesc,
        newerDate: c.newerDate,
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
