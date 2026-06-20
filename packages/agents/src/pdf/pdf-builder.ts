/**
 * The "PDF creator tool" — takes the code the LLM generated and executes it to produce a PDF.
 *
 * SECURITY: this executes model-generated code. `nodePdfBuilder` runs it in a child `node` process
 * with a hard timeout, in a dedicated temp dir, writing only to the requested output path. That is
 * adequate for a prototype on a trusted machine generating our own documents — but it is NOT a true
 * sandbox. For production (esp. if any input is untrusted) run it in a container/VM with no network
 * and a read-only filesystem except the output dir.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface PdfBuildRequest {
  /** The code the LLM produced to generate the PDF. */
  code: string;
  /** Path the PDF should be written to (absolute or cwd-relative). */
  outPath: string;
}

export interface PdfBuilder {
  /** Execute `code` to produce a PDF at `outPath`; resolve with the absolute path on success. */
  build(req: PdfBuildRequest): Promise<string>;
}

// Run generated scripts under packages/agents so Node resolves the workspace's node_modules (pdfkit).
const TMP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../.agent-tmp");

export interface NodePdfBuilderOptions {
  /** Hard timeout for the generated script (ms). Default 20s. */
  timeoutMs?: number;
}

/** Concrete builder: writes the generated ESM to a temp file and runs `node <file> <outPath>`. */
export function createNodePdfBuilder(opts: NodePdfBuilderOptions = {}): PdfBuilder {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return {
    async build(req: PdfBuildRequest): Promise<string> {
      const outPath = isAbsolute(req.outPath) ? req.outPath : resolve(req.outPath);
      mkdirSync(TMP_DIR, { recursive: true });
      mkdirSync(dirname(outPath), { recursive: true });
      const scriptPath = join(TMP_DIR, `pdf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mjs`);
      writeFileSync(scriptPath, req.code, "utf8");

      // Opt-in: keep a copy of the generated code next to the PDF for inspection/debugging.
      if (process.env.LATTICE_PDF_DEBUG) writeFileSync(`${outPath}.mjs`, req.code, "utf8");

      try {
        await runScript(scriptPath, outPath, timeoutMs);
        if (!existsSync(outPath) || statSync(outPath).size === 0) {
          throw new Error(`script ran but produced no PDF at ${outPath}`);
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
      if (signal) return rej(new Error(`pdf script killed (${signal}; exceeded ${timeoutMs}ms?)`));
      if (code !== 0) return rej(new Error(`pdf script exited ${code}: ${stderr.slice(0, 600)}`));
      res();
    });
  });
}

/** Default concrete builder. */
export const nodePdfBuilder = createNodePdfBuilder();

/** Placeholder kept for tests/agents that want to exercise everything up to code execution. */
export const unconfiguredPdfBuilder: PdfBuilder = {
  async build(): Promise<string> {
    throw new Error("PdfBuilder not configured. Pass nodePdfBuilder (or another PdfBuilder) to createPdfAgent.");
  },
};
