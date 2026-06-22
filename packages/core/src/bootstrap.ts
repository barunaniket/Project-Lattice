/**
 * Bootstrap job runner — the control plane behind the console's "configure + run a bootstrap" screen.
 *
 * A bootstrap is a one-shot bulk ingestion of a file/folder on the daemon host: it wraps the same
 * `backfillDoc` pipeline as `npm run backfill`, but as a cancellable job that reports live progress.
 * Jobs are in-memory (operator-triggered, not durable) — and that's safe because `backfillDoc` is
 * idempotent on content hash, so a job interrupted by a restart can simply be re-run.
 *
 * Only ONE bootstrap runs at a time: it's heavy, and serializing keeps progress legible. Normal
 * daemon loops keep running alongside it (the bulk path is the producer; extraction happens later in
 * brain-drain), exactly as the two-path architecture intends.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, statSync, readdirSync, existsSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { backfillDoc, type BulkDoc } from "./ingest-bulk.js";
import { ensureCollection } from "./rag/vectorstore.js";
import { chunkText } from "./rag/chunk.js";
import { hasFactKeyword } from "./rag/importance.js";
import { resolveDocumentDateSync } from "./date-resolver.js";
import type { SourceClass } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("bootstrap");

const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".log"]);

export interface BootstrapOptions {
  /** File or folder ON THE DAEMON HOST to ingest. */
  path: string;
  sourceClass?: SourceClass;
  sourceAuthority?: number;
  /** Applied to every doc that doesn't carry its own date. */
  documentDate?: string;
}

export type BootstrapStatus = "running" | "completed" | "failed" | "cancelled";

export interface BootstrapProgress {
  id: string;
  status: BootstrapStatus;
  path: string;
  totalDocs: number;
  processedDocs: number;
  chunks: number;
  flagged: number;
  docErrors: number;
  currentFile: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface DryRunEstimate {
  path: string;
  docs: number;
  totalChars: number;
  estimatedChunks: number;
  /** Heuristic (keyword-based, no LLM) guess at fact-bearing chunks that will be queued for the brain. */
  estimatedFlagged: number;
  files: { name: string; chars: number; chunks: number }[];
}

interface FileDoc extends BulkDoc {
  /** Display name for progress. */
  name: string;
}

/** Build one FileDoc, resolving its authorship date from filename/header/mtime (or the explicit date). */
function readFileDoc(full: string, name: string, explicitDate?: string | null): FileDoc {
  const text = readFileSync(full, "utf-8");
  const documentDate = resolveDocumentDateSync(text, { path: full, explicitDate }) ?? undefined;
  return { name, text, source: name, documentDate };
}

/** Read a path into documents (one per text file). Throws if the path doesn't exist. */
function collectDocs(path: string, explicitDate?: string | null): FileDoc[] {
  if (!existsSync(path)) throw new Error(`path not found: ${path}`);
  const st = statSync(path);
  if (st.isFile()) {
    return [readFileDoc(path, basename(path), explicitDate)];
  }
  const docs: FileDoc[] = [];
  for (const name of readdirSync(path)) {
    const full = join(path, name);
    if (statSync(full).isFile() && TEXT_EXT.has(extname(name).toLowerCase())) {
      docs.push(readFileDoc(full, name, explicitDate));
    }
  }
  return docs;
}

function applyOverrides(doc: FileDoc, opts: BootstrapOptions): BulkDoc {
  return {
    ...doc,
    sourceClass: opts.sourceClass ?? doc.sourceClass,
    sourceAuthority: opts.sourceAuthority ?? doc.sourceAuthority,
    documentDate: doc.documentDate ?? opts.documentDate,
  };
}

// --- Job registry (single active job) ---
const jobs = new Map<string, BootstrapProgress>();
const cancelFlags = new Map<string, boolean>();
let activeJobId: string | null = null;

function newJobId(): string {
  return `job_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

/**
 * Estimate a run without touching the graph or calling any model: counts docs/chars/chunks and makes
 * a cheap keyword-based guess at how many chunks will be flagged for brain extraction.
 */
export function dryRunBootstrap(opts: BootstrapOptions): DryRunEstimate {
  const docs = collectDocs(opts.path, opts.documentDate);
  let totalChars = 0;
  let estimatedChunks = 0;
  let estimatedFlagged = 0;
  const files = docs.map((d) => {
    const chunks = chunkText(d.text);
    const flagged = chunks.filter((c) => hasFactKeyword(c.text)).length;
    totalChars += d.text.length;
    estimatedChunks += chunks.length;
    estimatedFlagged += flagged;
    return { name: d.name, chars: d.text.length, chunks: chunks.length };
  });
  return { path: opts.path, docs: docs.length, totalChars, estimatedChunks, estimatedFlagged, files };
}

/** Whether a bootstrap is currently running. */
export function bootstrapBusy(): boolean {
  return activeJobId !== null;
}

/**
 * Start a bootstrap. Validates the path + that Qdrant is reachable, then runs asynchronously and
 * returns the initial progress immediately. Throws if a bootstrap is already running or the path is
 * unusable — the caller maps those to 409/400.
 */
export async function startBootstrap(opts: BootstrapOptions): Promise<BootstrapProgress> {
  if (activeJobId !== null) throw new Error("a bootstrap is already running");

  const docs = collectDocs(opts.path, opts.documentDate); // throws on bad path before we claim the slot
  const ragUp = await ensureCollection();
  if (!ragUp) throw new Error("Qdrant is not reachable — bootstrap needs the vector store");

  const id = newJobId();
  const progress: BootstrapProgress = {
    id,
    status: "running",
    path: opts.path,
    totalDocs: docs.length,
    processedDocs: 0,
    chunks: 0,
    flagged: 0,
    docErrors: 0,
    currentFile: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(id, progress);
  cancelFlags.set(id, false);
  activeJobId = id;

  // Fire-and-forget: the runner mutates `progress` in place; the console polls GET /bootstrap/:id.
  void runJob(id, docs, opts, progress);
  return progress;
}

async function runJob(
  id: string,
  docs: FileDoc[],
  opts: BootstrapOptions,
  progress: BootstrapProgress,
): Promise<void> {
  try {
    for (const doc of docs) {
      if (cancelFlags.get(id)) {
        progress.status = "cancelled";
        break;
      }
      progress.currentFile = doc.name;
      try {
        const r = await backfillDoc(applyOverrides(doc, opts));
        progress.chunks += r.chunks;
        progress.flagged += r.flagged;
      } catch (err) {
        progress.docErrors += 1;
        log.error("bootstrap doc failed", { id, file: doc.name, err: (err as Error).message });
      }
      progress.processedDocs += 1;
    }
    if (progress.status === "running") progress.status = "completed";
  } catch (err) {
    progress.status = "failed";
    progress.error = (err as Error).message;
    log.error("bootstrap failed", { id, err });
  } finally {
    progress.currentFile = null;
    progress.finishedAt = Date.now();
    cancelFlags.delete(id);
    activeJobId = null;
    log.info("bootstrap finished", {
      id,
      status: progress.status,
      docs: progress.processedDocs,
      chunks: progress.chunks,
      flagged: progress.flagged,
    });
  }
}

/** Current progress for a job, or null if unknown. */
export function getBootstrap(id: string): BootstrapProgress | null {
  return jobs.get(id) ?? null;
}

/** Request cancellation (takes effect between documents). Returns the job, or null if unknown. */
export function cancelBootstrap(id: string): BootstrapProgress | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === "running") cancelFlags.set(id, true);
  return job;
}

/** Most recent jobs (newest first), for the console's history view. */
export function listBootstraps(): BootstrapProgress[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}
