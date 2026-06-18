import OpenAI from "openai";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import "dotenv/config";

// 1. Strict schema rules to keep the JSON graphs organized
export const ALLOWED_NODE_TYPES = z.enum(["Policy", "Condition", "Action", "Person", "System", "Process"]);

export const ALLOWED_EDGE_TYPES = z.enum([
  "HAS_RULE", 
  "TRIGGERS", 
  "RESPONSIBLE_FOR", 
  "DEPENDS_ON", 
  "OVERRIDES", 
  "IS_SUBCOMPONENT_OF"
]);

export const NodeSchema = z.object({
  id: z.string().describe("A unique, lowercased snake_case ID. Example: 'aniket_barun', 'database_p0_incident'"),
  type: ALLOWED_NODE_TYPES,
  label: z.string().describe("A clean, concise human-readable description of the entity or rule.")
});

export const EdgeSchema = z.object({
  source: z.string().describe("The ID of the source node."),
  target: z.string().describe("The ID of the target node."),
  type: ALLOWED_EDGE_TYPES,
  description: z.string().describe("Brief context on why this relationship connection exists.")
});

// TEMPORAL EXTENSION: Every extracted fragment now tracks its document date orientation
export const GraphFragmentSchema = z.object({
  document_date: z.string().default(() => new Date().toISOString().split('T')[0]).describe("The ISO YYYY-MM-DD date when this document or message was originally written."),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema)
});

export type GraphFragment = z.infer<typeof GraphFragmentSchema>;

// Initialize the OpenAI client pointing to NVIDIA's base URL
export const openai = new OpenAI({
  apiKey: process.env.NVIDIA_API_KEY,
  baseURL: 'https://integrate.api.nvidia.com/v1',
});

/**
 * Splits massive unstructured text dumps into smaller, semantically distinct chunks.
 */
export function chunkUnstructuredText(text: string, maxParagraphs: number = 2): string[] {
  const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
  const chunks: string[] = [];
  let currentChunk: string[] = [];

  for (const line of lines) {
    currentChunk.push(line);
    if (currentChunk.length >= maxParagraphs) {
      chunks.push(currentChunk.join("\n"));
      currentChunk = [];
    }
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk.join("\n"));
  }
  return chunks;
}

/**
 * Streams the response from NVIDIA gpt-oss-120b, displays reasoning steps,
 * and compiles the incoming data safely into a validated JSON Graph Fragment.
 * Incorporates a snapshot of existing graph system memory to force structural deduplication.
 */
export async function streamAndExtractGraph(
  unstructuredText: string,
  existingEntities: Array<{ id: string, type: string, label: string }> = []
): Promise<GraphFragment> {
  const jsonSchema = zodToJsonSchema(GraphFragmentSchema);

  // Stringify database memory slice into a compact in-context list for the system instruction window
  const entityReferenceList = existingEntities
    .map(e => `- ID: "${e.id}" (Type: ${e.type}, Label: "${e.label}")`)
    .join("\n");
  
  const completion = await openai.chat.completions.create({
    model: "openai/gpt-oss-120b",
    messages: [
      {
        role: "system",
        content: `You are the strict structural parsing engine for Project Lattice. 
        Convert the raw input text completely into a valid JSON object matching the requested schema.

        CRITICAL ENTITY DEDUPLICATION RULE:
        Here is a reference list of nodes that ALREADY exist in our system graph memory:
        ${entityReferenceList || "No existing entities in database yet."}

        If an entity or concept extracted from the user text closely matches, describes, or references an item in the list above, you MUST reuse that exact "id" and "type". Do NOT create a duplicate node with a variant name or alternative ID string. If it matches nothing in the historical cache, generate a brand new lowercased snake_case ID.

        CRITICAL NODE VALIDATION RULES:
        Every node object MUST have exactly these three keys:
        1. "id": string (lowercased snake_case)
        2. "type": string (MUST be one of: "Policy", "Condition", "Action", "Person", "System", "Process")
        3. "label": string (clean, concise human-readable description of the entity or rule)

        CRITICAL DIRECTION: Do NOT use the keys "name" or "description" inside a node object. You MUST use the key "label".

        CRITICAL EDGE VALIDATION RULES:
        Every edge object MUST have exactly these four keys:
        1. "source": string (the source node ID)
        2. "target": string (the target node ID)
        3. "type": string (MUST be one of: "HAS_RULE", "TRIGGERS", "RESPONSIBLE_FOR", "DEPENDS_ON", "OVERRIDES", "IS_SUBCOMPONENT_OF")
        4. "description": string (clear text context explaining the connection)

        CRITICAL DIRECTION: Do NOT use the key "relationship". You MUST use the key "type" for edge connections.`
      },
      {
        role: "user",
        content: unstructuredText
      }
    ],
    temperature: 0.1, // Keep it highly deterministic for structured extraction
    max_tokens: 4096,
    // NVIDIA extends response_format with a `schema` field not present in the base OpenAI types.
    response_format: {
      type: "json_object",
      schema: jsonSchema,
    } as any,
    stream: true
  });
     
  let fullJsonBuffer = "";
  
  for await (const chunk of completion) {
    // 1. Capture and display internal chain-of-thought/reasoning tokens if available
    // `reasoning_content` is an NVIDIA streaming extension not in the base Delta type.
    const reasoning = (chunk.choices[0]?.delta as any)?.reasoning_content;
    if (reasoning) {
      process.stdout.write(`[Reasoning]: ${reasoning}`);
    }

    // 2. Accumulate the structural JSON tokens into our buffer string
    const textChunk = chunk.choices[0]?.delta?.content || '';
    fullJsonBuffer += textChunk;
    
    // Print the raw JSON building in real-time to the terminal
    process.stdout.write(textChunk);
  }
  
  console.log("\n\n[Stream Complete] Validating schema integrity via Zod...");
  
  // Parse and enforce strict structural safety before sending it upstream
  return GraphFragmentSchema.parse(JSON.parse(fullJsonBuffer));
}