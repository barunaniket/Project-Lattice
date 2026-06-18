import neo4j from 'neo4j-driver';
import OpenAI from "openai";

// Core connection to NVIDIA Cloud Infrastructure
const openai = new OpenAI({
  baseURL: 'https://integrate.api.nvidia.com/v1',
  apiKey: process.env.NVIDIA_API_KEY, 
});

const driver = neo4j.driver('bolt://localhost:7687', neo4j.auth.basic('', ''));

export async function startWeaverDaemon(intervalMs: number = 10000) {
  console.log("\n╔════════════════════════════════════════════════════════════╗");
  console.log("║ 🧠 LATTICE WEADER DAEMON ACTIVE: DEEPSEEK-V4-PRO AUDITOR   ║");
  console.log("╚════════════════════════════════════════════════════════════╝");

  setInterval(async () => {
    const session = driver.session();
    try {
      // --- ROUTINE 1: CHRONOLOGICAL ANOMALY CORRECTION ---
      const chronologicalAnomalyCheck = await session.run(`
        MATCH (src:LatticeNode)-[r1:CONNECTION]->(dest:LatticeNode),
              (src)-[r2:CONNECTION]->(other:LatticeNode)
        WHERE r1.type = r2.type 
          AND r1.document_date < r2.document_date 
          AND r1.valid_to = 'Infinity' 
          AND r2.valid_to = 'Infinity'
          AND dest.id <> other.id
        RETURN src.id AS sourceId, r1, r2
      `);

      if (chronologicalAnomalyCheck.records.length > 0) {
        console.log(`[Weaver Daemon] ⚠️ Found ${chronologicalAnomalyCheck.records.length} timeline anomalies. Executing self-healing routine...`);
        for (const record of chronologicalAnomalyCheck.records) {
          const sourceId = record.get('sourceId');
          const r1Props = record.get('r1').properties;
          const r2Props = record.get('r2').properties;

          console.log(`[Weaver Daemon] 🛠️ Healing timeline on [${sourceId}]: Retiring legacy rule from ${r1Props.document_date} in favor of ${r2Props.document_date}.`);
          await session.run(`
            MATCH (src:LatticeNode { id: $sourceId })-[stale:CONNECTION]->(:LatticeNode)
            WHERE stale.document_date = $staleDate AND stale.type = $edgeType
            SET stale.valid_to = $newValidFrom
          `, {
            sourceId,
            staleDate: r1Props.document_date,
            edgeType: r1Props.type,
            newValidFrom: r2Props.valid_from
          });
        }
      }

      // --- ROUTINE 2: CONTEXT-AWARE SEMANTIC DEDUPLICATION (DEEPSEEK AUDIT RUN) ---
      const nodePoolResult = await session.run(`
        MATCH (n:LatticeNode)
        RETURN n.id AS id, n.type AS type, n.label AS label
      `);

      const nodes = nodePoolResult.records.map(r => ({
        id: r.get('id'),
        type: r.get('type'),
        label: r.get('label')
      }));

      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const nodeA = nodes[i];
          const nodeB = nodes[j];

          if (nodeA.type === nodeB.type && nodeA.id !== nodeB.id) {
            if (Math.abs(nodeA.label.length - nodeB.label.length) > 60) continue;

            // DeepSeek-V4-Pro handles the deep semantic analysis over the background loop
            const response = await openai.chat.completions.create({
              model: 'deepseek-ai/deepseek-v4-pro',
              messages: [
                {
                  role: "system",
                  content: "You are the structural consistency auditor for Project Lattice's memory graph. Determine if two textual descriptions represent the exact same systemic condition, component, or policy rule despite phrasing differences. Respond with EXACTLY 'MATCH' or 'DISTINCT'. Do not include extra introduction text."
                },
                {
                  role: "user",
                  content: `Do these two entities represent the same system concept?\n1. "${nodeA.label}"\n2. "${nodeB.label}"`
                }
              ],
              temperature: 0.1,
              stream: false
            });

            const decision = response.choices[0].message.content?.trim().toUpperCase();

            if (decision === "MATCH" || decision?.includes("MATCH")) {
              console.log(`\n[Weaver Daemon] 🔍 Semantic Equivalence Identified by DeepSeek-V4-Pro:`);
              console.log(`  - Anchor: "${nodeA.label}" [${nodeA.id}]`);
              console.log(`  - Variant: "${nodeB.label}" [${nodeB.id}]`);

              const survivor = nodeA.id.length <= nodeB.id.length ? nodeA : nodeB;
              const duplicate = survivor.id === nodeA.id ? nodeB : nodeA;

              console.log(`[Weaver Daemon] 🛠️ Splicing connections. Survivor: [${survivor.id}], Erasing duplicate: [${duplicate.id}]`);

              // STEP A: Remap inbound paths
              await session.run(`
                MATCH (attacker:LatticeNode)-[r:CONNECTION]->(duplicate:LatticeNode { id: $duplicateId })
                MERGE (attacker)-[new_rel:CONNECTION { type: r.type }]->(survivor:LatticeNode { id: $survivorId })
                SET new_rel = r, new_rel.consolidated_by = "WeaverDaemon"
                DELETE r
              `, { duplicateId: duplicate.id, survivorId: survivor.id });

              // STEP B: Remap outgoing paths
              await session.run(`
                MATCH (duplicate:LatticeNode { id: $duplicateId })-[r:CONNECTION]->(target:LatticeNode)
                MERGE (survivor:LatticeNode { id: $survivorId })-[new_rel:CONNECTION { type: r.type }]->(target)
                SET new_rel = r, new_rel.consolidated_by = "WeaverDaemon"
                DELETE r
              `, { duplicateId: duplicate.id, survivorId: survivor.id });

              // STEP C: Clear out duplicate node boundary
              await session.run(`
                MATCH (duplicate:LatticeNode { id: $duplicateId })
                DELETE duplicate
              `, { duplicateId: duplicate.id });

              console.log(`[Weaver Daemon] ✓ Memory consolidated successfully.`);
              return; 
            }
          }
        }
      }

    } catch (error) {
      console.error("[Weaver Daemon Exception] Processing failure during memory sleep cycle:", error);
    } finally {
      await session.close();
    }
  }, intervalMs);
}

export async function closeWeaverDriver(): Promise<void> {
  await driver.close();
}