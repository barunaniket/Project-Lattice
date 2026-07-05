/**
 * Embedding storage codec (memory diet, SCALE.md backlog).
 *
 * A node's embedding used to be stored as a Memgraph LIST of 1024 doubles. Two costs at volume:
 *   - STORAGE: a typed list carries per-element boxing; at 100k×1024 it dominates graph memory.
 *   - MARSHALING: the Bolt driver wraps EACH of the 1024 numbers as its own Float object on every
 *     read — the dedup cache re-read of the whole active set was the measured ~800MB/60s soak cost.
 *
 * Fix: store the embedding as ONE base64-packed Float32 STRING property. 1024 dims → 4096 bytes →
 * ~5.5KB of base64 in a single scalar the driver marshals as one string (not 1024 boxed numbers),
 * and Float32 halves the byte size vs Float64 with negligible cosine impact (providers deliver ~f32
 * precision anyway). Decode happens at ONE boundary back to `number[]`, so cosine / LSH / prep are
 * completely unchanged — a pure storage/IO optimization, not a math change.
 *
 * DUAL-FORMAT: `unpackEmbedding` accepts BOTH the new base64 string and a legacy number[] (or null),
 * so existing graphs keep working and re-embedding migrates a node lazily. Nothing needs a migration
 * pass — the format converges as nodes are touched.
 */

/** Pack a vector into a base64 Float32 string for storage. */
export function packEmbedding(vec: number[]): string {
  const f32 = Float32Array.from(vec);
  // The Float32Array's backing bytes, base64-encoded. Buffer view is zero-copy over the same memory.
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString("base64");
}

/**
 * Decode a stored embedding to number[]. Accepts the packed base64 string (new), a raw number[]
 * (legacy), or null/garbage → null. Never throws.
 */
export function unpackEmbedding(raw: unknown): number[] | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    // Legacy list-of-doubles (or the driver's number[]) — pass through, coercing any boxed numerics.
    return raw.every((x) => typeof x === "number") ? (raw as number[]) : raw.map((x) => Number(x));
  }
  if (typeof raw === "string") {
    if (raw === "") return null;
    try {
      const buf = Buffer.from(raw, "base64");
      // Must be a whole number of 4-byte floats; a corrupt/truncated string yields null (fail-safe).
      if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
      // Copy into a FRESH, 4-byte-aligned ArrayBuffer before the Float32 view: Buffer.from pools small
      // allocations, and a pooled buffer's byteOffset may NOT be 4-aligned — aliasing buf.buffer directly
      // would then throw RangeError and silently drop a valid embedding (only triggers under sub-1024-dim
      // configs, where 4096 bytes no longer forces an un-pooled, offset-0 buffer). The copy guarantees it.
      const aligned = new Uint8Array(buf.byteLength);
      aligned.set(buf);
      const f32 = new Float32Array(aligned.buffer);
      return Array.from(f32);
    } catch {
      return null;
    }
  }
  return null;
}
