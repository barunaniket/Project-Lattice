import neo4j from 'neo4j-driver';
import { GraphFragment } from './extractor.js';

// Connect using the standard Bolt protocol exposed by our local Docker container
const driver = neo4j.driver(
  'bolt://localhost:7687',
  neo4j.auth.basic('', '') // Memgraph community edition defaults to no auth locally
);

/**
 * Fetches every entity currently committed to the graph.
 * This is used as an extraction reference layer for the LLM to prevent synonym duplication.
 */
export async function getExistingSystemEntities(): Promise<Array<{ id: string, type: string, label: string }>> {
  const session = driver.session();
  try {
    const result = await session.run(`
      MATCH (n:LatticeNode)
      RETURN n.id AS id, n.type AS type, n.label AS label
    `);
    return result.records.map(record => ({
      id: record.get('id'),
      type: record.get('type'),
      label: record.get('label')
    }));
  } catch (error) {
    console.error("❌ Failed to fetch existing system entities:", error);
    return [];
  } finally {
    await session.close();
  }
}

/**
 * Safely reconciles and commits an incoming streaming graph fragment into Memgraph.
 * Uses an upsert strategy for nodes and handles dynamic edge pruning on OVERRIDES.
 */
export async function reconcileAndCommitGraph(fragment: GraphFragment): Promise<void> {
  const session = driver.session();

  try {
    console.log("\n--- Project Lattice: Executing Smart Graph Reconciliation ---");

    // 1. Commit Nodes safely using an upsert layout (MERGE)
    for (const node of fragment.nodes) {
      const nodeReconcileQuery = `
        MERGE (n:LatticeNode { id: $id })
        ON CREATE SET n.type = $type, n.label = $label, n.created_at = timestamp()
        ON MATCH SET n.last_seen = timestamp(), n.label = $label, n.type = $type
        RETURN n
      `;
      await session.run(nodeReconcileQuery, {
        id: node.id,
        type: node.type,
        label: node.label
      });
    }

    // 2. Commit Edges and process dynamic relationship dependencies
    for (const edge of fragment.edges) {
      
      // Dynamic Edge Pruning: If a new explicit OVERRIDES rule is processed,
      // trace the target and prune stale standard triggering pathways to resolve contradictions.
      if (edge.type === 'OVERRIDES') {
        console.log(`⚠️ Conflict Detected: [${edge.source}] overrides a system pathway. Pruning stale pipeline vertices...`);
        
        await session.run(`
          MATCH (src:LatticeNode { id: $source })-[stale:CONNECTION { type: "TRIGGERS" }]->(target:LatticeNode)
          DELETE stale
        `, { source: edge.source });
      }

      // Merge relationship paths cleanly
      const edgeReconcileQuery = `
        MERGE (source:LatticeNode { id: $source })
        MERGE (target:LatticeNode { id: $target })
        MERGE (source)-[r:CONNECTION { type: $type }]->(target)
        SET r.description = $description, r.updated_at = timestamp()
        RETURN r
      `;
      
      await session.run(edgeReconcileQuery, {
        source: edge.source,
        target: edge.target,
        type: edge.type,
        description: edge.description
      });
    }

    console.log(`✓ Graph Ingestion Sync Complete: Processed ${fragment.nodes.length} nodes and ${fragment.edges.length} edges.`);
  } catch (error) {
    console.error("❌ Graph Reconciliation Layer Exception:", error);
    throw error;
  } finally {
    await session.close();
  }
}

/**
 * Gracefully tears down the persistent Bolt connection channel pool on application shutdown.
 */
export async function closeDatabaseConnection(): Promise<void> {
  await driver.close();
}