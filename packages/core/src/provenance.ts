/**
 * Knowledge-source provenance — where a fact came from and how much to trust it.
 *
 * Every node, edge, and chunk records this. It is attached at INGEST/COMMIT time (known from which
 * adapter/path ingested the doc) — NOT extracted by the LLM. The extraction schema stays clean.
 *
 * Later this powers authority-weighted conflict resolution (trust an SOP over a Slack guess),
 * citations (source_ref), and permissions/retention (which travel with the source).
 */

import { config } from "./config.js";

export type SourceClass = "doc" | "structured" | "comms" | "external" | "agent" | "inferred";

export interface Provenance {
  /** doc | structured | comms | external | agent | inferred */
  sourceClass: SourceClass;
  /** trust weight 0..1 (default per class, see config.sourceAuthorityDefaults) */
  sourceAuthority: number;
  /** specific origin for citations: doc id / channel / URL (null if unknown) */
  sourceRef: string | null;
}

/** Build a Provenance, filling authority from the per-class default unless overridden. */
export function provenanceFor(
  sourceClass: SourceClass,
  sourceRef?: string | null,
  authorityOverride?: number
): Provenance {
  const auth = authorityOverride ?? config.sourceAuthorityDefaults[sourceClass] ?? 0.5;
  return { sourceClass, sourceAuthority: auth, sourceRef: sourceRef ?? null };
}

/** "Best source wins": the higher-authority of two provenances (b breaks ties in favor of newer). */
export function bestProvenance(a: Provenance | null | undefined, b: Provenance | null | undefined): Provenance | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return b.sourceAuthority >= a.sourceAuthority ? b : a;
}
