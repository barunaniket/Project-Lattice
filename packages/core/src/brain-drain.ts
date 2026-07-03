/**
 * Asynchronous brain pass — the consumer side of the bulk path.
 *
 * Drains the :BrainTask queue: for each flagged chunk it reads the chunk text (plus neighbours) back
 * from RAG — never re-scanning the original document — extracts entities, reconciles them into the
 * brain under the mutation lock, and links the chunk to those entities. The self-healing loop then
 * dedups/retires as usual.
 */

import { graphMutationLock } from "./lock.js";
import { reconcileAndCommitGraph, precomputeFragmentEmbeddings } from "./database.js";
import { selectRelevantEntities } from "./entity-linking.js";
import { streamAndExtractGraph } from "./extractor.js";
import { getNeighbors, tagChunkEntities } from "./rag/vectorstore.js";
import {
  BrainTask,
  claimNextBrainTask,
  markBrainTaskDone,
  markBrainTaskFailureOrRetry,
} from "./rag/brain-queue.js";
import { provenanceFor, SourceClass } from "./provenance.js";
import { createLogger } from "./logger.js";

const log = createLogger("brain-drain");

async function processBrainTask(task: BrainTask): Promise<void> {
  try {
    // Read the flagged chunk + its neighbours from RAG (not the original doc).
    const text = await getNeighbors(task.docId, task.chunkIndex);
    if (text.trim().length === 0) {
      await markBrainTaskDone(task.id); // chunk gone/empty — nothing to do
      return;
    }

    // Entity linking: only the entities this chunk plausibly mentions ride the prompt (full list on
    // small graphs) — not the whole graph.
    const existing = await selectRelevantEntities(text);
    const fragment = await streamAndExtractGraph(text, existing);
    if (task.documentDate) fragment.document_date = task.documentDate;

    const prov = provenanceFor((task.sourceClass as SourceClass) ?? "doc", task.sourceRef ?? task.docId, task.sourceAuthority ?? undefined);
    // Embed-before-lock: compute vectors outside graphMutationLock so the network call doesn't block healers.
    const embeddings = await precomputeFragmentEmbeddings(fragment);
    await graphMutationLock.runExclusive(() => reconcileAndCommitGraph(fragment, prov, embeddings));
    await tagChunkEntities(task.docId, [task.chunkIndex], fragment.nodes.map((n) => n.id));

    await markBrainTaskDone(task.id);
    log.info("brain task extracted", { id: task.id, docId: task.docId, chunk: task.chunkIndex, entities: fragment.nodes.length });
  } catch (err) {
    await markBrainTaskFailureOrRetry(task.id, task.attempts, err as Error);
  }
}

/** One drain tick: process up to `maxPerTick` brain tasks. Returns the number processed. */
export async function brainDrainOnce(maxPerTick = 5): Promise<number> {
  let processed = 0;
  while (processed < maxPerTick) {
    const task = await claimNextBrainTask();
    if (task === null) break;
    await processBrainTask(task);
    processed += 1;
  }
  return processed;
}
