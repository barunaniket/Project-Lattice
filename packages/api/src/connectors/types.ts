/**
 * Connectors — the brain's SENSES. A connector's only job is to read a source and push it into the
 * EXISTING ingestion path (comms = daily stream, docs = bulk). It never touches the brain directly —
 * "separate the ingestion, not the storage". So Teams/Gmail/Drive connectors all follow this shape and
 * the brain (healing, skills mining, insights) consumes their output unchanged.
 */

export interface ImportOptions {
  /** Channel allowlist (names, with or without '#'); empty/undefined = all channels. */
  channels?: string[];
  /** Drop bot/automation messages (default true). */
  excludeBots?: boolean;
  /** Only import messages on/after this YYYY-MM-DD. */
  sinceDate?: string;
}

export interface ImportResult {
  connector: string;
  channels: number;
  days: number;
  messages: number;
  /** comms documents enqueued into the ingestion path. */
  docs: number;
  skipped: number;
  errors: number;
  /** Distinct sender identity anchors minted at the door (§4.2) — Person nodes with an `email:` anchor. */
  anchoredSenders?: number;
}

export interface Connector {
  id: string;
  /** Import from a local export path (export-first); live OAuth sync comes later. */
  importFrom(path: string, opts?: ImportOptions): Promise<ImportResult>;
}
