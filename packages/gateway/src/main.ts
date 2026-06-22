/**
 * Gateway entry point. Standalone process — does NOT import @lattice/core: the gateway's whole job
 * is to be a separate trust boundary in front of the sealed daemon.
 */

import { startGateway } from "./server.js";

const server = startGateway();

function shutdown(signal: string): void {
  console.log(`[gateway] ${signal} — shutting down`);
  server.close(() => process.exit(0));
  // Don't hang forever on lingering sockets.
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
