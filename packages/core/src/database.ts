import { GraphFragment } from "./extractor.js";
import { withSession } from "./db.js";
import { embedBatch } from "./llm.js";
import { openai } from "./extractor.js";
import { config } from "./config.js";
import { Provenance } from "./provenance.js";
import { markNodesDirty } from "./healers/heal-scope.js";
import { flagCardinalityBreaches } from "./cardinality.js";
import { createLogger } from "./logger.js";

const log = createLogger("database");

/** Convert an ISO `YYYY-MM-DD` (or any Date-parseable string) into a comparable epoch-ms int. */
export function docTimestamp(documentDate?: string | null): number {
  const t = documentDate ? Date.parse(documentDate) : NaN;
  // Unknown/unparseable date -> 0 (treated as OLDEST), NOT now. An undated fact must never out-recency
  // a dated one — e.g. an undated bulk doc must not override a dated comms message just by being
  // ingested today. (Authority is handled separately by best-source-wins; recency != trust.)
  return Number.isFinite(t) ? t : 0;
}

/**
 * Fetches every ACTIVE entity currently committed to the graph.
 * Used as an extraction reference layer for the LLM to prevent synonym duplication.
 * Tombstoned (merged-away) nodes are excluded so the LLM never re-links to dead ids.
 */
export async function getExistingSystemEntities(): Promise<
  Array<{ id: string; type: string; label: string }>
> {
  return withSession(async (session) => {
    try {
      const result = await session.run(`
        MATCH (n:LatticeNode)
        WHERE n.status = 'active'
        RETURN n.id AS id, n.type AS type, n.label AS label
      `);
      return result.records.map((record) => ({
        id: record.get("id"),
        type: record.get("type"),
        label: record.get("label"),
      }));
    } catch (error) {
      log.error("failed to fetch existing system entities", { error });
      return [];
    }
  });
}

/**
 * Reconciles and commits an extracted graph fragment into Memgraph.
 *
 * Upgrades over the original:
 *  - Edges now carry temporal fields (document_date, doc_ts, valid_from, valid_to,
 *    last_source_doc) so the timeline healer has real data to act on.
 *  - Nodes carry an embedding (recomputed only when the label changes) for the dedup
 *    pre-filter. Embedding failures are non-fatal — the graph still commits.
 *  - The demo-specific 'central_audit_ledger' pruning is GONE; OVERRIDES/route-diversion
 *    semantics are now handled generically + audited by the timeline & integrity healers.
 *
 * NOTE: this function does NOT take the graph mutation lock; the caller (ingest drain)
 * wraps it so the commit is serialized against healing.
 *
 * @param sourceDoc identifier of the document this fragment came from (provenance).
 */
export async function reconcileAndCommitGraph(
  fragment: GraphFragment,
  provenance?: Provenance
): Promise<void> {
  // Default to "" (never undefined): Memgraph rejects an undefined query param, and an undated doc must
  // commit cleanly — docTimestamp("") -> 0 keeps it from out-recencing dated facts.
  const documentDate = fragment.document_date ?? "";
  const docTs = docTimestamp(documentDate);
  // Provenance attached at commit (known from the ingesting path, never extracted by the LLM).
  const sourceDoc = provenance?.sourceRef ?? "unknown";
  const sourceClass = provenance?.sourceClass ?? null;
  const sourceAuthority = provenance?.sourceAuthority ?? null;
  const sourceRef = provenance?.sourceRef ?? null;

  await withSession(async (session) => {
    log.info("reconciling fragment", {
      sourceDoc,
      nodes: fragment.nodes.length,
      edges: fragment.edges.length,
      documentDate,
    });

    // --- Nodes: ONE UNWIND upsert for the whole fragment, then batch-embed only changed labels. ---
    if (fragment.nodes.length > 0) {
      const res = await session.run(
        `
        UNWIND $nodes AS row
        MERGE (n:LatticeNode { id: row.id })
        ON CREATE SET n.type = row.type, n.label = row.label, n.status = 'active',
                      n.created_at = timestamp(), n.last_seen = timestamp(),
                      n.source_class = $sourceClass, n.source_authority = $sourceAuthority, n.source_ref = $sourceRef,
                      n.source_refs = CASE WHEN $sourceRef IS NULL THEN [] ELSE [$sourceRef] END,
                      n.corroboration = CASE WHEN $sourceRef IS NULL THEN 0 ELSE 1 END
        ON MATCH SET n.last_seen = timestamp(), n.label = row.label, n.type = row.type,
                     n.source_refs = CASE WHEN $sourceRef IS NOT NULL AND NOT $sourceRef IN coalesce(n.source_refs, [])
                                          THEN coalesce(n.source_refs, []) + $sourceRef ELSE coalesce(n.source_refs, []) END,
                     n.source_class = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                           THEN $sourceClass ELSE n.source_class END,
                     n.source_ref = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                         THEN $sourceRef ELSE n.source_ref END,
                     n.source_authority = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                               THEN $sourceAuthority ELSE n.source_authority END
        SET n.corroboration = size(coalesce(n.source_refs, []))
        RETURN row.id AS id, row.label AS label, n.embedding_label AS embeddingLabel
        `,
        {
          nodes: fragment.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label })),
          sourceClass,
          sourceAuthority,
          sourceRef,
        }
      );

      // (Re)embed only nodes whose label changed or that are new — a single batched embed call.
      const toEmbed = res.records
        .filter((r) => (r.get("embeddingLabel") ?? null) !== r.get("label"))
        .map((r) => ({ id: r.get("id") as string, label: r.get("label") as string }));
      if (toEmbed.length > 0) {
        try {
          const vectors = await embedBatch(toEmbed.map((n) => n.label));
          await session.run(
            `UNWIND $rows AS row
             MATCH (n:LatticeNode { id: row.id })
             SET n.embedding = row.vec, n.embedding_label = row.label`,
            { rows: toEmbed.map((n, i) => ({ id: n.id, label: n.label, vec: vectors[i] })) }
          );
        } catch (err) {
          // Non-fatal: the dedup healer lazily backfills missing embeddings later.
          log.warn("batch embedding failed; nodes committed without vectors", {
            count: toEmbed.length,
            err: (err as Error).message,
          });
        }
      }
    }

    // --- Edges: ONE UNWIND temporal upsert keyed by (source, type, target). ---
    if (fragment.edges.length > 0) {
      await session.run(
        `
        UNWIND $edges AS row
        MERGE (source:LatticeNode { id: row.source })
          ON CREATE SET source.status = 'active', source.created_at = timestamp()
        MERGE (target:LatticeNode { id: row.target })
          ON CREATE SET target.status = 'active', target.created_at = timestamp()
        MERGE (source)-[r:CONNECTION { type: row.type }]->(target)
          ON CREATE SET r.created_at = timestamp(), r.updated_at = timestamp(),
                        r.description = row.description, r.last_source_doc = $sourceDoc,
                        r.document_date = $documentDate, r.doc_ts = $docTs,
                        r.valid_from = $documentDate, r.valid_to = $validToInfinity,
                        r.source_class = $sourceClass, r.source_authority = $sourceAuthority, r.source_ref = $sourceRef,
                        r.source_refs = CASE WHEN $sourceRef IS NULL THEN [] ELSE [$sourceRef] END,
                        r.corroboration = CASE WHEN $sourceRef IS NULL THEN 0 ELSE 1 END,
                        r.inferred = false
          ON MATCH SET r.updated_at = timestamp(), r.description = row.description,
                       r.last_source_doc = $sourceDoc,
                       r.source_refs = CASE WHEN $sourceRef IS NOT NULL AND NOT $sourceRef IN coalesce(r.source_refs, [])
                                            THEN coalesce(r.source_refs, []) + $sourceRef ELSE coalesce(r.source_refs, []) END,
                       r.document_date = CASE WHEN $docTs > coalesce(r.doc_ts, 0)
                                              THEN $documentDate ELSE r.document_date END,
                       r.doc_ts = CASE WHEN $docTs > coalesce(r.doc_ts, 0)
                                       THEN $docTs ELSE r.doc_ts END,
                       r.source_class = CASE WHEN $sourceAuthority > coalesce(r.source_authority, -1.0)
                                             THEN $sourceClass ELSE r.source_class END,
                       r.source_ref = CASE WHEN $sourceAuthority > coalesce(r.source_authority, -1.0)
                                           THEN $sourceRef ELSE r.source_ref END,
                       r.source_authority = CASE WHEN $sourceAuthority > coalesce(r.source_authority, -1.0)
                                                 THEN $sourceAuthority ELSE r.source_authority END,
                       r.inferred = false, r.inference_type = null, r.derived_from = null
        SET r.corroboration = size(coalesce(r.source_refs, []))
        `,
        {
          edges: fragment.edges.map((e) => ({
            source: e.source,
            target: e.target,
            type: e.type,
            description: e.description,
          })),
          sourceDoc,
          documentDate,
          docTs,
          validToInfinity: config.validToInfinity,
          sourceClass,
          sourceAuthority,
          sourceRef,
        }
      );

      // Event-driven cardinality check: flag any single-holder target this commit pushed over its
      // limit (e.g. a second RESPONSIBLE_FOR owner). Cheap Cypher only — no LLM inside the lock; the
      // heal loop resolves the breach (judge + retire) outside the lock next cycle.
      await flagCardinalityBreaches(
        session,
        fragment.edges.map((e) => ({ source: e.source, target: e.target, type: e.type }))
      );
    }

    log.info("reconcile complete", {
      sourceDoc,
      nodes: fragment.nodes.length,
      edges: fragment.edges.length,
    });
  });

  // Mark every touched node dirty so the next heal cycle scopes its (expensive) judging to exactly
  // the region this commit changed, instead of re-judging the whole graph.
  const touched = new Set<string>();
  for (const n of fragment.nodes) touched.add(n.id);
  for (const e of fragment.edges) {
    touched.add(e.source);
    touched.add(e.target);
  }
  await markNodesDirty([...touched]);
}

/** Canonical identity of an edge: "source|TYPE|target". Used to record an inference's premises. */
export function edgeKey(source: string, type: string, target: string): string {
  return `${source}|${type}|${target}`;
}

/**
 * Dynamically compiles a node's local graph topology into a human-readable Markdown
 * summary panel on demand. Direction-agnostic; excludes tombstoned neighbors.
 */
export async function generateNodeMarkdownSummary(nodeId: string): Promise<string> {
  return withSession(async (session) => {
    try {
      const result = await session.run(
        `
        MATCH (target:LatticeNode { id: $id })
        OPTIONAL MATCH (target)-[r:CONNECTION]-(neighbor:LatticeNode)
        WHERE neighbor.status = 'active'
        RETURN target, r, neighbor
        `,
        { id: nodeId }
      );

      if (result.records.length === 0) {
        return `### Node Not Found\nNo active graph coordinates matching \`${nodeId}\` exist in memory.`;
      }

      const rootRecord = result.records[0];
      const targetNode = rootRecord.get("target").properties;

      const structuralSlice = {
        name: targetNode.label,
        type: targetNode.type,
        id: nodeId,
        connections: result.records
          .filter((record) => record.get("r") !== null && record.get("neighbor") !== null)
          .map((record) => ({
            relationshipType: record.get("r").properties.type,
            description: record.get("r").properties.description,
            connectedNodeLabel: record.get("neighbor").properties.label,
            connectedNodeType: record.get("neighbor").properties.type,
          })),
      };

      const completion = await openai.chat.completions.create({
        model: config.summaryModel,
        messages: [
          {
            role: "system",
            content:
              "You are the automated UI documentation generator for Project Lattice. Convert the " +
              "provided clean JSON graph slice into a precise, sleek, bulleted Markdown summary panel " +
              "for a web dashboard. Do not hallucinate outside info or introduce narrative filler.",
          },
          {
            role: "user",
            content: `Generate a markdown overview panel for this architectural data state:\n${JSON.stringify(
              structuralSlice,
              null,
              2
            )}`,
          },
        ],
        temperature: 0.1,
      });

      return completion.choices[0].message.content || "Failed to generate overview metadata panel.";
    } catch (error) {
      log.error("summary compilation failed", { nodeId, error });
      return `### Connection System Error\nCould not compile active state tracking summary view for \`${nodeId}\`.`;
    }
  });
}
