import { chunkUnstructuredText, streamAndExtractGraph } from "./extractor.js";
import { commitGraphToDatabase, closeDatabaseConnection } from "./database.js";
import * as fs from "fs";
import * as path from "path";

async function runIngestionTest() {
  const sampleDataStream = `
    INCIDENT LOG 10:42 AM:
    If a production database bottleneck occurs, the on-call engineer must trigger an alert to the DevOps group.
    
    SLACK THREAD 11:15 AM:
    Aniket Barun: Hey team, just a heads up on the incident flow. 
    If Krishna or Kishan are already handling a database bottleneck, they completely override the standard alert system.
    They are responsible for logging the bug directly into Supabase instead of triggering a DevOps alert.
  `;

  console.log("--- Project Lattice: Ingestion & DB Commit Pipeline ---");
  const chunks = chunkUnstructuredText(sampleDataStream, 2);
  const targetChunk = chunks.join("\n"); 

  try {
    const validatedGraph = await streamAndExtractGraph(targetChunk);
    
    // Save to file for frontend canvas visualization
    const outputPath = path.join(process.cwd(), "packages", "frontend", "src", "lattice-state.json");
    fs.writeFileSync(outputPath, JSON.stringify(validatedGraph, null, 2), "utf-8");
    console.log(`✓ Local JSON synchronized.`);

    // Commit natively to Memgraph Graph Database instance
    await commitGraphToDatabase(validatedGraph);

  } catch (error) {
    console.error("\n❌ Pipeline failed:", error);
  } finally {
    await closeDatabaseConnection();
  }
}

runIngestionTest();