import { GraphFragment } from "./extractor.js";
import { withSession } from "./db.js";
import { embed } from "./llm.js";
import { openai } from "./extractor.js";
import { config } from "./config.js";
import { Provenance } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("database");

/** Convert an ISO `YYYY-MM-DD` (or any Date-parseable string) into a comparable epoch-ms int. */
export function docTimestamp(documentDate: string): number {
  const t = Date.parse(documentDate);
  return Number.isFinite(t) ? t : Date.now();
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
        WHERE coalesce(n.status, 'active') = 'active'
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
  const documentDate = fragment.document_date;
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

    // --- Nodes: idempotent upsert, then refresh embedding only if the label changed. ---
    for (const node of fragment.nodes) {
      const res = await session.run(
        `
        MERGE (n:LatticeNode { id: $id })
        ON CREATE SET n.type = $type, n.label = $label, n.status = 'active',
                      n.created_at = timestamp(), n.last_seen = timestamp(),
                      n.source_class = $sourceClass, n.source_authority = $sourceAuthority, n.source_ref = $sourceRef,
                      n.source_refs = CASE WHEN $sourceRef IS NULL THEN [] ELSE [$sourceRef] END,
                      n.corroboration = CASE WHEN $sourceRef IS NULL THEN 0 ELSE 1 END
        ON MATCH SET n.last_seen = timestamp(), n.label = $label, n.type = $type,
                     n.source_refs = CASE WHEN $sourceRef IS NOT NULL AND NOT $sourceRef IN coalesce(n.source_refs, [])
                                          THEN coalesce(n.source_refs, []) + $sourceRef ELSE coalesce(n.source_refs, []) END,
                     n.source_class = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                           THEN $sourceClass ELSE n.source_class END,
                     n.source_ref = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                         THEN $sourceRef ELSE n.source_ref END,
                     n.source_authority = CASE WHEN $sourceAuthority > coalesce(n.source_authority, -1.0)
                                               THEN $sourceAuthority ELSE n.source_authority END
        SET n.corroboration = size(coalesce(n.source_refs, []))
        RETURN n.embedding_label AS embeddingLabel
        `,
        { id: node.id, type: node.type, label: node.label, sourceClass, sourceAuthority, sourceRef }
      );

      const currentEmbeddingLabel = res.records[0]?.get("embeddingLabel") ?? null;
      if (currentEmbeddingLabel !== node.label) {
        try {
          const vector = await embed(node.label);
          await session.run(
            `MATCH (n:LatticeNode { id: $id })
             SET n.embedding = $embedding, n.embedding_label = $label`,
            { id: node.id, embedding: vector, label: node.label }
          );
        } catch (err) {
          // Non-fatal: dedup healer will lazily backfill missing embeddings later.
          log.warn("embedding failed; node committed without vector", {
            id: node.id,
            err: (err as Error).message,
          });
        }
      }
    }

    // --- Edges: temporal upsert keyed by (source, type, target). ---
    for (const edge of fragment.edges) {
      await session.run(
        `
        MERGE (source:LatticeNode { id: $source })
          ON CREATE SET source.status = 'active', source.created_at = timestamp()
        MERGE (target:LatticeNode { id: $target })
          ON CREATE SET target.status = 'active', target.created_at = timestamp()
        MERGE (source)-[r:CONNECTION { type: $type }]->(target)
          ON CREATE SET r.created_at = timestamp(), r.updated_at = timestamp(),
                        r.description = $description, r.last_source_doc = $sourceDoc,
                        r.document_date = $documentDate, r.doc_ts = $docTs,
                        r.valid_from = $documentDate, r.valid_to = $validToInfinity,
                        r.source_class = $sourceClass, r.source_authority = $sourceAuthority, r.source_ref = $sourceRef,
                        r.source_refs = CASE WHEN $sourceRef IS NULL THEN [] ELSE [$sourceRef] END,
                        r.corroboration = CASE WHEN $sourceRef IS NULL THEN 0 ELSE 1 END
          ON MATCH SET r.updated_at = timestamp(), r.description = $description,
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
                                                 THEN $sourceAuthority ELSE r.source_authority END
        SET r.corroboration = size(coalesce(r.source_refs, []))
        `,
        {
          source: edge.source,
          target: edge.target,
          type: edge.type,
          description: edge.description,
          sourceDoc,
          documentDate,
          docTs,
          validToInfinity: config.validToInfinity,
          sourceClass,
          sourceAuthority,
          sourceRef,
        }
      );
    }

    log.info("reconcile complete", {
      sourceDoc,
      nodes: fragment.nodes.length,
      edges: fragment.edges.length,
    });
  });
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
        WHERE coalesce(neighbor.status, 'active') = 'active'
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
