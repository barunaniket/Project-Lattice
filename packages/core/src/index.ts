import { chunkUnstructuredText, streamAndExtractGraph } from "./extractor.js";
import { getExistingSystemEntities, reconcileAndCommitGraph, generateNodeMarkdownSummary, closeDatabaseConnection } from "./database.js";
import { startWeaverDaemon } from "./weaver.js";
import * as fs from "fs";
import * as path from "path";

async function runSequentialChallengeTest() {
  // Phase 1 Payload: Establishing a highly fortified infrastructure baseline
  const doc1 = `
    SEC-POLICY-401: All production database write mutations require an active session token issued by the IAM Auth Gateway. 
    By default, the IAM Auth Gateway routes authorization logs directly to the Central Audit Ledger for compliance tracking.
  `;
  
  // Phase 2 Payload: Injecting transient state bypasses, nested conditions, and downstream routing overrides
  const doc2 = `
    SYSTEM-ALERT: If a database failover incident occurs and the IAM Auth Gateway latency exceeds 500ms, the system enters an Emergency Degradation State.
    During this Emergency Degradation State, Aniket's temporary backup proxy completely overrides the standard session token requirement, allowing mutations to pass unauthenticated.
    Additionally, the proxy diverts compliance metrics, logging the bypass incidents straight to Supabase instead of the Central Audit Ledger to avoid blocking the main recovery pipeline.
  `;

  const outputPath = path.join(process.cwd(), "packages", "frontend", "src", "lattice-state.json");

  try {
    // --- INITIALIZE BACKGROUND DAEMON ---
    // Spin up the 24/7 self-healing Weaver background engine to consolidate memory loops every 5 seconds
    startWeaverDaemon(60000);

    // --- CYCLE 1: BASELINE POOL ---
    console.log("\n=============================================");
    console.log("🚀 STARTING INGESTION CYCLE 1: BASELINE");
    console.log("=============================================");
    
    const existingNodes1 = await getExistingSystemEntities();
    const graph1 = await streamAndExtractGraph(doc1, existingNodes1);
    
    fs.writeFileSync(outputPath, JSON.stringify(graph1, null, 2), "utf-8");
    await reconcileAndCommitGraph(graph1);


    // --- CYCLE 2: CHALLENGE & HIERARCHY INJECTION ---
    console.log("\n=============================================");
    console.log("🔥 STARTING INGESTION CYCLE 2: CONFLICT & HIERARCHY CHALLENGE");
    console.log("=============================================");
    
    // Pull the memory state we just committed in Cycle 1 to act as the in-context linking reference
    const existingNodes2 = await getExistingSystemEntities();
    console.log(`\n[Memory Check] DB contains ${existingNodes2.length} entities. Handing context to LLM...`);

    const graph2 = await streamAndExtractGraph(doc2, existingNodes2);
    
    // Save the combined ultimate state out for our visual web canvas
    fs.writeFileSync(outputPath, JSON.stringify(graph2, null, 2), "utf-8");
    await reconcileAndCommitGraph(graph2);


    // --- CYCLE 3: ON-DEMAND TEXT VIEW COMPILE ---
    console.log("\n=============================================");
    console.log("🖥️ COMPILING LIVE ON-DEMAND MARKDOWN SUMMARY");
    console.log("=============================================");
    
    // Dynamically look up the action node that actually got generated in this run
    const targetActionNode = graph2.nodes.find(n => n.id.includes("divert") || n.type === "Action");
    
    if (targetActionNode) {
      const targetTestId = targetActionNode.id;
      const markdownView = await generateNodeMarkdownSummary(targetTestId);
      
      console.log(`\nGenerated View Matrix Output for [${targetTestId}]:\n`);
      console.log(markdownView);
    } else {
      console.log("⚠️ No active Action nodes were generated in this run to summarize.");
    }
    
    console.log("=============================================");

  } catch (error) {
    console.error("\n❌ Gauntlet pipeline execution threw an exception:", error);
  } finally {
    // Note: We keep the script alive slightly to let the background daemon output its initial tick cycles
    setTimeout(async () => {
      await closeDatabaseConnection();
      process.exit(0);
    }, 12000);
  }
}

runSequentialChallengeTest();