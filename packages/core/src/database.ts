import neo4j from 'neo4j-driver';
import { GraphFragment, openai } from './extractor.js';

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
 * Uses an upsert strategy for nodes and dynamically cuts stale paths on route changes.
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

    // 2. Commit Edges and process dynamic routing overrides
    for (const edge of fragment.edges) {
      
      // FIXED TYPE-MATCHING DIvERTER: Scope deletions strictly to the active relationship type
      // to prevent alternative valid asset tracks from getting wiped out natively.
      if (edge.type === 'OVERRIDES' || edge.description.toLowerCase().includes('instead of')) {
        console.log(`⚠️ Route Diversion Detected: Severing stale [${edge.type}] channels for ${edge.source}...`);
        
        await session.run(`
          MATCH (src:LatticeNode { id: $source })-[stale:CONNECTION { type: $type }]->(old_target:LatticeNode)
          WHERE old_target.id <> $target
          DELETE stale
        `, { source: edge.source, target: edge.target, type: edge.type });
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
 * Dynamically compiles a node's local graph infrastructure topology 
 * into a clean, human-readable Markdown summary panel on-demand.
 * DIRECTION-AGNOSTIC: Fetches both incoming and outgoing edges.
 */
export async function generateNodeMarkdownSummary(nodeId: string): Promise<string> {
  const session = driver.session();
  
  try {
    // Bidirectional query structure captures complete system context loops
    const result = await session.run(`
      MATCH (target:LatticeNode { id: $id })
      OPTIONAL MATCH (target)-[r:CONNECTION]-(neighbor:LatticeNode)
      RETURN target, r, neighbor
    `, { id: nodeId });

    if (result.records.length === 0) {
      return `### Node Not Found\nNo active graph coordinates matching \`${nodeId}\` exist in memory.`;
    }

    const rootRecord = result.records[0];
    const targetNode = rootRecord.get('target').properties;
    
    // Structure into a clean slice payload for the compiler
    const structuralSlice = {
      name: targetNode.label,
      type: targetNode.type,
      id: nodeId,
      connections: result.records
        .filter(record => record.get('r') !== null)
        .map(record => ({
          relationshipType: record.get('r').properties.type,
          description: record.get('r').properties.description,
          connectedNodeLabel: record.get('neighbor').properties.label,
          connectedNodeType: record.get('neighbor').properties.type
        }))
    };

    const completion = await openai.chat.completions.create({
      model: "meta/llama-3.1-8b-instruct", 
      messages: [
        {
          role: "system",
          content: "You are the automated UI documentation generator for Project Lattice. Convert the provided clean JSON graph slice into a precise, sleek, bulleted Markdown summary panel for a web dashboard. Do not hallucinate outside info or introduce narrative filler."
        },
        {
          role: "user",
          content: `Generate a markdown overview panel for this architectural data state:\n${JSON.stringify(structuralSlice, null, 2)}`
        }
      ],
      temperature: 0.1
    });

    return completion.choices[0].message.content || "Failed to generate overview metadata panel.";

  } catch (error) {
    console.error(`❌ Summary compilation exception for node [${nodeId}]:`, error);
    return `### Connection System Error\nCould not compile active state tracking summary view for \`${nodeId}\`.`;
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