/**
 * In-process async mutex.
 *
 * The 24x7 daemon runs ingestion and healing on independent loops in a single process.
 * Both mutate the same graph, so any graph-WRITE must run under this lock to guarantee
 * ingestion-commit and each heal-apply are mutually exclusive. Reads/scans do NOT take
 * the lock — only the apply step does — so detection stays cheap and concurrent.
 */

export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private locked = false;

  /** True while a holder owns the lock (useful for assertions/tests). */
  get isLocked(): boolean {
    return this.locked;
  }

  /**
   * Acquire the lock, run `fn`, and release — even if `fn` throws. Calls are serialized
   * in FIFO order by chaining onto an internal promise tail.
   */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    this.locked = true;
    try {
      return await fn();
    } finally {
      this.locked = false;
      release();
    }
  }
}

/**
 * The single global graph-mutation lock. Imported by ingest (commit step) and every
 * healer (apply step) so writes never interleave.
 */
export const graphMutationLock = new Mutex();
