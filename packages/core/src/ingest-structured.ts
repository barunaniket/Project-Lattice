/**
 * Structured-data adapter (source class 2) — schema → graph, NO LLM.
 *
 * The architecture is explicit that structured sources must NOT go through the LLM extractor: a CSV /
 * JSON / DB export already *is* the graph, so translating it deterministically is both cheaper and more
 * faithful than asking a model to re-derive facts from it. This maps rows to nodes + edges via a small
 * declarative spec and commits them through the SAME path as extraction (`reconcileAndCommitGraph`), so
 * structured facts inherit provenance, bitemporal edges, embeddings, dedup, and the audit trail — they
 * just skip the rate-limited extraction lane entirely (source authority defaults to 1.0, the highest).
 *
 * Mapping spec (JSON):
 *   {
 *     "nodes": [
 *       { "key": "person", "id": "employee_id", "type": "Person", "label": "name",
 *         "refs": { "email": "email", "employee_id": "employee_id" } },
 *       { "key": "system", "id": "service_id",  "type": "System", "label": "{service_name} ({env})" }
 *     ],
 *     "edges": [
 *       { "from": "person", "to": "system", "type": "RESPONSIBLE_FOR", "description": "{name} owns {service_name}" }
 *     ]
 *   }
 * Per row: each node def whose `id` column is non-empty creates a node `${type}_${slug(value)}` (so the
 * same entity in different roles merges); each edge def connects two node keys from the SAME row. `label` /
 * `description` are either a bare column name or a "{column}" template. Unknown node/edge types are
 * dropped and recorded as :OntologyType proposals (the §2.1 path), exactly as for extracted fragments.
 *
 * IDENTITY ANCHORS (`refs`): `{ refType: columnName }` attaches a node's strong identity anchors
 * (email / slack_uid / crm_id / …) from its columns. Entity Resolution (entity-resolution.ts) then
 * unifies this entity ACROSS sources — e.g. a person keyed by `contact_id` in a CRM export and by
 * `employee_id` in an HRIS export collapses to ONE node via the shared `email` anchor. Only whitelisted
 * ref types are honored; a value that doesn't normalize is silently ignored.
 */

import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { sanitizeFragment } from "./extractor.js";
import { normalizeRef } from "./entity-resolution.js";
import { ensureOntologyCache, recordOntologyMentions } from "./ontology.js";
import { precomputeFragmentEmbeddings, reconcileAndCommitGraph } from "./database.js";
import { provenanceFor } from "./provenance.js";
import { graphMutationLock } from "./lock.js";
import { createLogger } from "./logger.js";

const log = createLogger("ingest-structured");

export interface NodeMap {
  /** Reference name used by edges' from/to (and the node-id namespace). */
  key: string;
  /** Column whose value becomes the node id (namespaced by key). */
  id: string;
  /** Graph node type (core or approved periphery — unknowns become ontology proposals). */
  type: string;
  /** Column name or a "{column}" template for the display label (defaults to the id). */
  label?: string;
  /** Identity anchors: `{ refType: columnName }`, e.g. `{ "email": "email", "crm_id": "contact_id" }`.
   *  Each non-empty cell becomes a strong external_ref that Entity Resolution uses to unify this entity
   *  across sources. Only whitelisted ref types (email/slack_uid/crm_id/…) are honored; others ignored. */
  refs?: Record<string, string>;
}
export interface EdgeMap {
  /** Source node `key` (must match a node def). */
  from: string;
  /** Target node `key` (must match a node def). */
  to: string;
  /** Graph edge type. */
  type: string;
  /** Column name or "{column}" template describing the edge (optional). */
  description?: string;
}
export interface StructuredMapping {
  nodes: NodeMap[];
  edges?: EdgeMap[];
}

type RawNode = { id: string; type: string; label: string; external_refs?: string[] };
type RawEdge = { source: string; target: string; type: string; description: string };
type RawFragment = { document_date: string; nodes: RawNode[]; edges: RawEdge[] };

/** Normalize an arbitrary cell value into a stable, id-safe slug (lowercase snake_case). */
export function slug(value: string): string {
  return (
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "x"
  );
}

/** Resolve a label/description spec: a "{col}" template, else a bare column name, else a literal. */
function resolve(spec: string | undefined, row: Record<string, string>): string {
  if (!spec) return "";
  if (spec.includes("{")) return spec.replace(/\{(\w+)\}/g, (_m, c) => String(row[c] ?? "").trim()).trim();
  return row[spec] !== undefined ? String(row[spec]).trim() : spec;
}

/** A node def's strong identity anchors from a row: `{ refType: column }` -> normalized "type:value" keys. */
export function anchorsFor(nd: NodeMap, row: Record<string, string>): string[] {
  if (!nd.refs) return [];
  const out: string[] = [];
  for (const [refType, col] of Object.entries(nd.refs)) {
    const val = String(row[col] ?? "").trim();
    if (!val) continue;
    const key = normalizeRef(refType, val);
    if (key) out.push(key);
  }
  return out;
}

/** Minimal RFC4180-ish CSV parser: quoted fields, escaped "", embedded commas/newlines. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  const s = text.replace(/\r\n?/g, "\n");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { record.push(field); field = ""; }
    else if (c === "\n") { record.push(field); rows.push(record); field = ""; record = []; }
    else field += c;
  }
  if (field.length > 0 || record.length > 0) { record.push(field); rows.push(record); }
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows
    .slice(1)
    .filter((r) => r.some((v) => v.trim() !== "")) // skip blank lines
    .map((r) => {
      const obj: Record<string, string> = {};
      headers.forEach((h, idx) => (obj[h] = (r[idx] ?? "").trim()));
      return obj;
    });
}

/** Read a .csv or .json file into an array of string-valued rows. */
export function parseStructured(path: string): Record<string, string>[] {
  const text = readFileSync(path, "utf-8");
  const ext = extname(path).toLowerCase();
  if (ext === ".json") {
    const data = JSON.parse(text);
    const arr = Array.isArray(data) ? data : data?.rows ?? data?.data ?? data?.records ?? data?.items;
    if (!Array.isArray(arr)) throw new Error("JSON must be an array of objects, or {rows|data|records|items: [...]}");
    return arr.map((o: Record<string, unknown>) => {
      const row: Record<string, string> = {};
      for (const [k, v] of Object.entries(o ?? {})) row[k] = v == null ? "" : String(v);
      return row;
    });
  }
  if (ext === ".csv") return parseCsv(text);
  throw new Error(`unsupported structured format '${ext}' (use .csv or .json)`);
}

function validateMapping(m: StructuredMapping): void {
  if (!m || !Array.isArray(m.nodes) || m.nodes.length === 0) throw new Error("mapping.nodes must be a non-empty array");
  const keys = new Set<string>();
  for (const n of m.nodes) {
    if (!n.key || !n.id || !n.type) throw new Error(`each node needs {key, id, type}: ${JSON.stringify(n)}`);
    keys.add(n.key);
  }
  for (const e of m.edges ?? []) {
    if (!e.from || !e.to || !e.type) throw new Error(`each edge needs {from, to, type}: ${JSON.stringify(e)}`);
    if (!keys.has(e.from) || !keys.has(e.to)) throw new Error(`edge references unknown node key: ${JSON.stringify(e)}`);
  }
}

/** Apply the mapping to rows → a raw graph fragment (nodes deduped by id, edges deduped by src|type|tgt). */
export function mapRowsToFragment(
  rows: Record<string, string>[],
  mapping: StructuredMapping,
  documentDate: string
): RawFragment {
  validateMapping(mapping);
  const nodes = new Map<string, RawNode>();
  const edges: RawEdge[] = [];
  const edgeSeen = new Set<string>();
  for (const row of rows) {
    const idByKey = new Map<string, string>();
    for (const nd of mapping.nodes) {
      const cell = row[nd.id];
      if (cell == null || String(cell).trim() === "") continue; // no id for this def in this row
      // Namespace the id by TYPE (not key): the same entity referenced under different keys but the same
      // type+value (e.g. a service that is both owned and depended-on) resolves to ONE node. `key` is
      // only the edge-reference handle within a row.
      const id = `${slug(nd.type)}_${slug(String(cell))}`;
      idByKey.set(nd.key, id);
      const refs = anchorsFor(nd, row); // strong identity anchors from this row (email/crm_id/…)
      const existing = nodes.get(id);
      if (existing) {
        // Same node recurring across rows: union any newly-seen anchors onto it.
        if (refs.length) existing.external_refs = [...new Set([...(existing.external_refs ?? []), ...refs])];
      } else {
        nodes.set(id, {
          id,
          type: nd.type,
          label: resolve(nd.label, row) || id,
          ...(refs.length ? { external_refs: refs } : {}),
        });
      }
    }
    for (const ed of mapping.edges ?? []) {
      const source = idByKey.get(ed.from);
      const target = idByKey.get(ed.to);
      if (!source || !target || source === target) continue;
      const dedupKey = `${source}|${ed.type}|${target}`;
      if (edgeSeen.has(dedupKey)) continue;
      edgeSeen.add(dedupKey);
      edges.push({ source, target, type: ed.type, description: resolve(ed.description, row) });
    }
  }
  return { document_date: documentDate, nodes: [...nodes.values()], edges };
}

/**
 * Ingest a structured file into the graph deterministically (no LLM). Returns a small summary. The
 * commit runs under graphMutationLock (serialized against healing), exactly like the extraction path.
 */
export async function ingestStructured(
  dataPath: string,
  mappingPath: string,
  opts: { sourceRef?: string; documentDate?: string; authority?: number } = {}
): Promise<{ rows: number; nodes: number; edges: number; droppedTypes: number }> {
  const rows = parseStructured(dataPath);
  const mapping = JSON.parse(readFileSync(mappingPath, "utf-8")) as StructuredMapping;
  const documentDate = opts.documentDate ?? new Date().toISOString().slice(0, 10);
  const raw = mapRowsToFragment(rows, mapping, documentDate);

  // §2.1: recognize approved periphery types; unknown types are dropped + recorded as proposals.
  await ensureOntologyCache();
  const { fragment, mentions } = sanitizeFragment(raw);
  if (mentions.length) await recordOntologyMentions(mentions);

  const prov = provenanceFor("structured", opts.sourceRef ?? basename(dataPath), opts.authority);
  // Embed new node labels off-lock (cheap batched embedding lane — NOT the rate-limited extraction lane).
  const embeddings = await precomputeFragmentEmbeddings(fragment);
  await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(fragment, prov, embeddings));

  const summary = { rows: rows.length, nodes: fragment.nodes.length, edges: fragment.edges.length, droppedTypes: mentions.length };
  log.info("structured ingest committed", { ...summary, sourceRef: prov.sourceRef, authority: prov.sourceAuthority });
  return summary;
}
