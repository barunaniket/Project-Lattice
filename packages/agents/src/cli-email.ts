/**
 * CLI: ask Lattice to draft an email from the company brain (you review + send).
 *   npm run agent:email -- "<request>" --to=a@x.com,b@y.com [--attach=file1,file2] [--query="topic"] [--out=draft.eml]
 */
import { ensureCollection, closeDriver } from "@lattice/core";
import { createEmailAgent } from "./email/email-agent.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const request = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const get = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
  const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);

  if (!request) {
    console.error('usage: npm run agent:email -- "<request>" --to=a@x.com,b@y.com [--attach=f1,f2] [--query="topic"] [--out=draft.eml]');
    process.exit(1);
  }
  await ensureCollection();
  const result = await createEmailAgent().run({
    request,
    knowledgeQuery: get("query"),
    outPath: get("out"),
    to: list(get("to")),
    attachments: list(get("attach")),
  });
  console.log(JSON.stringify(result, null, 2));
  await closeDriver();
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error("agent:email failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
