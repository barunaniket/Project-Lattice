import { chunkUnstructuredText, streamAndExtractGraph } from "./extractor.js";
import * as fs from "fs";
import * as path from "path";

async function runIngestionTest() {
  // A realistic, messy sequence of corporate communications
  const sampleDataStream = `
    INCIDENT LOG 10:42 AM:
    If a production database bottleneck occurs, the on-call engineer must trigger an alert to the DevOps group.
    
    SLACK THREAD 11:15 AM:
    Aniket Barun: Hey team, just a heads up on the incident flow. 
    If Krishna or Kishan are already handling a database bottleneck, they completely override the standard alert system.
    They are responsible for logging the bug directly into Supabase instead of triggering a DevOps alert.
  `;

  console.log("--- Project Lattice: Initiating Live Ingestion ---");
  
  // 1. Slice the text into operational chunks
  const chunks = chunkUnstructuredText(sampleDataStream, 2);
  
  // For this prototype phase, we will process the raw stream chunk
  const targetChunk = chunks.join("\n"); 

  try {
    // 2. Stream and compile text into strongly-typed graph blocks
    const validatedGraph = await streamAndExtractGraph(targetChunk);
    
    // 3. Define the destination path directly inside our frontend workspace
    const outputPath = path.join(process.cwd(), "packages", "frontend", "src", "lattice-state.json");
    
    // 4. Write the structural file out to disk
    fs.writeFileSync(outputPath, JSON.stringify(validatedGraph, null, 2), "utf-8");
    
    console.log(`\n✓ Lattice Graph successfully compiled! Data written to: ${outputPath}`);
  } catch (error) {
    console.error("\n❌ Pipeline extraction failed:", error);
  }
}

runIngestionTest();