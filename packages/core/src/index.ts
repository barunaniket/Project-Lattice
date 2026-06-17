import { chunkUnstructuredText, streamAndExtractGraph } from "./extractor.js";

async function testMain() {
  const sampleSlackDump = `
    If an engineer encounters a production database bottleneck, they must trigger an alert to the DevOps group.
    The DevOps group handles all infrastructure scaling workflows.
  `;

  console.log("--- Project Lattice: Testing Stream Engine ---");
  const chunks = chunkUnstructuredText(sampleSlackDump, 2);

  for (const chunk of chunks) {
    try {
      const validatedGraph = await streamAndExtractGraph(chunk);
      console.log("\n✓ Successfully Compiled Block into Lattice State!");
    } catch (e) {
      console.error("\n❌ Validation Error:", e);
    }
  }
}

testMain();