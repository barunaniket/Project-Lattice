/**
 * Connector identity anchors (Rudolfo Ceze §4.2, the "normalization extracts anchors at the door"
 * contract). A comms connector holds a real, connector-EXTRACTED identity signal — an email `From:`
 * header, a Slack `user_id` — that is authoritative for that identity field from that source (§3.3),
 * categorically different from an identifier merely CLAIMED in body text (which must never become an
 * anchor; the extraction schema deliberately has no `external_refs` field, guaranteeing it).
 *
 * This is the deterministic, NO-LLM side-commit that turns that signal into a Tier-1 anchor: per unique
 * sender it mints a bare `Person` node with `external_refs: ["email:<addr>"]` and commits it through the
 * SAME path as the structured adapter (`reconcileAndCommitGraph`), so the anchor lands in the unique
 * `(:ExternalRef {key})-[:IDENTIFIES]->(:LatticeNode)` index. Then every later email, structured row, or
 * source sharing that address Tier-1-resolves to the same node (`:ResolveEvent` audited), and the
 * entity-linking directory offers the anchored Person to the extractor so in-body references reuse its
 * canonical id. Edge-less Person nodes are expected and fine — extraction + Tier 2 connect them.
 *
 * Idempotent: MERGE semantics + the unique anchor index make re-imports no-ops.
 */

import { normalizeRef } from "./entity-resolution.js";
import { slug } from "./ingest-structured.js";
import { sanitizeFragment } from "./extractor.js";
import { ensureOntologyCache } from "./ontology.js";
import { precomputeFragmentEmbeddings, reconcileAndCommitGraph } from "./database.js";
import { provenanceFor, type SourceClass } from "./provenance.js";
import { graphMutationLock } from "./lock.js";
import { createLogger } from "./logger.js";

const log = createLogger("ingest-anchors");

export interface SenderAnchor {
  /** Raw email address (case-insensitive; normalized via `normalizeRef`). */
  email: string;
  /** Display name from the connector (From: header), optional. */
  displayName?: string;
}

// A plausible email address (has a local-part, an @, and a dotted domain). Defense-in-depth: normalizeRef
// only rejects whitespace/empty, so without this a garbage value like "not-an-address" would anchor. The
// email connector's parseFrom already filters, but a direct caller shouldn't be able to mint a junk anchor.
const PLAUSIBLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The Person label: the display name if present, else the address local-part. Bounded, never garbage. */
export function senderLabel(displayName: string | undefined, email: string): string {
  const dn = (displayName ?? "").replace(/\s+/g, " ").trim();
  if (dn) return dn.slice(0, 120);
  const local = (email.split("@")[0] ?? email).trim();
  return (local || email).slice(0, 120);
}

/**
 * Commit deterministic sender identity anchors. Dedupes by NORMALIZED anchor key (so 5,000 messages from
 * one address cost one node, and an invalid address is skipped, not anchored). Builds one `Person` node
 * per unique anchor and commits the batch through `reconcileAndCommitGraph` (Tier-1 resolution + audit).
 * A malformed address never blocks the commit; an empty/all-invalid batch is a no-op. Returns counts.
 */
export async function commitSenderAnchors(
  senders: SenderAnchor[],
  opts: { sourceClass?: SourceClass; sourceRef?: string; authority?: number; documentDate?: string } = {}
): Promise<{ anchored: number; skipped: number }> {
  const byAnchor = new Map<string, string>(); // normalized "email:addr" -> label
  let skipped = 0;
  for (const s of senders) {
    const raw = (s?.email ?? "").trim();
    if (!PLAUSIBLE_EMAIL.test(raw)) {
      skipped += 1;
      continue;
    }
    // NEVER hand-build the "email:..." key — always through normalizeRef (whitelist + normalization).
    const anchor = normalizeRef("email", raw);
    if (!anchor) {
      skipped += 1;
      continue;
    }
    if (!byAnchor.has(anchor)) byAnchor.set(anchor, senderLabel(s.displayName, s.email));
  }
  if (byAnchor.size === 0) return { anchored: 0, skipped };

  const nodes = [...byAnchor.entries()].map(([anchor, label]) => ({
    id: `person_${slug(anchor.slice(anchor.indexOf(":") + 1))}`, // stable id per address; Tier-1 joins via the anchor, not the id
    type: "Person",
    label,
    external_refs: [anchor],
  }));

  await ensureOntologyCache(); // Person is a core type, but keep the exact structured-adapter path
  const { fragment } = sanitizeFragment({
    document_date: opts.documentDate ?? new Date().toISOString().slice(0, 10),
    nodes,
    edges: [],
  });
  // Provenance is connector-attributed (never anonymous, invariant 7): comms + the connector's authority.
  const prov = provenanceFor(opts.sourceClass ?? "comms", opts.sourceRef, opts.authority);
  // Embed the new labels OFF-lock (batched embedding lane — not the rate-limited extraction lane).
  const embeddings = await precomputeFragmentEmbeddings(fragment);
  await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(fragment, prov, embeddings));

  log.info("sender identity anchors committed", { anchored: fragment.nodes.length, skipped, sourceRef: prov.sourceRef });
  return { anchored: fragment.nodes.length, skipped };
}
