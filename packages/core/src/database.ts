import { GraphFragment } from "./extractor.js";
import { withSession } from "./db.js";
import { embedBatch } from "./llm.js";
import { emitGraphMutation } from "./events.js";
import { packEmbedding } from "./embedding-codec.js";
import { recordMentions } from "./salience.js";
import { openai } from "./extractor.js";
import { config } from "./config.js";
import { Provenance } from "./provenance.js";
import { markNodesDirty } from "./healers/heal-scope.js";
import { flagCardinalityBreaches } from "./cardinality.js";
import {
  resolveFragmentIdentity,
  upsertExternalRefs,
  anchorCandidatePairs,
  nodeRefKeys,
  type AnchorConflict,
} from "./entity-resolution.js";
import { recordResolveEvent } from "./resolve-audit.js";
import { persistAnchorDupCandidates } from "./healers/anchor-candidates.js";
import { mintMentions } from "./mentions.js";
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
 * Compute embeddings for a fragment's new / label-changed nodes BEFORE the graph mutation lock is taken,
 * so the (slow) embedding network call never runs inside `graphMutationLock` blocking the healers. The
 * result is a label→vector cache to hand to `reconcileAndCommitGraph`. Read-only; takes NO lock.
 *
 * Race-safety: `embedding_label` is read outside the lock, so a concurrent commit could change a node's
 * label between this read and the locked commit. That can only ever produce a cache MISS inside the lock
 * (resolved there by a small in-lock embed), never a wrong vector — embeddings are deterministic per
 * label, so a hit is always correct and a miss is always safe. On a network failure here, the locked
 * commit retries the misses in-lock and, failing that, the dedup healer lazily backfills.
 */
export async function precomputeFragmentEmbeddings(
  fragment: GraphFragment
): Promise<Map<string, number[]>> {
  const cache = new Map<string, number[]>();
  if (fragment.nodes.length === 0) return cache;

  // Read the current embedding_label for each fragment node (absent => a new node => needs embedding).
  const existing = await withSession(async (session) => {
    const res = await session.run(
      `UNWIND $ids AS id MATCH (n:LatticeNode { id: id }) RETURN n.id AS id, n.embedding_label AS embeddingLabel`,
      { ids: fragment.nodes.map((n) => n.id) }
    );
    const m = new Map<string, string | null>();
    for (const r of res.records) m.set(r.get("id") as string, (r.get("embeddingLabel") ?? null) as string | null);
    return m;
  });

  // Distinct labels whose vector is new or stale — exactly the set the locked commit will (re)embed.
  const labels = [...new Set(
    fragment.nodes.filter((n) => (existing.get(n.id) ?? null) !== n.label).map((n) => n.label)
  )];
  if (labels.length === 0) return cache;

  try {
    const vecs = await embedBatch(labels);
    labels.forEach((l, i) => cache.set(l, vecs[i]));
  } catch (err) {
    // Non-fatal: the locked commit retries misses in-lock; the dedup healer backfills anything left.
    log.warn("pre-lock fragment embedding failed; will resolve in-lock / lazily backfill", {
      count: labels.length,
      err: (err as Error).message,
    });
  }
  return cache;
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
 * @param provenance commit-time provenance (source class/authority/ref), never extracted by the LLM.
 * @param precomputedEmbeddings optional label→vector cache produced by `precomputeFragmentEmbeddings`
 *   BEFORE the lock, so the embedding network call doesn't run inside `graphMutationLock`. Any label not
 *   in the cache (a label-flip race, or a legacy caller that passes nothing) falls back to an in-lock
 *   embed — so behavior is identical with or without the cache, just with the network moved out.
 */
export async function reconcileAndCommitGraph(
  fragment: GraphFragment,
  provenance?: Provenance,
  precomputedEmbeddings?: Map<string, number[]>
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

    // --- Entity Resolution (deterministic, pre-commit): collapse any node carrying a strong external
    // anchor (email/slack_uid/crm_id/…) onto its canonical entity BEFORE the MERGE, so a real entity is
    // ONE node across sources. Mutates `fragment` in place (node ids + edge endpoints -> canonical ids);
    // a no-op for fragments with no anchors (all of today's traffic). In-session, so inside the lock.
    const resolveOutcome = await resolveFragmentIdentity(session, fragment);
    // Conflicts surface from upsertExternalRefs (post-MERGE); default empty for the no-nodes path.
    let anchorConflicts: AnchorConflict[] = [];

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

      // (Re)embed only nodes whose label changed or that are new. Resolve each vector from the PRE-LOCK
      // cache first (so the network call already happened outside graphMutationLock); only genuine cache
      // misses — a label that changed between the pre-lock read and this commit, or a caller that passed
      // no cache — fall back to an in-lock embed. A cached hit is always correct (embeddings are
      // deterministic per label), so the cache never introduces a stale/wrong vector.
      const toEmbed = res.records
        .filter((r) => (r.get("embeddingLabel") ?? null) !== r.get("label"))
        .map((r) => ({ id: r.get("id") as string, label: r.get("label") as string }));
      if (toEmbed.length > 0) {
        const cache = new Map<string, number[]>(precomputedEmbeddings ?? []);
        const missing = [...new Set(toEmbed.map((n) => n.label).filter((l) => !cache.has(l)))];
        if (missing.length > 0) {
          try {
            const vecs = await embedBatch(missing);
            missing.forEach((l, i) => cache.set(l, vecs[i]));
          } catch (err) {
            // Non-fatal: nodes left without a vector are lazily backfilled by the dedup healer.
            log.warn("in-lock embedding (cache miss) failed; some nodes committed without vectors", {
              count: missing.length,
              err: (err as Error).message,
            });
          }
        }
        const rows = toEmbed
          .filter((n) => cache.has(n.label))
          // Store the vector packed (base64 Float32) — one scalar, not 1024 driver-boxed numbers.
          .map((n) => ({ id: n.id, label: n.label, vec: packEmbedding(cache.get(n.label)!) }));
        if (rows.length > 0) {
          await session.run(
            `UNWIND $rows AS row
             MATCH (n:LatticeNode { id: row.id })
             SET n.embedding = row.vec, n.embedding_label = row.label`,
            { rows }
          );
        }
      }

      // Register this fragment's strong identity anchors in the :ExternalRef index (idempotent), so a
      // later mention of the same entity from another source resolves to THIS node. Post-MERGE, in-lock.
      ({ conflicts: anchorConflicts } = await upsertExternalRefs(session, fragment));
    }

    // --- Resolution audit + anchor-corroborated dedup hand-off (Rudolfo §3, P0 Phase A). ---
    // If this commit made ANY identity decision (a remap, an ambiguity, or an anchor conflict), record a
    // :ResolveEvent (I3) and hand every ambiguous pair to the dedup backstop as a top-priority, anchor-
    // corroborated candidate (§3.4) — never left to lexical luck. All in-session, so atomic with the
    // commit. A fragment with no anchors (today's traffic) skips this entirely — a pure no-op.
    if (resolveOutcome.resolved > 0 || resolveOutcome.ambiguous > 0 || anchorConflicts.length > 0) {
      await persistAnchorDupCandidates(session, anchorCandidatePairs(resolveOutcome.ambiguousGroups));
      await recordResolveEvent(session, {
        sourceRef: sourceRef ?? sourceDoc,
        documentDate,
        method: "strong-anchor",
        resolved: resolveOutcome.resolved,
        ambiguous: resolveOutcome.ambiguous,
        remap: resolveOutcome.remapDetail,
        ambiguousGroups: resolveOutcome.ambiguousGroups,
        conflicts: anchorConflicts,
      });
    }

    // --- Tier-2 :Mention staging (Rudolfo §3.4, P0 Phase B). Mint a durable pending mention per identity
    // REFERENCE (never per fact, §3.2) for every committed entity that did NOT resolve via a Tier-1 strong
    // anchor (and isn't the ambiguous node already handed to dedup) — the weak-signal candidates the async
    // resolve worker judges OFF-LOCK. Deterministic + in-lock (atomic with the commit); the judge is not.
    if (config.resolveTier2Enabled && fragment.nodes.length > 0) {
      const tier1Canonical = new Set(resolveOutcome.remapDetail.map((r) => r.canonicalId));
      const ambiguousIds = new Set(resolveOutcome.ambiguousGroups.map((g) => g.nodeId));
      const refs = fragment.nodes
        .filter((n) => !tier1Canonical.has(n.id) && !ambiguousIds.has(n.id))
        .map((n) => ({
          entityId: n.id,
          displayName: n.label,
          externalId: nodeRefKeys(n as { external_refs?: string[] }).join(",") || null,
        }));
      await mintMentions(session, refs, {
        sourceRef: sourceRef ?? sourceDoc,
        sourceClass,
        authority: sourceAuthority,
        documentDate,
      });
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

  // Salience: this commit is a mention event for every touched entity (in-memory, never throws).
  recordMentions([...touched]);

  // §2.4 event-driven lite: tell listeners a commit landed (the daemon wakes the heal loop). AFTER
  // the dirty marking above, so a woken cycle always sees this commit's dirty set. Emit never throws.
  emitGraphMutation(sourceDoc);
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
