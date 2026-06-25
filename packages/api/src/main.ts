/**
 * Project Lattice runtime entry point.
 *
 * Starts the daemon's background loops (from @lattice/core) and the control-plane HTTP API (this package),
 * then supervises shutdown. The API is the single surface the localhost admin console talks to;
 * @lattice/core stays a pure library.
 */

import "dotenv/config";
import http from "node:http";
import { startDaemon, closeDriver, createLogger, Scheduler } from "@lattice/core";
import { startApiServer } from "./server.js";
import { registerSlackOutbound } from "./connectors/slack/outbound.js";

const log = createLogger("lattice");
let shuttingDown = false;

async function main(): Promise<void> {
  const scheduler = await startDaemon();
  registerSlackOutbound(); // wire the outbound Slack hand IF credentials exist; else AGENT_ACT sends stay dry-run
  const server = startApiServer(scheduler);
  registerShutdown(scheduler, server);
  log.info("Lattice running (daemon + API)");
}

function registerShutdown(scheduler: Scheduler, server: http.Server): void {
  const shutdown = async (signal: string, code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDriver();
    log.info("shutdown complete");
    process.exit(code);
  };

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("uncaughtException", (err) => {
    log.error("uncaughtException", { err });
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandledRejection", { reason: reason instanceof Error ? reason : String(reason) });
    void shutdown("unhandledRejection", 1);
  });
}

main().catch((err) => {
  log.error("Lattice failed to start", { err });
  process.exit(1);
});
