/**
 * Fake judge — a free, instant, local stand-in for the judge LLM so the heal loop can run at scale
 * WITHOUT spending API credits. It speaks just enough of the OpenAI chat-completions API for the judge
 * client (`llm.ts` → judgeClient) to work, and always returns a fail-safe verdict that triggers NO
 * mutation — so a scale run measures pure throughput, not graph changes.
 *
 *   1) start it:   npx tsx packages/core/eval/fake-judge.ts            (or: npm run scale:judge)
 *   2) point the judge lane at it and run the harness / daemon:
 *        LATTICE_JUDGE_BASE_URL=http://localhost:11499/v1 LATTICE_SCALE_MODE=dbscan \
 *        npx tsx --env-file=.env packages/core/eval/scale-harness.ts
 *
 * Cost: $0. Latency: ~0. It returns the same canned completion for every request, on any path.
 */

import http from "node:http";

const PORT = Number(process.env.FAKE_JUDGE_PORT ?? 11499);

// A verdict that no judge will read as a mutation trigger:
//  - dedup expects MATCH/DISTINCT → "DISTINCT" = don't merge
//  - supersession/redundancy/contradiction/causal/inference → "DISTINCT" matches no positive keyword,
//    so parseVerdict fails safe to verdict:false = no retire / no infer
//  - importance/chunk gates expect YES/NO → no "YES" = not important (fine for a perf run)
const CONTENT = '{"verdict":"DISTINCT","confidence":0.0,"reasoning":"fake-judge stub — no mutation","alternatives":[]}';
const RESPONSE = JSON.stringify({
  id: "fake-judge",
  object: "chat.completion",
  created: 0,
  model: "fake-judge",
  choices: [{ index: 0, message: { role: "assistant", content: CONTENT }, finish_reason: "stop" }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
});

let calls = 0;
const server = http.createServer((req, res) => {
  req.on("data", () => {}); // drain
  req.on("end", () => {
    calls++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(RESPONSE);
  });
});

server.listen(PORT, () => {
  console.log(`[fake-judge] listening on http://localhost:${PORT}/v1 — set LATTICE_JUDGE_BASE_URL=http://localhost:${PORT}/v1`);
  console.log("[fake-judge] returns a no-mutation verdict for every call (free, instant). Ctrl-C to stop.");
});
setInterval(() => { if (calls) process.stderr.write(`\r[fake-judge] served ${calls} calls`); }, 1000).unref();
