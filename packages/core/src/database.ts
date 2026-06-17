import neo4j from 'neo4j-driver';
import { GraphFragment } from './extractor.js';

// Connect using the standard Bolt protocol exposed by our Docker container
const driver = neo4j.driver(
  'bolt://localhost:7687',
  neo4j.auth.basic('', '') // Memgraph community defaults to no auth locally
);

/**
 * Commits a validated JSON graph fragment directly into the running Memgraph database instance
 */
export async function commitGraphToDatabase(fragment: GraphFragment): Promise<void> {
  const session = driver.session();

  try {
    // 1. Commit all nodes safely using MERGE (prevents duplication)
    for (const node of fragment.nodes) {
      // Cypher doesn't allow dynamic labels easily via parameters, so we safely handle labels
      const cypherQuery = `
        MERGE (n:LatticeNode { id: $id })
        SET n.type = $type, n.label = $label
        RETURN n
      `;
      
      await session.run(cypherQuery, {
        id: node.id,
        type: node.type,
        label: node.label
      });
    }

    // 2. Commit all edges dynamically mapping relationships
    for (const edge of fragment.edges) {
      // We pass the type parameter to match the relationship safely
      const cypherQuery = `
        MATCH (source:LatticeNode { id: $source })
        MATCH (target:LatticeNode { id: $target })
        MERGE (source)-[r:RELATIONSHIP { type: $type }]->(target)
        SET r.description = $description
        RETURN r
      `;

      await session.run(cypherQuery, {
        source: edge.source,
        target: edge.target,
        type: edge.type,
        description: edge.description
      });
    }

    console.log(`✓ Native Database Sync Complete: Created/Updated ${fragment.nodes.length} nodes and ${fragment.edges.length} edges.`);
  } catch (error) {
    console.error("❌ Failed to commit transaction to Memgraph:", error);
    throw error;
  } finally {
    await session.close();
  }
}

// Ensure the driver instance disconnects cleanly on exit
export async function closeDatabaseConnection(): Promise<void> {
  await driver.close();
}