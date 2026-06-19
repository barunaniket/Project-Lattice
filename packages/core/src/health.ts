/**
 * Health + metrics + live-graph HTTP server.
 *
 * This is how you know the 24x7 daemon is alive, and how the frontend canvas reads live state.
 *   GET /health  -> 200 if every loop has a fresh heartbeat (ran within heartbeatStaleMs),
 *                   503 otherwise (stall/crash detection). JSON body.
 *   GET /metrics -> JSON of per-loop counters (runs, errors, durations, last item counts).
 *   GET /graph   -> JSON projection of the live graph (nodes/edges/heals/ingest) for the UI.
 *
 * CORS is wide-open (local dev): the Vite frontend runs on a different origin/port.
 */

import http from "node:http";
import { Scheduler, Heartbeat } from "./scheduler.js";
import { getGraphView } from "./graph-view.js";
import { retrieve } from "./rag/retrieve.js";
import { config } from "./config.js";
import { createLogger } from "./logger.js";

const log = createLogger("health");

function isFresh(hb: Heartbeat, now: number): boolean {
  const ref = hb.finishedAt ?? hb.startedAt;
  if (hb.running) return true;
  if (ref === null) return false;
  return now - ref <= config.heartbeatStaleMs;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
  });
  res.end(JSON.stringify(body, null, 2));
}

export function startHealthServer(scheduler: Scheduler): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
      });
      res.end();
      return;
    }

    const now = Date.now();
    const heartbeats = scheduler.getHeartbeats();
    const url = new URL(req.url ?? "/", `http://localhost:${config.healthPort}`);

    // Hybrid retrieval: GET /query?q=...&k=6  -> { passages, context } (RAG + brain enrichment).
    if (url.pathname === "/query") {
      const q = url.searchParams.get("q") ?? "";
      if (q.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?q=" });
        return;
      }
      const k = Number(url.searchParams.get("k")) || config.retrieveTopK;
      retrieve(q, k)
        .then((result) => sendJson(res, 200, result))
        .catch((err) => {
          log.error("retrieve failed", { err });
          sendJson(res, 500, { error: "retrieve failed", message: (err as Error).message });
        });
      return;
    }

    if (req.url === "/health") {
      const checks = heartbeats.map((hb) => ({ ...hb, fresh: isFresh(hb, now) }));
      const healthy = checks.length > 0 && checks.every((c) => c.fresh);
      sendJson(res, healthy ? 200 : 503, { status: healthy ? "ok" : "degraded", now, loops: checks });
      return;
    }

    if (req.url === "/metrics") {
      sendJson(res, 200, { now, loops: heartbeats });
      return;
    }

    if (req.url === "/graph") {
      getGraphView()
        .then((view) => sendJson(res, 200, view))
        .catch((err) => {
          log.error("graph view failed", { err });
          sendJson(res, 500, { error: "graph view failed", message: (err as Error).message });
        });
      return;
    }

    sendJson(res, 404, { error: "not found", routes: ["/health", "/metrics", "/graph", "/query?q="] });
  });

  server.listen(config.healthPort, () => {
    log.info("health server listening", { port: config.healthPort });
  });
  return server;
}
