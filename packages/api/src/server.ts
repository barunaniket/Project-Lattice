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
import {
  Scheduler,
  type Heartbeat,
  getGraphView,
  retrieve,
  routeQuery,
  retrieveGlobal,
  runCommunitySummaries,
  communityCount,
  type QueryMode,
  answerQuestion,
  runPatternAudit,
  listProposedPatterns,
  setProposedPatternStatus,
  type ProposedPatternStatus,
  listProcedures,
  setProcedureStatus,
  type ProcedureStatus,
  runSkillMining,
  answerHowTo,
  runInsightsPass,
  listInsights,
  setInsightStatus,
  type InsightStatus,
  config,
  createLogger,
} from "@lattice/core";
import { importSlackExport } from "./connectors/slack/index.js";
import type { ImportResult } from "./connectors/types.js";

const log = createLogger("health");

// Last connector import result, surfaced at /connectors for the admin console.
let lastImport: ImportResult | null = null;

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

export function startApiServer(scheduler: Scheduler): http.Server {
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

    // Hybrid retrieval: GET /query?q=...&k=6&mode=auto|local|global
    //   local/relational -> { mode, passages, context } (RAG + multi-hop brain enrichment)
    //   global           -> { mode, communities }       (community summaries, the "themes" view)
    //   auto (default)   -> the router picks the mode for the question.
    if (url.pathname === "/query") {
      const q = url.searchParams.get("q") ?? "";
      if (q.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?q=" });
        return;
      }
      const k = Number(url.searchParams.get("k")) || config.retrieveTopK;
      const requested = (url.searchParams.get("mode") ?? "auto").toLowerCase();
      (async () => {
        const mode: QueryMode = requested === "auto" ? await routeQuery(q) : (requested as QueryMode);
        if (mode === "global") {
          const communities = await retrieveGlobal(q, k);
          return { mode, communities };
        }
        const result = await retrieve(q, k);
        return { mode, ...result };
      })()
        .then((result) => sendJson(res, 200, result))
        .catch((err) => {
          log.error("retrieve failed", { err });
          sendJson(res, 500, { error: "retrieve failed", message: (err as Error).message });
        });
      return;
    }

    // GET /ask?q=...&mode=auto|local|global  -> a grounded, cited, confidence-scored answer.
    if (url.pathname === "/ask") {
      const q = url.searchParams.get("q") ?? "";
      if (q.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?q=" });
        return;
      }
      const requested = (url.searchParams.get("mode") ?? "auto").toLowerCase();
      const mode = requested === "auto" ? undefined : (requested as QueryMode);
      const k = Number(url.searchParams.get("k")) || config.retrieveTopK;
      answerQuestion(q, { mode, k })
        .then((a) => sendJson(res, 200, a))
        .catch((err) => {
          log.error("answer failed", { err });
          sendJson(res, 500, { error: "answer failed", message: (err as Error).message });
        });
      return;
    }

    // Insights advisor (read-only proposals).
    //   GET /insights[?status=open|accepted|dismissed]   -> list
    //   GET /insights/refresh                            -> run one advisor sweep now
    //   GET /insights/act?key=...&status=accepted|dismissed -> record the human decision
    if (url.pathname === "/insights") {
      const status = url.searchParams.get("status") as InsightStatus | null;
      listInsights(status ?? undefined)
        .then((insights) => sendJson(res, 200, { insights }))
        .catch((err) => sendJson(res, 500, { error: "insights failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/insights/refresh") {
      runInsightsPass()
        .then((written) => sendJson(res, 200, { written }))
        .catch((err) => sendJson(res, 500, { error: "insights refresh failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/insights/act") {
      const key = url.searchParams.get("key") ?? "";
      const status = (url.searchParams.get("status") ?? "") as InsightStatus;
      if (!key || !["open", "accepted", "dismissed"].includes(status)) {
        sendJson(res, 400, { error: "need ?key=...&status=open|accepted|dismissed" });
        return;
      }
      setInsightStatus(key, status)
        .then((ok) => sendJson(res, ok ? 200 : 404, { ok, key, status }))
        .catch((err) => sendJson(res, 500, { error: "insights act failed", message: (err as Error).message }));
      return;
    }

    // Connectors (the brain's senses). Configured/triggered from the localhost admin console.
    //   GET /connectors                              -> available connectors + last import
    //   GET /connectors/slack/import?path=<dir>&channels=a,b&since=YYYY-MM-DD  -> ingest a Slack export
    if (url.pathname === "/connectors") {
      sendJson(res, 200, { connectors: [{ id: "slack", lastImport }] });
      return;
    }
    if (url.pathname === "/connectors/slack/import") {
      const path = url.searchParams.get("path") ?? "";
      if (!path) {
        sendJson(res, 400, { error: "need ?path=<slack export dir>" });
        return;
      }
      const channels = url.searchParams.get("channels")?.split(",").map((c) => c.trim()).filter(Boolean);
      const sinceDate = url.searchParams.get("since") ?? undefined;
      importSlackExport(path, { channels, sinceDate })
        .then((r) => {
          lastImport = r;
          sendJson(res, 200, r);
        })
        .catch((err) => sendJson(res, 500, { error: "slack import failed", message: (err as Error).message }));
      return;
    }

    // Skills layer (MVP): procedures + execution.
    //   GET /howto?q=...                       -> "how do I do X here?" (resolves a procedure vs the graph)
    //   GET /procedures[?status=proposed]      -> list
    //   GET /procedures/refresh                -> mine procedures from messages now
    //   GET /procedures/act?name=...&status=confirmed|retired|proposed
    if (url.pathname === "/howto") {
      const q = url.searchParams.get("q") ?? "";
      if (q.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?q=" });
        return;
      }
      answerHowTo(q)
        .then((r) => sendJson(res, 200, r))
        .catch((err) => sendJson(res, 500, { error: "howto failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/procedures") {
      const status = url.searchParams.get("status") as ProcedureStatus | null;
      listProcedures(status ?? undefined)
        .then((procedures) => sendJson(res, 200, { procedures }))
        .catch((err) => sendJson(res, 500, { error: "procedures failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/procedures/refresh") {
      runSkillMining()
        .then((proposed) => sendJson(res, 200, { proposed }))
        .catch((err) => sendJson(res, 500, { error: "skill mining failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/procedures/act") {
      const name = url.searchParams.get("name") ?? "";
      const status = (url.searchParams.get("status") ?? "") as ProcedureStatus;
      if (!name || !["proposed", "confirmed", "retired"].includes(status)) {
        sendJson(res, 400, { error: "need ?name=...&status=proposed|confirmed|retired" });
        return;
      }
      setProcedureStatus(name, status)
        .then((ok) => sendJson(res, ok ? 200 : 404, { ok, name, status }))
        .catch((err) => sendJson(res, 500, { error: "procedure act failed", message: (err as Error).message }));
      return;
    }

    // Pattern auditor (read-only proposals for human review).
    //   GET /proposed-patterns[?status=open]        -> list
    //   GET /proposed-patterns/refresh              -> run one audit sweep now
    //   GET /proposed-patterns/act?name=...&status=accepted|dismissed
    if (url.pathname === "/proposed-patterns") {
      const status = url.searchParams.get("status") as ProposedPatternStatus | null;
      listProposedPatterns(status ?? undefined)
        .then((patterns) => sendJson(res, 200, { patterns }))
        .catch((err) => sendJson(res, 500, { error: "proposed-patterns failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/proposed-patterns/refresh") {
      runPatternAudit()
        .then((proposed) => sendJson(res, 200, { proposed }))
        .catch((err) => sendJson(res, 500, { error: "audit failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/proposed-patterns/act") {
      const name = url.searchParams.get("name") ?? "";
      const status = (url.searchParams.get("status") ?? "") as ProposedPatternStatus;
      if (!name || !["open", "accepted", "dismissed"].includes(status)) {
        sendJson(res, 400, { error: "need ?name=...&status=open|accepted|dismissed" });
        return;
      }
      setProposedPatternStatus(name, status)
        .then((ok) => sendJson(res, ok ? 200 : 404, { ok, name, status }))
        .catch((err) => sendJson(res, 500, { error: "audit act failed", message: (err as Error).message }));
      return;
    }

    // GET /communities -> trigger a fresh community-summary sweep and return the count (manual refresh).
    if (url.pathname === "/communities") {
      runCommunitySummaries()
        .then((summarized) => communityCount().then((total) => sendJson(res, 200, { summarized, total })))
        .catch((err) => {
          log.error("community sweep failed", { err });
          sendJson(res, 500, { error: "community sweep failed", message: (err as Error).message });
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

    sendJson(res, 404, {
      error: "not found",
      routes: ["/health", "/metrics", "/graph", "/query?q=", "/ask?q=", "/communities", "/insights"],
    });
  });

  server.listen(config.healthPort, () => {
    log.info("health server listening", { port: config.healthPort });
  });
  return server;
}
