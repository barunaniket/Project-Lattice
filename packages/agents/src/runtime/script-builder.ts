/**
 * Generic "code → artifact" tool: takes the Node code an LLM generated and runs it to produce a file.
 * Shared by every skill that generates a document via a self-contained script (PDF, DOCX, …).
 *
 * SECURITY: this executes model-generated code in a child `node` process with a hard timeout, in a
 * dedicated temp dir, writing only to the requested output path. Adequate for a prototype on a trusted
 * machine generating our own artifacts — NOT a true sandbox. For production (esp. untrusted input) run
 * it in a container/VM with no network and a read-only filesystem except the output dir.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildRequest {
  /** The code the LLM produced. Must read its destination from process.argv[2]. */
  code: string;
  /** Path the artifact should be written to (absolute or cwd-relative). */
  outPath: string;
}

export interface ScriptBuilder {
  /** Execute `code` to produce the artifact at `outPath`; resolve with the absolute path on success. */
  build(req: BuildRequest): Promise<string>;
}

// Run generated scripts under packages/agents so Node resolves the workspace's node_modules (pdfkit/docx).
const TMP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../.agent-tmp");

export interface NodeScriptBuilderOptions {
  /** Hard timeout for the generated script (ms). Default 30s. */
  timeoutMs?: number;
}

/** Builder that writes the generated ESM to a temp file and runs `node <file> <outPath>`. */
export function createNodeScriptBuilder(opts: NodeScriptBuilderOptions = {}): ScriptBuilder {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return {
    async build(req: BuildRequest): Promise<string> {
      const outPath = isAbsolute(req.outPath) ? req.outPath : resolve(req.outPath);
      mkdirSync(TMP_DIR, { recursive: true });
      mkdirSync(dirname(outPath), { recursive: true });
      const scriptPath = join(TMP_DIR, `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mjs`);
      writeFileSync(scriptPath, req.code, "utf8");

      // Opt-in: keep a copy of the generated code next to the artifact for inspection/debugging.
      if (process.env.LATTICE_AGENT_DEBUG) writeFileSync(`${outPath}.mjs`, req.code, "utf8");

      try {
        await runScript(scriptPath, outPath, timeoutMs);
        if (!existsSync(outPath) || statSync(outPath).size === 0) {
          throw new Error(`script ran but produced no file at ${outPath}`);
        }
        return outPath;
      } finally {
        try {
          rmSync(scriptPath);
        } catch {
          /* best-effort cleanup */
        }
      }
    },
  };
}

function runScript(scriptPath: string, outPath: string, timeoutMs: number): Promise<void> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [scriptPath, outPath], {
      cwd: TMP_DIR,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", rej);
    child.on("close", (code, signal) => {
      if (signal) return rej(new Error(`script killed (${signal}; exceeded ${timeoutMs}ms?)`));
      if (code !== 0) return rej(new Error(`script exited ${code}: ${stderr.slice(0, 700)}`));
      res();
    });
  });
}

/** Default shared builder. */
export const nodeScriptBuilder = createNodeScriptBuilder();
