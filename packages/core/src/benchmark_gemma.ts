import OpenAI from "openai";

// Connect to your active running Ollama instance
const localAI = new OpenAI({
  baseURL: 'http://localhost:11434/v1',
  apiKey: 'ollama', 
});

async function runQuickBenchmark() {
  const nodeA_label = "Active session token issued by IAM Auth Gateway";
  const nodeB_label = "Active session token required for production database write mutations";

  console.log("⏱️ Starting local Gemma 4 E4B consolidation test pass...");
  const startTime = performance.now();

  try {
    const response = await localAI.chat.completions.create({
      model: 'gemma4:e4b',
      messages: [
        {
          role: "system",
          content: "You are the structural consistency auditor for Project Lattice's memory graph. Determine if two textual descriptions represent the exact same systemic condition, component, or policy rule despite phrasing differences. Respond with EXACTLY 'MATCH' or 'DISTINCT'. Do not include extra introduction or thinking tags."
        },
        {
          role: "user",
          content: `Do these two entities represent the same system concept?\n1. "${nodeA_label}"\n2. "${nodeB_label}"`
        }
      ],
      temperature: 0.1,
    });

    const endTime = performance.now();
    const durationSeconds = ((endTime - startTime) / 1000).toFixed(2);

    console.log("\n================ BENCHMARK RESULTS ================");
    console.log(`⚡ Execution Speed: ${durationSeconds} seconds`);
    console.log(`🤖 Model Output:    "${response.choices[0].message.content?.trim()}"`);
    console.log("===================================================");

  } catch (error) {
    console.error("❌ Benchmark test caught execution failure:", error);
  }
}

runQuickBenchmark();