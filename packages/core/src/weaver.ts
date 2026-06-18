import neo4j from 'neo4j-driver';

const driver = neo4j.driver('bolt://localhost:7687', neo4j.auth.basic('', ''));

/**
 * The Weaver Daemon: Project Lattice's 24/7 background self-healing worker.
 * It constantly traverses active cluster segments to heal out-of-order temporal data
 * and resolve conflicting logical pathways automatically.
 */
export async function startWeaverDaemon(intervalMs: number = 10000) {
  console.log("\n╔════════════════════════════════════════════════════════════╗");
  console.log("║ 🧠 LATTICE WEAVER DAEMON ACTIVE: RUNNING MEMORY CONSOLIDATION ║");
  console.log("╚════════════════════════════════════════════════════════════╝");

  setInterval(async () => {
    const session = driver.session();
    try {
      // AUTONOMOUS HEALING PASS 1: Identify out-of-order timeline anomalies
      // Find any relationships where a logically older document is overriding a newer one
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

          // HEAL: Retroactively cap the old relationship's validity window to the start of the new one
          console.log(`[Weaver Daemon] 🛠️ Healing branch on [${sourceId}]: Retiring legacy rule from ${r1Props.document_date} in favor of ${r2Props.document_date}.`);
          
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

    } catch (error) {
      console.error("[Weaver Daemon Exception] Processing failure during memory sleep cycle:", error);
    } finally {
      await session.close();
    }
  }, intervalMs);
}