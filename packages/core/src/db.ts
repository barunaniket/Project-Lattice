/**
 * Single shared Memgraph driver pool.
 *
 * Replaces the three independent neo4j.driver instances that database.ts, queue.ts and
 * weaver.ts each created. A single pool lets ingestion and healing coordinate through one
 * connection lifecycle and is closed exactly once on shutdown.
 */

import neo4j, { Driver, Session } from "neo4j-driver";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("db");

let driver: Driver | null = null;

/** Lazily construct (or return) the process-wide driver. */
export function getDriver(): Driver {
  if (driver === null) {
    driver = neo4j.driver(
      config.boltUrl,
      neo4j.auth.basic(config.boltUser, config.boltPassword),
      { disableLosslessIntegers: true }
    );
  }
  return driver;
}

/** Open a fresh session. Callers are responsible for closing it (use `withSession`). */
export function newSession(): Session {
  return getDriver().session();
}

/** Run `fn` with a session that is always closed, even on throw. */
export async function withSession<T>(fn: (session: Session) => Promise<T>): Promise<T> {
  const session = newSession();
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

/**
 * Idempotent schema setup. Creates the index/uniqueness constraint that the entire
 * system relies on (every node is keyed by `id`). Safe to call on every startup.
 */
export async function initSchema(): Promise<void> {
  await withSession(async (session) => {
    // Memgraph supports CREATE CONSTRAINT ... IS UNIQUE and CREATE INDEX. Both are no-ops
    // if they already exist (we swallow the "already exists" path defensively per statement).
    const statements = [
      "CREATE CONSTRAINT ON (n:LatticeNode) ASSERT n.id IS UNIQUE",
      "CREATE INDEX ON :LatticeNode(id)",
      "CREATE INDEX ON :LatticeNode(type)",
      // status is filtered constantly (active vs tombstoned); index it so those filters don't full-scan.
      "CREATE INDEX ON :LatticeNode(status)",
      // Entity Resolution (identity index): (:ExternalRef {key})-[:IDENTIFIES]->(:LatticeNode). The UNIQUE
      // key ("reftype:value") enforces ONE entity per strong anchor and gives O(1) deterministic lookup.
      "CREATE CONSTRAINT ON (x:ExternalRef) ASSERT x.key IS UNIQUE",
      "CREATE INDEX ON :ExternalRef(key)",
      "CREATE INDEX ON :IngestDoc(status)",
      "CREATE INDEX ON :BrainTask(status)",
      "CREATE INDEX ON :HealEvent(id)",
      // Incremental healing scopes work to recently-touched nodes (heal_dirty); index it so the
      // per-cycle dirty scan doesn't full-scan the graph.
      "CREATE INDEX ON :LatticeNode(heal_dirty)",
      "CREATE INDEX ON :FlapState(target_ref)",
      // Cardinality breaches: the heal loop drains open ones every cycle — index the status filter.
      "CREATE INDEX ON :CardinalityBreach(status)",
      // Argumentation layer: open-disagreement lookups (healer skip-set + /contradictions) filter on status.
      "CREATE INDEX ON :Contradiction(status)",
      "CREATE INDEX ON :Contradiction(id)",
      // §2.5 formal constraints: sweeps MERGE violations by key and list/resolve them by status.
      "CREATE INDEX ON :IntegrityConstraint(name)",
      "CREATE INDEX ON :ConstraintViolation(key)",
      "CREATE INDEX ON :ConstraintViolation(status)",
      // §2.1 ontology: proposal mentions MERGE by name; the periphery cache loads by status.
      "CREATE INDEX ON :OntologyType(name)",
      "CREATE INDEX ON :OntologyType(status)",
      // Commitments (agent-memory step 4): the sweep scans pending-by-due-time every minute.
      "CREATE INDEX ON :Commitment(status)",
      // Source health (T5): one record per source, MERGEd by id on every import run.
      "CREATE INDEX ON :SourceHealth(source)",
      // Access v1: the audit trim + listing sort on timestamp; rules load by class.
      "CREATE INDEX ON :QueryAudit(at)",
      "CREATE INDEX ON :VisibilityRule(source_class)",
    ];
    for (const stmt of statements) {
      try {
        await session.run(stmt);
      } catch (err) {
        // Constraint/index already present, or unsupported syntax on this build — log and continue.
        log.debug("initSchema statement skipped", { stmt, err: (err as Error).message });
      }
    }
    // Guarantee every node has a non-null status so index-eligible `n.status='active'` filters (which
    // replaced `coalesce(n.status,'active')='active'`) stay correct even for any legacy/edge-created node.
    try {
      await session.run("MATCH (n:LatticeNode) WHERE n.status IS NULL SET n.status = 'active'");
    } catch (err) {
      log.debug("status backfill skipped", { err: (err as Error).message });
    }
    // Seed incremental healing: any node without a heal_dirty flag is marked dirty ONCE, so a graph
    // that predates incremental healing gets a full heal pass, after which only ingestion re-dirties.
    try {
      await session.run("MATCH (n:LatticeNode) WHERE n.heal_dirty IS NULL SET n.heal_dirty = true");
    } catch (err) {
      log.debug("heal_dirty seed skipped", { err: (err as Error).message });
    }
  });
  log.info("schema initialized");
}

/** Close the shared pool. Called once during graceful shutdown. */
export async function closeDriver(): Promise<void> {
  if (driver !== null) {
    await driver.close();
    driver = null;
  }
}
