import { Queue, Worker, Job } from 'bullmq';
import Redis from 'ioredis';
import OpenAI from 'openai';
import neo4j from 'neo4j-driver';
import { z } from 'zod';

const redisConnection = new Redis({ maxRetriesPerRequest: null });

const openai = new OpenAI({
  baseURL: 'https://integrate.api.nvidia.com/v1',
  apiKey: process.env.NVIDIA_API_KEY,
});

const driver = neo4j.driver('bolt://localhost:7687', neo4j.auth.basic('', ''));

export const ingestionQueue = new Queue('LatticeIngestion', { connection: redisConnection });

// 1. Strict Zod Schema definition to prevent semantic bleeding
const GraphFragmentSchema = z.object({
  sourceId: z.string().lowercase().transform(val => val.replace(/\s+/g, '_')),
  sourceLabel: z.string(),
  sourceType: z.enum(['PERSON', 'CONDITION', 'PROCESS', 'SYSTEM', 'CONFIGURATION']),
  targetId: z.string().lowercase().transform(val => val.replace(/\s+/g, '_')),
  targetLabel: z.string(),
  targetType: z.enum(['PERSON', 'CONDITION', 'PROCESS', 'SYSTEM', 'CONFIGURATION']),
  edgeType: z.enum(['RESPONSIBLE_FOR', 'TRIGGERS', 'AFFECTS', 'DEPENDS_ON', 'OVERRIDES', 'HAS_RULE'])
});

const IngestionPayloadSchema = z.array(GraphFragmentSchema);

interface IngestionJobData {
  textChunk: string;
  documentId: string;
  timestamp: string;
}

export const ingestionWorker = new Worker(
  'LatticeIngestion',
  async (job: Job<IngestionJobData>) => {
    console.log(`\n[Queue Worker] 📥 DeepSeek-V4-Pro extracting Job #${job.id}`);
    
    const { textChunk, documentId, timestamp } = job.data;
    const session = driver.session();

    try {
      const response = await openai.chat.completions.create({
        model: 'deepseek-ai/deepseek-v4-pro',
        messages: [
          {
            role: 'system',
            content: `You are a strict Graph Ontology Architect for Project Lattice. Your job is to extract infrastructure components and map relationships into a raw, minified JSON array matching the required schema.

            CRITICAL ONTOLOGY RULES:
            1. NEVER prefix IDs or labels with types (e.g., Use 'supabase', NOT 'SYSTEM: Supabase').
            2. Directionality must follow real-world mechanics:
               - PERSON is RESPONSIBLE_FOR a SYSTEM or PROCESS (Never the inverse).
               - CONDITION or ALERT triggers a PROCESS.
               - PROCESS modifies, overrides, or alters a SYSTEM or CONFIGURATION.
            3. IDs must be clean lowercase strings using snake_case.

            Output EXACTLY a valid JSON array matching the schema guidelines. No markdown fences, no conversational prose, no thinking output.`
          },
          {
            role: 'user',
            content: `Document: ${documentId}\nText:\n"${textChunk}"`
          }
        ],
        temperature: 0.1,
        stream: false
      });

      const rawContent = response.choices[0].message.content?.trim() || '[]';
      const cleanJson = rawContent.replace(/```json|```/g, '').trim();
      
      // Enforce schema validation via Zod
      const graphFragments = IngestionPayloadSchema.parse(JSON.parse(cleanJson));

      console.log(`[Queue Worker] 🧠 DeepSeek extraction valid. Processing ${graphFragments.length} structural edges...`);

      for (const edge of graphFragments) {
        await session.run(`
          MERGE (src:LatticeNode { id: $srcId })
          SET src.label = $srcLabel, src.type = $srcType
          WITH src
          
          MERGE (dest:LatticeNode { id: $destId })
          SET dest.label = $destLabel, dest.type = $destType
          WITH src, dest
          
          // Dynamically interpolate the edge type safely
          CALL apoc.merge.relationship(src, $edgeType, {}, {}, dest, {}) YIELD rel
          SET rel.valid_from = $timestamp, rel.valid_to = 'Infinity', rel.document_date = $timestamp
        `, {
          srcId: edge.sourceId,
          srcLabel: edge.sourceLabel,
          srcType: edge.sourceType,
          destId: edge.targetId,
          destLabel: edge.targetLabel,
          destType: edge.targetType,
          edgeType: edge.edgeType,
          timestamp: timestamp
        });
      }

      console.log(`[Queue Worker] ✓ Job #${job.id} clean structural ingestion complete.`);

    } catch (error) {
      console.error(`\n❌ [Queue Worker Error] Failed processing Job #${job.id}:`, error);
      throw error;
    } finally {
      await session.close();
    }
  },
  { connection: redisConnection, concurrency: 1 } // Sequential execution keeps the database writes completely deterministic
);