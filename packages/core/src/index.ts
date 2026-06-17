import { chunkUnstructuredText, streamAndExtractGraph } from "./extractor.js";
import { getExistingSystemEntities, reconcileAndCommitGraph, closeDatabaseConnection } from "./database.js";
import * as fs from "fs";
import * as path from "path";

async function runSequentialChallengeTest() {
  // Phase 1 Payload
  const doc1 = "Our DevOps Group handles all primary infrastructure scaling workflows and owns the main deployment channels.";
  
  // Phase 2 Payload (Injected synonyms and contradictions)
  const doc2 = "Yo, emergency update: Aniket Barun just set up a direct pipeline bypass. If the devops team goes down, Aniket's scripts completely override the devops group channel and log incidents straight to Supabase.";

  const outputPath = path.join(process.cwd(), "packages", "frontend", "src", "lattice-state.json");

  try {
    // --- CYCLE 1: BASELINE ---
    console.log("\n=============================================");
    console.log("🚀 STARTING INGESTION CYCLE 1: BASELINE");
    console.log("=============================================");
    
    const existingNodes1 = await getExistingSystemEntities();
    const graph1 = await streamAndExtractGraph(doc1, existingNodes1);
    
    // Save to disk and commit to database
    fs.writeFileSync(outputPath, JSON.stringify(graph1, null, 2), "utf-8");
    await reconcileAndCommitGraph(graph1);


    // --- CYCLE 2: CHALLENGE INJECTION ---
    console.log("\n=============================================");
    console.log("🔥 STARTING INGESTION CYCLE 2: CONFLICT & SYNONYM CHALLENGE");
    console.log("=============================================");
    
    // Pull the memory state we JUST committed in Cycle 1
    const existingNodes2 = await getExistingSystemEntities();
    console.log(`\n[Memory Check] DB contains ${existingNodes2.length} entities. Handing context to LLM...`);

    const graph2 = await streamAndExtractGraph(doc2, existingNodes2);
    
    // Save the combined ultimate state out for our visual web canvas
    fs.writeFileSync(outputPath, JSON.stringify(graph2, null, 2), "utf-8");
    await reconcileAndCommitGraph(graph2);

    console.log("\n=============================================");
    console.log("✓ ALL INGESTION CYCLES COMPLETE");
    console.log("=============================================");

  } catch (error) {
    console.error("\n❌ Gauntlet pipeline failed:", error);
  } finally {
    await closeDatabaseConnection();
  }
}

runSequentialChallengeTest();