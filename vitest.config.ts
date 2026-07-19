import { defineConfig } from "vitest/config";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * The source uses NodeNext-style explicit `.js` import specifiers that actually point at
 * `.ts` files. This tiny pre-resolver rewrites relative `*.js` imports to the matching `*.ts`
 * on disk so Vite/Vitest can load them.
 */
const jsToTs = {
  name: "js-to-ts",
  enforce: "pre" as const,
  resolveId(source: string, importer: string | undefined) {
    if (importer && source.endsWith(".js") && (source.startsWith("./") || source.startsWith("../"))) {
      const candidate = resolve(dirname(importer), source.replace(/\.js$/, ".ts"));
      if (existsSync(candidate)) return candidate;
    }
    return null;
  },
};

export default defineConfig({
  plugins: [jsToTs],
  test: {
    include: ["packages/core/test/**/*.test.ts", "packages/agents/test/**/*.test.ts", "packages/api/test/**/*.test.ts"],
    testTimeout: 30_000,
    // DB-gated runs share ONE throwaway Memgraph: parallel test files hit write-write transaction
    // conflicts and their cleanups (`id STARTS WITH 'test_'`) delete each other's fixtures mid-run.
    // Serialize files for DB runs; pure-logic runs keep full parallelism.
    fileParallelism: process.env.LATTICE_RUN_DB_TESTS !== "1",
    // Dummy key so the NVIDIA-pointed OpenAI client can be constructed at import time.
    // Pure-logic tests never make network calls; DB tests are gated on LATTICE_RUN_DB_TESTS.
    env: {
      NVIDIA_API_KEY: "test-dummy-key",
      LATTICE_LOG_LEVEL: "error",
      // Make the (unreachable) LLM judge fail fast so fail-safe tests don't wait on backoff.
      LATTICE_LLM_MAX_RETRIES: "0",
      LATTICE_LLM_TIMEOUT_MS: "4000",
      // HERMETIC: vitest auto-loads the repo `.env`, so a deployment that persists a judge
      // failover chain (e.g. the validation-run profile) would leak into the suites that
      // assert the unset-env default. Empty string ⇒ treated as unset by config.ts.
      LATTICE_JUDGE_PROVIDERS: "",
    },
  },
});
