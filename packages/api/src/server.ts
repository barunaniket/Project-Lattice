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
  startRun,
  advanceRun,
  abortRun,
  getRunView,
  listRuns,
  procedureRunCounts,
  ExecutorError,
  type RunStatus,
  runInsightsPass,
  listInsights,
  setInsightStatus,
  type InsightStatus,
  listContradictions,
  resolveContradiction,
  type ContradictionStatus,
  learningStats,
  latestKnowledgeReport,
  listKnowledgeReports,
  generateKnowledgeReport,
  getConfigState,
  updateConfig,
  resetConfig,
  startBootstrap,
  getBootstrap,
  cancelBootstrap,
  listBootstraps,
  dryRunBootstrap,
  type BootstrapOptions,
  listHealProposals,
  resolveHealProposal,
  listFrozenRefs,
  unfreezeRef,
  healStats,
  type HealProposalStatus,
  getHealEvent,
  reconstructTimeline,
  loadDecayStats,
  runDecayStats,
  loadCalibrationCurve,
  conformalThresholdFor,
  runCalibrationUpdate,
  computeImpact,
  predictImpact,
  whatIf,
  listConstraints,
  createConstraint,
  setConstraintEnabled,
  deleteConstraint,
  runConstraintSweep,
  listViolations,
  ensureCardinalityCache,
  type ViolationStatus,
  listOntology,
  proposeOntologyType,
  reviewOntologyType,
  type OntologyKind,
  createCommitment,
  listCommitments,
  resolveCommitment,
  type CommitmentStatus,
  findExperts,
  topSalient,
  salienceSpikes,
  laneCosts,
  revertRateAlert,
  recordSourceRun,
  listSourceHealth,
  resolvePrincipal,
  authConfigured,
  roleRank,
  ensureVisibilityCache,
  maxConfiguredRole,
  listVisibilityRules,
  setVisibilityRule,
  deleteVisibilityRule,
  recordQueryAudit,
  listQueryAudit,
  type Role,
  laneStats,
  laneIntervals,
  laneAlerts,
  judgeProviderStats,
  judgeChainStatus,
  dedupCacheStats,
  entityLinkingStats,
  resolutionStats,
  mentionQueueCounts,
  listMentions,
  actOnDeferredMention,
  healTimings,
  config,
  createLogger,
} from "@lattice/core";
import { importSlackExport } from "./connectors/slack/index.js";
import { importNotionExport } from "./connectors/notion/index.js";
import { importEmailExport } from "./connectors/email/index.js";
import { requiredRoleFor } from "./access-routes.js";
import type { ImportResult } from "./connectors/types.js";

const log = createLogger("health");

// Last connector import result, surfaced at /connectors for the admin console.
let lastImport: ImportResult | null = null;

function isFresh(hb: Heartbeat, now: number): boolean {
  const ref = hb.finishedAt ?? hb.startedAt;
  if (hb.running) return true;
  if (ref === null) return false;
  // Freshness is per-loop: a loop is stale only when overdue vs its OWN cadence (2x interval, with
  // heartbeatStaleMs as the floor). The old flat 5-minute window marked every 1h/6h/24h loop
  // (communities/insights/audit/decay/report) permanently stale, so /health sat at 503 forever.
  const tolerance = Math.max(config.heartbeatStaleMs, 2 * (hb.intervalMs ?? 0));
  return now - ref <= tolerance;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
  });
  res.end(JSON.stringify(body, null, 2));
}

/** Validate a `?at=YYYY-MM-DD` point-in-time param; returns the string if well-formed, else null. */
function parseIsoDate(raw: string | null): string | undefined {
  if (!raw) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw)) ? raw : undefined;
}

/** Read and JSON-parse a request body (empty/invalid -> {}). */
function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

/** Bearer token from the Authorization header, or null. */
function bearerOf(req: http.IncomingMessage): string | null {
  const header = req.headers["authorization"] ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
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

    // ACCESS v1 — principal + default-deny route table. /health stays public (liveness probes).
    // With no LATTICE_TOKENS and no controlToken configured, resolvePrincipal returns an anonymous
    // admin — the legacy fully-open dev behavior, unchanged until a deployment opts in.
    const isPublic = url.pathname === "/health";
    const principal = isPublic ? { name: "public", role: "viewer" as Role } : resolvePrincipal(bearerOf(req));
    if (!principal) {
      sendJson(res, 401, { error: "unauthorized", message: "missing or invalid bearer token" });
      return;
    }
    if (!isPublic) {
      const required = requiredRoleFor(req.method ?? "GET", url.pathname);
      if (required === null) {
        // Default-deny: an endpoint that isn't classified in the route table serves nothing.
        sendJson(res, 403, { error: "forbidden", message: "unknown route (default-deny)" });
        return;
      }
      if (roleRank(principal.role) < roleRank(required)) {
        sendJson(res, 403, { error: "forbidden", message: `requires role '${required}'` });
        return;
      }
    }

    // Identity echo — lets a client (and the query UI) discover its own role.
    if (url.pathname === "/whoami") {
      sendJson(res, 200, { principal: principal.name, role: principal.role, authConfigured: authConfigured() });
      return;
    }
    // Visibility-rule governance (admin): fact-level access by provenance class.
    if (url.pathname === "/access/rules" && req.method === "GET") {
      listVisibilityRules()
        .then((rules) => sendJson(res, 200, { rules }))
        .catch((err) => sendJson(res, 500, { error: "rules read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/access/rules" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const sc = typeof body?.sourceClass === "string" ? body.sourceClass.trim() : "";
          const role = body?.minRole as Role;
          if (body?.action === "delete" && sc) {
            sendJson(res, 200, { ok: await deleteVisibilityRule(sc), sourceClass: sc });
            return;
          }
          if (!sc || !["viewer", "editor", "admin"].includes(role)) {
            sendJson(res, 400, { error: "need {sourceClass, minRole:'viewer'|'editor'|'admin'} or {sourceClass, action:'delete'}" });
            return;
          }
          await setVisibilityRule(sc, role);
          sendJson(res, 200, { ok: true, sourceClass: sc, minRole: role });
        })
        .catch((err) => sendJson(res, 500, { error: "rule write failed", message: (err as Error).message }));
      return;
    }
    // Query audit (admin): who saw what, when.
    if (url.pathname === "/audit") {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
      listQueryAudit(limit)
        .then((audit) => sendJson(res, 200, { audit }))
        .catch((err) => sendJson(res, 500, { error: "audit read failed", message: (err as Error).message }));
      return;
    }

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
      const at = parseIsoDate(url.searchParams.get("at"));
      (async () => {
        const mode: QueryMode = requested === "auto" ? await routeQuery(q) : (requested as QueryMode);
        if (mode === "global") {
          // Community summaries blend all source classes with no per-member provenance — coarse
          // role gate (same rule as answerQuestion's global branch).
          await ensureVisibilityCache();
          if (roleRank(principal.role) < roleRank(maxConfiguredRole())) {
            return { mode, communities: [], restricted: true as const };
          }
          const communities = await retrieveGlobal(q, k);
          return { mode, communities };
        }
        const result = await retrieve(q, k, { at, viewer: principal.role });
        return { mode, at: at ?? null, ...result };
      })()
        .then((result) => {
          void recordQueryAudit({
            principal: principal.name,
            kind: "query",
            q,
            results: "passages" in result ? result.passages.length : (result.communities?.length ?? 0),
          });
          sendJson(res, 200, result);
        })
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
      const explain = url.searchParams.get("explain") === "true";
      const at = parseIsoDate(url.searchParams.get("at"));
      answerQuestion(q, { mode, k, explain, at, viewer: principal.role })
        .then((a) => {
          void recordQueryAudit({ principal: principal.name, kind: "ask", q, results: a.citations.length });
          sendJson(res, 200, a);
        })
        .catch((err) => {
          log.error("answer failed", { err });
          sendJson(res, 500, { error: "answer failed", message: (err as Error).message });
        });
      return;
    }

    // GET /explain/:healEventId -> the full argument trace behind a heal (verdict/confidence/reasoning/
    // alternatives + before/after snapshots). This is the audit log promoted to an *explainable* trace.
    const explainMatch = url.pathname.match(/^\/explain\/([\w-]+)$/);
    if (explainMatch && req.method === "GET") {
      getHealEvent(explainMatch[1])
        .then((event) => {
          void recordQueryAudit({ principal: principal.name, kind: "explain", q: explainMatch[1], results: event ? 1 : 0 });
          sendJson(res, event ? 200 : 404, event ?? { error: "heal event not found", id: explainMatch[1] });
        })
        .catch((err) => sendJson(res, 500, { error: "explain failed", message: (err as Error).message }));
      return;
    }

    // GET /timeline?entity=<id>[&narrate=true] -> the chronological story of an entity's relationships.
    if (url.pathname === "/timeline") {
      const entity = url.searchParams.get("entity") ?? "";
      if (entity.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?entity=" });
        return;
      }
      reconstructTimeline(entity, { narrate: url.searchParams.get("narrate") === "true" })
        .then((t) => sendJson(res, 200, t))
        .catch((err) => sendJson(res, 500, { error: "timeline failed", message: (err as Error).message }));
      return;
    }

    // GET /impact?entity=<id>[&predict=true][&whatif=remove|transfer|change]
    //   default       -> blast radius (dependents, owners, referencing procedures)
    //   &predict=true -> + a forward projection from the derived causal subgraph + decay stats
    //   &whatif=<op>  -> a read-only simulation combining both into a projection (no mutation)
    if (url.pathname === "/impact") {
      const entity = url.searchParams.get("entity") ?? "";
      if (entity.trim() === "") {
        sendJson(res, 400, { error: "missing query param ?entity=" });
        return;
      }
      const whatifOp = url.searchParams.get("whatif");
      const wantPredict = url.searchParams.get("predict") === "true";
      (async () => {
        if (whatifOp) return whatIf(entity, whatifOp as "remove" | "transfer" | "change");
        const impact = await computeImpact(entity);
        return wantPredict ? { ...impact, prediction: await predictImpact(entity) } : impact;
      })()
        .then((r) => sendJson(res, 200, r))
        .catch((err) => sendJson(res, 500, { error: "impact failed", message: (err as Error).message }));
      return;
    }

    // GET /decay -> measured knowledge-decay stats (median fact lifespan per type/source class).
    // GET /decay/refresh -> recompute now.
    if (url.pathname === "/decay") {
      loadDecayStats()
        .then((stats) => sendJson(res, 200, { stats }))
        .catch((err) => sendJson(res, 500, { error: "decay failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/decay/refresh") {
      runDecayStats()
        .then((written) => sendJson(res, 200, { written }))
        .catch((err) => sendJson(res, 500, { error: "decay refresh failed", message: (err as Error).message }));
      return;
    }

    // GET /calibration -> the empirical confidence-calibration curve + the active conformal threshold.
    // GET /calibration/refresh -> ingest new ground-truth outcomes (reverts/settled heals) and rebuild it.
    if (url.pathname === "/calibration") {
      loadCalibrationCurve()
        .then((curve) =>
          sendJson(res, 200, {
            enabled: config.calibrationEnabled,
            minBinSamples: config.calibrationMinBinSamples,
            maxShift: config.calibrationMaxShift,
            conformalThreshold: conformalThresholdFor(),
            curve,
          })
        )
        .catch((err) => sendJson(res, 500, { error: "calibration failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/calibration/refresh") {
      runCalibrationUpdate()
        .then((recorded) => sendJson(res, 200, { recorded, conformalThreshold: conformalThresholdFor() }))
        .catch((err) => sendJson(res, 500, { error: "calibration refresh failed", message: (err as Error).message }));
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

    // Argumentation layer (D5): where does the company disagree with itself?
    //   GET  /contradictions[?status=open|resolved|all]  -> records with both sides' arguments
    //   POST /contradictions/resolve {id, resolution: 'a'|'b'|'coexist', resolvedBy?}
    //        'a'/'b' = that side wins (the loser is retired, audited + reversible); 'coexist' = both
    //        stand and the pair is memoized so the healer never re-judges it.
    if (url.pathname === "/contradictions") {
      const raw = url.searchParams.get("status") ?? "open";
      if (!["open", "resolved", "all"].includes(raw)) {
        sendJson(res, 400, { error: "status must be open|resolved|all" });
        return;
      }
      listContradictions(raw as ContradictionStatus | "all")
        .then((contradictions) => sendJson(res, 200, { contradictions }))
        .catch((err) => sendJson(res, 500, { error: "contradictions failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/contradictions/resolve" && req.method === "POST") {
      readJsonBody(req).then((body) => {
        const id = typeof body.id === "string" ? body.id : "";
        const resolution = body.resolution as "a" | "b" | "coexist";
        if (!id || !["a", "b", "coexist"].includes(resolution)) {
          sendJson(res, 400, { error: "need {id, resolution: 'a'|'b'|'coexist'}" });
          return;
        }
        const resolvedBy = typeof body.resolvedBy === "string" && body.resolvedBy ? body.resolvedBy : "human";
        resolveContradiction(id, resolution, resolvedBy)
          .then((ok) => sendJson(res, ok ? 200 : 404, { ok, id, resolution }))
          .catch((err) => sendJson(res, 500, { error: "resolve failed", message: (err as Error).message }));
      });
      return;
    }

    // Tier-3 identity resolution (Rudolfo §3.4): the human-defer queue + act endpoint.
    //   GET  /resolve/queue[?status=deferred|pending|failed]  -> mentions awaiting a human, with candidate
    //   POST /resolve/act {mentionId, action:'confirm'|'reject', targetId?, actor?}
    //        confirm -> merge the mention's entity into the candidate (same reversible machinery, §3.3
    //        guard still applies); reject -> record distinct (memoized) + resolve the mention to itself.
    if (url.pathname === "/resolve/queue") {
      const raw = url.searchParams.get("status") ?? "deferred";
      if (!["deferred", "pending", "failed", "resolved"].includes(raw)) {
        sendJson(res, 400, { error: "status must be deferred|pending|failed|resolved" });
        return;
      }
      listMentions(raw, 100)
        .then((queue) => sendJson(res, 200, { status: raw, queue }))
        .catch((err) => sendJson(res, 500, { error: "resolve queue failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/resolve/act" && req.method === "POST") {
      readJsonBody(req).then((body) => {
        const mentionId = typeof body.mentionId === "string" ? body.mentionId : "";
        const action = body.action as "confirm" | "reject";
        if (!mentionId || !["confirm", "reject"].includes(action)) {
          sendJson(res, 400, { error: "need {mentionId, action: 'confirm'|'reject', targetId?, actor?}" });
          return;
        }
        const targetId = typeof body.targetId === "string" && body.targetId ? body.targetId : undefined;
        const actor = typeof body.actor === "string" && body.actor ? body.actor : "human";
        actOnDeferredMention(mentionId, action, actor, targetId)
          .then((result) => sendJson(res, result.ok ? 200 : 400, result))
          .catch((err) => sendJson(res, 500, { error: "resolve act failed", message: (err as Error).message }));
      });
      return;
    }

    // Self-improvement visibility (D7): what the learning loops actually learned.
    //   GET /learning -> aliases/keywords/patterns/revert-lessons + revert-rate trend
    if (url.pathname === "/learning") {
      learningStats()
        .then((learning) => sendJson(res, 200, learning))
        .catch((err) => sendJson(res, 500, { error: "learning stats failed", message: (err as Error).message }));
      return;
    }

    // Knowledge-gap reports (D6): the periodic "what should we know that we don't" digest.
    //   GET /report/knowledge            -> the newest report (404 before the first one)
    //   GET /report/knowledge/refresh    -> generate one now
    //   GET /report/knowledge/history    -> recent reports, newest first
    if (url.pathname === "/report/knowledge") {
      latestKnowledgeReport()
        .then((report) =>
          report ? sendJson(res, 200, report) : sendJson(res, 404, { error: "no report generated yet" })
        )
        .catch((err) => sendJson(res, 500, { error: "report failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/report/knowledge/refresh") {
      generateKnowledgeReport()
        .then((report) => sendJson(res, 200, report))
        .catch((err) => sendJson(res, 500, { error: "report refresh failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/report/knowledge/history") {
      listKnowledgeReports()
        .then((reports) => sendJson(res, 200, { reports }))
        .catch((err) => sendJson(res, 500, { error: "report history failed", message: (err as Error).message }));
      return;
    }

    // Connectors (the brain's senses). Configured/triggered from the localhost admin console.
    //   GET /connectors                              -> available connectors + last import
    //   GET /connectors/slack/import?path=<dir>&channels=a,b&since=YYYY-MM-DD  -> ingest a Slack export
    if (url.pathname === "/connectors") {
      sendJson(res, 200, { connectors: [{ id: "slack" }, { id: "notion" }, { id: "email" }], lastImport });
      return;
    }
    // Source health (T5): durable per-source import status — is each source still syncing?
    if (url.pathname === "/sources") {
      listSourceHealth()
        .then((sources) => sendJson(res, 200, { sources }))
        .catch((err) => sendJson(res, 500, { error: "sources read failed", message: (err as Error).message }));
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
        .then(async (r) => {
          lastImport = r;
          await recordSourceRun({
            source: "slack",
            ok: r.errors === 0,
            docs: r.docs,
            errors: r.errors,
            detail: `${r.channels} channels, ${r.messages} messages, ${r.docs} docs`,
          });
          sendJson(res, 200, r);
        })
        .catch(async (err) => {
          await recordSourceRun({ source: "slack", ok: false, detail: (err as Error).message });
          sendJson(res, 500, { error: "slack import failed", message: (err as Error).message });
        });
      return;
    }
    // GET /connectors/notion/import?path=<export dir>[&since=YYYY-MM-DD] — Notion markdown export.
    // GET /connectors/email/import?path=<.eml dir | .mbox>[&since=YYYY-MM-DD] — email archive.
    const connectorImport = url.pathname.match(/^\/connectors\/(notion|email)\/import$/);
    if (connectorImport) {
      const source = connectorImport[1] as "notion" | "email";
      const path = url.searchParams.get("path") ?? "";
      if (!path) {
        sendJson(res, 400, { error: `need ?path=<${source} export path>` });
        return;
      }
      const sinceDate = url.searchParams.get("since") ?? undefined;
      const importer = source === "notion" ? importNotionExport : importEmailExport;
      importer(path, { sinceDate })
        .then(async (r) => {
          lastImport = r;
          await recordSourceRun({
            source,
            ok: r.errors === 0,
            docs: r.docs,
            errors: r.errors,
            detail: `${r.docs} docs imported, ${r.skipped} skipped`,
          });
          sendJson(res, 200, r);
        })
        .catch(async (err) => {
          await recordSourceRun({ source, ok: false, detail: (err as Error).message });
          sendJson(res, 500, { error: `${source} import failed`, message: (err as Error).message });
        });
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

    // Procedure EXECUTOR (the moat): run a confirmed procedure, resolving each step against the live graph.
    //   POST /procedures/run            { name, context?, triggeredBy? } -> start a run; drive to first pause
    //   POST /procedures/run/advance    { runId, input? }               -> advance a paused run one tick
    //   POST /procedures/run/abort      { runId }                       -> abort a run
    //   GET  /procedures/runs[?status=]                                 -> list runs (observability)
    //   GET  /procedures/run/:id                                        -> run detail (audit trail + ask)
    const mapExecErr = (err: unknown): { status: number; body: unknown } => {
      if (err instanceof ExecutorError) {
        const status = err.code === "not_found" ? 404 : err.code === "bad_state" ? 409 : 422;
        return { status, body: { error: err.code, message: err.message } };
      }
      return { status: 500, body: { error: "executor failed", message: (err as Error).message } };
    };
    if (url.pathname === "/procedures/run" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => {
          const name = String(body?.name ?? "");
          if (!name) return sendJson(res, 400, { error: "need { name }" });
          const context = body?.context && typeof body.context === "object" ? body.context : {};
          return startRun(name, context, body?.triggeredBy ? String(body.triggeredBy) : undefined).then((v) =>
            sendJson(res, 200, v)
          );
        })
        .catch((err) => {
          const { status, body } = mapExecErr(err);
          sendJson(res, status, body);
        });
      return;
    }
    if (url.pathname === "/procedures/run/advance" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => {
          const runId = String(body?.runId ?? "");
          if (!runId) return sendJson(res, 400, { error: "need { runId }" });
          return advanceRun(runId, body?.input != null ? String(body.input) : undefined).then((v) =>
            sendJson(res, 200, v)
          );
        })
        .catch((err) => {
          const { status, body } = mapExecErr(err);
          sendJson(res, status, body);
        });
      return;
    }
    if (url.pathname === "/procedures/run/abort" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => {
          const runId = String(body?.runId ?? "");
          if (!runId) return sendJson(res, 400, { error: "need { runId }" });
          return abortRun(runId).then((v) => sendJson(res, 200, v));
        })
        .catch((err) => {
          const { status, body } = mapExecErr(err);
          sendJson(res, status, body);
        });
      return;
    }
    if (url.pathname === "/procedures/runs" && req.method === "GET") {
      const status = url.searchParams.get("status") as RunStatus | null;
      listRuns(status ?? undefined)
        .then((runs) => sendJson(res, 200, { runs }))
        .catch((err) => sendJson(res, 500, { error: "runs failed", message: (err as Error).message }));
      return;
    }
    const runMatch = url.pathname.match(/^\/procedures\/run\/(run_[A-Za-z0-9-]+)$/);
    if (runMatch && req.method === "GET") {
      getRunView(runMatch[1])
        .then((v) => (v ? sendJson(res, 200, v) : sendJson(res, 404, { error: "not_found", runId: runMatch[1] })))
        .catch((err) => sendJson(res, 500, { error: "run view failed", message: (err as Error).message }));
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

    // Expertise finding (D2) — "who knows most about X", ranked from the bitemporal fact record.
    //   GET /expertise?entity=<id or label>[&k=5]
    if (url.pathname === "/expertise") {
      const entity = url.searchParams.get("entity") ?? "";
      if (entity.trim() === "") {
        sendJson(res, 400, { error: "missing ?entity= (an entity id or label)" });
        return;
      }
      const k = Math.max(1, Math.min(20, Number(url.searchParams.get("k") ?? 5) || 5));
      findExperts(entity, k)
        .then((view) => sendJson(res, view.entity === null ? 404 : 200, view))
        .catch((err) => sendJson(res, 500, { error: "expertise failed", message: (err as Error).message }));
      return;
    }

    // Operator alerting (T5): one endpoint that says "what is wrong right now".
    //   GET /alerts -> { alerts: [lane outages, stalled loops, revert-rate spike, cost burn], costs }
    if (url.pathname === "/alerts") {
      const staleLoops = heartbeats
        .filter((hb) => !isFresh(hb, now))
        .map((hb) => ({
          kind: "loop_stalled" as const,
          severity: "critical" as const,
          message: `loop "${hb.name}" is overdue (last finished ${hb.finishedAt ? new Date(hb.finishedAt).toISOString() : "never"})`,
        }));
      const costs = laneCosts();
      const costAlerts =
        config.costAlertUsdPerDay > 0 && costs.projectedUsdPerDay > config.costAlertUsdPerDay
          ? [
              {
                kind: "cost_burn" as const,
                severity: "warning" as const,
                message: `projected LLM spend $${costs.projectedUsdPerDay}/day exceeds the $${config.costAlertUsdPerDay}/day alert threshold`,
              },
            ]
          : [];
      learningStats()
        .then((L) => {
          const quality = revertRateAlert(L.revertRate.last7d, L.revertRate.prior7d, config.revertAlertRate);
          const chain = judgeChainStatus();
          const chainAlerts = chain.degraded
            ? [
                {
                  kind: "judge_degraded" as const,
                  severity: "warning" as const,
                  message: `judge chain degraded: primary '${chain.primary}' unavailable — serving from fallback '${chain.servingFrom}'`,
                },
              ]
            : [];
          const alerts = [
            ...laneAlerts().map((a) => ({ kind: "lane_down" as const, ...a })),
            ...chainAlerts,
            ...staleLoops,
            ...(quality ? [quality] : []),
            ...costAlerts,
          ];
          sendJson(res, 200, { alerts, costs });
        })
        .catch((err) => sendJson(res, 500, { error: "alerts failed", message: (err as Error).message }));
      return;
    }

    // Dynamic salience — "what is the company focused on right now" (in-memory attention signal).
    //   GET /salience[?n=50]     -> top-n salient entities (normalized 0..1)
    //   GET /salience/spikes     -> entities whose salience jumped in the last window
    if (url.pathname === "/salience") {
      const n = Math.max(1, Math.min(200, Number(url.searchParams.get("n") ?? 50) || 50));
      sendJson(res, 200, { entities: topSalient(n) });
      return;
    }
    if (url.pathname === "/salience/spikes") {
      sendJson(res, 200, { spikes: salienceSpikes() });
      return;
    }

    // Commitments (agent-memory step 4) — durable timed follow-ups.
    //   GET  /commitments[?status=open|pending|due|done|cancelled]  (default open = pending + due)
    //   POST /commitments        -> { description, dueAt } (epoch ms | ISO | '+3d'/'+2h'/'+30m')
    //   POST /commitments/act    -> { id, action:'done'|'cancel' }
    if (url.pathname === "/commitments" && req.method === "GET") {
      const raw = url.searchParams.get("status") ?? "open";
      if (!["open", "pending", "due", "done", "cancelled"].includes(raw)) {
        sendJson(res, 400, { error: "status must be open|pending|due|done|cancelled" });
        return;
      }
      listCommitments(raw as CommitmentStatus | "open")
        .then((commitments) => sendJson(res, 200, { commitments }))
        .catch((err) => sendJson(res, 500, { error: "commitments read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/commitments" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => createCommitment({ description: body?.description ?? "", dueAt: body?.dueAt }))
        .then((result) => sendJson(res, result.ok ? 200 : 400, result))
        .catch((err) => sendJson(res, 500, { error: "commitment create failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/commitments/act" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const id = typeof body?.id === "string" ? body.id : "";
          const action = body?.action as string;
          if (!id || !["done", "cancel"].includes(action)) {
            sendJson(res, 400, { error: "need {id, action:'done'|'cancel'}" });
            return;
          }
          const ok = await resolveCommitment(id, action as "done" | "cancel");
          sendJson(res, ok ? 200 : 404, { ok, id, action });
        })
        .catch((err) => sendJson(res, 500, { error: "commitment act failed", message: (err as Error).message }));
      return;
    }

    // Ontology learning (§2.1) — core + periphery type system with a propose/approve queue.
    //   GET  /ontology            -> { core, periphery, proposals, dismissed }
    //   POST /ontology/propose    -> { kind:'node'|'edge', name, rationale? }
    //   POST /ontology/review     -> { kind, name, action:'approve'|'dismiss' } (approve goes live now)
    if (url.pathname === "/ontology" && req.method === "GET") {
      listOntology()
        .then((view) => sendJson(res, 200, view))
        .catch((err) => sendJson(res, 500, { error: "ontology read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/ontology/propose" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const kind = body?.kind as OntologyKind;
          if ((kind !== "node" && kind !== "edge") || typeof body?.name !== "string") {
            sendJson(res, 400, { error: "need {kind:'node'|'edge', name, rationale?}" });
            return;
          }
          const result = await proposeOntologyType({ kind, name: body.name, rationale: body?.rationale });
          sendJson(res, result.ok ? 200 : 400, result);
        })
        .catch((err) => sendJson(res, 500, { error: "ontology propose failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/ontology/review" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const kind = body?.kind as OntologyKind;
          const action = body?.action as string;
          if ((kind !== "node" && kind !== "edge") || typeof body?.name !== "string" || !["approve", "dismiss"].includes(action)) {
            sendJson(res, 400, { error: "need {kind:'node'|'edge', name, action:'approve'|'dismiss'}" });
            return;
          }
          const ok = await reviewOntologyType(kind, body.name, action as "approve" | "dismiss");
          sendJson(res, ok ? 200 : 404, { ok, kind, name: body.name, action });
        })
        .catch((err) => sendJson(res, 500, { error: "ontology review failed", message: (err as Error).message }));
      return;
    }

    // Formal integrity constraints (§2.5) — declarative business rules, report-only.
    //   GET  /constraints                     -> rule definitions (both stores) for the governance view
    //   POST /constraints                     -> create/update a rule {name, rule:{kind,...}, severity?, enabled?}
    //   POST /constraints/act                 -> {name, action:'enable'|'disable'|'delete'}
    //   GET  /constraints/violations[?status=open|resolved|all]
    //   GET  /constraints/refresh             -> run one sweep now
    if (url.pathname === "/constraints" && req.method === "GET") {
      Promise.all([listConstraints(), ensureCardinalityCache(), listViolations("open", 1)])
        .then(([constraints, cardinality, open]) =>
          sendJson(res, 200, { constraints, cardinality, hasOpenViolations: open.length > 0 })
        )
        .catch((err) => sendJson(res, 500, { error: "constraints read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/constraints" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => createConstraint(body ?? {}))
        .then((result) => sendJson(res, result.ok ? 200 : 400, result))
        .catch((err) => sendJson(res, 500, { error: "constraint create failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/constraints/act" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const name = typeof body?.name === "string" ? body.name : "";
          const action = body?.action as string;
          if (!name || !["enable", "disable", "delete"].includes(action)) {
            sendJson(res, 400, { error: "need {name, action:'enable'|'disable'|'delete'}" });
            return;
          }
          const ok =
            action === "delete" ? await deleteConstraint(name) : await setConstraintEnabled(name, action === "enable");
          sendJson(res, ok ? 200 : 404, { ok, name, action });
        })
        .catch((err) => sendJson(res, 500, { error: "constraint act failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/constraints/violations") {
      const raw = url.searchParams.get("status") ?? "open";
      const status = raw === "all" ? undefined : (raw as ViolationStatus);
      if (raw !== "all" && raw !== "open" && raw !== "resolved") {
        sendJson(res, 400, { error: "status must be open|resolved|all" });
        return;
      }
      listViolations(status)
        .then((violations) => sendJson(res, 200, { violations }))
        .catch((err) => sendJson(res, 500, { error: "violations read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/constraints/refresh") {
      runConstraintSweep()
        .then((open) => sendJson(res, 200, { open }))
        .catch((err) => sendJson(res, 500, { error: "constraint sweep failed", message: (err as Error).message }));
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

    // Control-plane config (the console's settings screen).
    //   GET  /config           -> full tunables state (current values, pending, tiers)
    //   POST /config           -> apply a {key: value} patch (live knobs hot-reload; restart knobs pend)
    //   POST /config/reset      -> { key } reverts one knob to its env/default base
    if (url.pathname === "/config" && req.method === "GET") {
      getConfigState()
        .then((state) => sendJson(res, 200, state))
        .catch((err) => sendJson(res, 500, { error: "config read failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/config" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => updateConfig(body && typeof body === "object" ? body : {}))
        .then((result) => sendJson(res, result.errors.length ? 207 : 200, result))
        .catch((err) => sendJson(res, 500, { error: "config update failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/config/reset" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => {
          const key = String(body?.key ?? "");
          if (!key) {
            sendJson(res, 400, { error: "need { key }" });
            return;
          }
          return resetConfig(key).then((state) => sendJson(res, 200, state));
        })
        .catch((err) => sendJson(res, 500, { error: "config reset failed", message: (err as Error).message }));
      return;
    }

    // Bootstrap control plane (the console's "run a bootstrap" screen).
    //   POST /bootstrap/dryrun    { path, sourceClass?, sourceAuthority?, documentDate? } -> estimate
    //   POST /bootstrap/start     (same body)                                              -> initial progress
    //   GET  /bootstrap                                                                    -> recent jobs
    //   GET  /bootstrap/:id                                                                -> progress
    //   POST /bootstrap/:id/cancel                                                         -> progress
    if (url.pathname === "/bootstrap/dryrun" && req.method === "POST") {
      readJsonBody(req)
        .then((body) => {
          const opts = body as BootstrapOptions;
          if (!opts?.path) {
            sendJson(res, 400, { error: "need { path }" });
            return;
          }
          try {
            sendJson(res, 200, dryRunBootstrap(opts));
          } catch (err) {
            sendJson(res, 400, { error: "dry-run failed", message: (err as Error).message });
          }
        })
        .catch((err) => sendJson(res, 500, { error: "dry-run failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/bootstrap/start" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const opts = body as BootstrapOptions;
          if (!opts?.path) {
            sendJson(res, 400, { error: "need { path }" });
            return;
          }
          try {
            sendJson(res, 200, await startBootstrap(opts));
          } catch (err) {
            const msg = (err as Error).message;
            // "already running" -> 409 conflict; bad path / Qdrant down -> 400.
            sendJson(res, /already running/.test(msg) ? 409 : 400, { error: "start failed", message: msg });
          }
        })
        .catch((err) => sendJson(res, 500, { error: "start failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/bootstrap" && req.method === "GET") {
      sendJson(res, 200, { jobs: listBootstraps() });
      return;
    }
    const cancelMatch = url.pathname.match(/^\/bootstrap\/([\w-]+)\/cancel$/);
    if (cancelMatch && req.method === "POST") {
      const job = cancelBootstrap(cancelMatch[1]);
      sendJson(res, job ? 200 : 404, job ?? { error: "job not found" });
      return;
    }
    const jobMatch = url.pathname.match(/^\/bootstrap\/([\w-]+)$/);
    if (jobMatch && req.method === "GET") {
      const job = getBootstrap(jobMatch[1]);
      sendJson(res, job ? 200 : 404, job ?? { error: "job not found" });
      return;
    }

    // Heal review queue (low-confidence merges a human should confirm) + flapping-ref damper.
    //   GET  /heal/proposals[?status=open|accepted|dismissed]   -> list
    //   POST /heal/proposals/resolve  { id, accept }            -> accept (merge) or dismiss
    //   GET  /heal/frozen                                       -> refs frozen by the oscillation damper
    //   POST /heal/unfreeze  { ref }                            -> clear a frozen ref after review
    if (url.pathname === "/heal/stats" && req.method === "GET") {
      healStats()
        .then((stats) => sendJson(res, 200, stats))
        .catch((err) => sendJson(res, 500, { error: "heal stats failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/heal/proposals" && req.method === "GET") {
      const status = url.searchParams.get("status") as HealProposalStatus | null;
      listHealProposals(status ?? undefined)
        .then((proposals) => sendJson(res, 200, { proposals }))
        .catch((err) => sendJson(res, 500, { error: "proposals failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/heal/proposals/resolve" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const id = String(body?.id ?? "");
          if (!id) {
            sendJson(res, 400, { error: "need { id, accept }" });
            return;
          }
          const ok = await resolveHealProposal(id, body?.accept === true);
          sendJson(res, ok ? 200 : 404, { ok, id, accepted: body?.accept === true });
        })
        .catch((err) => sendJson(res, 500, { error: "resolve failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/heal/frozen" && req.method === "GET") {
      listFrozenRefs()
        .then((refs) => sendJson(res, 200, { frozen: [...refs] }))
        .catch((err) => sendJson(res, 500, { error: "frozen list failed", message: (err as Error).message }));
      return;
    }
    if (url.pathname === "/heal/unfreeze" && req.method === "POST") {
      readJsonBody(req)
        .then(async (body) => {
          const ref = String(body?.ref ?? "");
          if (!ref) {
            sendJson(res, 400, { error: "need { ref }" });
            return;
          }
          const ok = await unfreezeRef(ref);
          sendJson(res, ok ? 200 : 404, { ok, ref });
        })
        .catch((err) => sendJson(res, 500, { error: "unfreeze failed", message: (err as Error).message }));
      return;
    }

    if (req.url === "/health") {
      const checks = heartbeats.map((hb) => ({ ...hb, fresh: isFresh(hb, now) }));
      const loopsFresh = checks.length > 0 && checks.every((c) => c.fresh);
      // A failing LLM lane (esp. the judge) doesn't fail liveness — the daemon is up — but it DOES mean
      // the brain has quietly stopped healing. Surface it so the freeze isn't silent. Liveness (HTTP
      // status) still tracks loop freshness; lane outages mark the body "degraded" without paging a blip.
      const alerts = laneAlerts();
      const status = !loopsFresh ? "degraded" : alerts.length > 0 ? "degraded" : "ok";
      sendJson(res, loopsFresh ? 200 : 503, { status, now, loops: checks, alerts });
      return;
    }

    if (req.url === "/metrics") {
      // Fold each lane's configured throttle spacing in next to its measured stats, so the dashboard
      // can show "judge paced at Xms, actually waited Yms" — the per-lane-throttle feedback loop.
      const stats = laneStats();
      const intervals = laneIntervals();
      const lanes: Record<string, Record<string, unknown>> = Object.fromEntries(
        (Object.keys(stats) as Array<keyof typeof stats>).map((k) => [k, { ...stats[k], intervalMs: intervals[k] }])
      );
      // Per-provider judge failover breakdown under lanes.judge (calls/429/latency per provider — a single
      // provider shows one entry named "default"; multi-provider shows which is serving vs rate-limited).
      lanes.judge.providers = judgeProviderStats();
      // Process memory (rss/heap, MB) so the soak driver + an ops dashboard can watch growth over time —
      // a leak in the heal-code (memo maps, controller state) shows up here as a climbing RSS.
      const mu = process.memoryUsage();
      const memory = {
        rssMb: +(mu.rss / 1048576).toFixed(1),
        heapUsedMb: +(mu.heapUsed / 1048576).toFixed(1),
        heapTotalMb: +(mu.heapTotal / 1048576).toFixed(1),
        externalMb: +(mu.external / 1048576).toFixed(1),
      };
      const alerts: unknown[] = [...laneAlerts()]; // ongoing lane outages (judge down => brain silently not healing)
      // Judge failover chain degraded (primary down / serving from a fallback) — distinct from a full
      // judge-lane outage; only fires with >1 configured provider.
      const chain = judgeChainStatus();
      if (chain.degraded) {
        alerts.push({
          lane: "judge",
          severity: "warning",
          message: `judge chain degraded: primary '${chain.primary}' unavailable — serving from fallback '${chain.servingFrom}'`,
        });
      }
      // Dedup active-node cache: size + estimated bytes + warm state, so the soak can confirm the
      // scope-before-load win (the per-cycle embedding haul moved from Memgraph into this cache).
      const dedupCache = dedupCacheStats();
      // Entity-linking directory: size + full-list vs top-k selections, so the reference-list
      // slimming is observable (topKServed > 0 means the graph outgrew full-list mode).
      const entityLinking = entityLinkingStats();
      // Entity-resolution audit counters: remaps / ambiguities / anchor conflicts since process start,
      // so the identity spine (:ResolveEvent) is observable (conflicts > 0 ⇒ two entities claim one anchor).
      const resolution = resolutionStats();
      // Estimated token volume + spend per lane (T5 cost tracking; rates are opt-in env knobs).
      const costs = laneCosts();
      // Per-healer wall-clock (ms) of the last cycle — attributes where cycle time goes (the
      // scope-before-load work targets integrity / reasoner / dedup specifically).
      const healMs = healTimings();
      // Procedure-run + Tier-2 mention-queue counts are quick DB counts; fold them in but never let them
      // break /metrics (the mentions block shows the async resolve queue depth: pending/deferred/failed).
      Promise.all([procedureRunCounts(), mentionQueueCounts()])
        .then(([procedureRuns, mentions]) =>
          sendJson(res, 200, { now, loops: heartbeats, lanes, memory, alerts, costs, dedupCache, entityLinking, resolution, mentions, healMs, procedureRuns })
        )
        .catch(() => sendJson(res, 200, { now, loops: heartbeats, lanes, memory, alerts, costs, dedupCache, entityLinking, resolution, healMs }));
      return;
    }

    if (url.pathname === "/graph") {
      const at = parseIsoDate(url.searchParams.get("at"));
      getGraphView(25, at ?? null)
        .then((view) => sendJson(res, 200, { ...view, at: at ?? null }))
        .catch((err) => {
          log.error("graph view failed", { err });
          sendJson(res, 500, { error: "graph view failed", message: (err as Error).message });
        });
      return;
    }

    sendJson(res, 404, {
      error: "not found",
      routes: [
        "/health", "/metrics", "/graph", "/query?q=", "/ask?q=", "/communities", "/insights", "/config",
        "/howto?q=", "/procedures", "POST /procedures/run", "POST /procedures/run/advance", "/procedures/runs", "/procedures/run/:id",
      ],
    });
  });

  server.listen(config.healthPort, config.apiBindHost, () => {
    log.info("control API listening", {
      host: config.apiBindHost,
      port: config.healthPort,
      sealed: config.controlToken !== "",
    });
  });
  return server;
}
