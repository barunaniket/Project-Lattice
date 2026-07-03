/**
 * Minimal in-process event bus (§2.4 event-driven lite).
 *
 * Every graph write flows through the daemon (all mutation paths funnel into
 * `reconcileAndCommitGraph` under `graphMutationLock`), so in-process events cover 100% of mutation
 * sources — a Memgraph-trigger sidecar would add latency and an operational dependency for nothing.
 * The commit path emits; the daemon subscribes and wakes the heal loop (`Scheduler.wake`), turning
 * the up-to-60s heal poll into a ~1s reaction while the interval timer remains the catch-up sweep.
 *
 * Listeners must be fire-and-forget cheap (schedule a timer, bump a counter). A listener error is
 * swallowed — an observer must never be able to break the commit path.
 */

import { createLogger } from "./logger.js";

const log = createLogger("events");

export type GraphMutationListener = (source: string) => void;

const listeners = new Set<GraphMutationListener>();

/** Subscribe to graph-commit events. Returns an unsubscribe function. */
export function onGraphMutation(listener: GraphMutationListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Notify listeners that a graph commit landed. Never throws (fail-safe for the commit path). */
export function emitGraphMutation(source: string): void {
  for (const listener of listeners) {
    try {
      listener(source);
    } catch (err) {
      log.warn("graph-mutation listener failed", { source, err: (err as Error).message });
    }
  }
}

/** Test helper: drop all listeners. */
export function resetGraphMutationListeners(): void {
  listeners.clear();
}
