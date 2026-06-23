/**
 * The gateway HTTP server — the single origin the operator's browser talks to.
 *
 * Responsibilities, in order of a request's life:
 *   1. CORS (only for the configured Vite dev origin, with credentials).
 *   2. Auth endpoints: POST /auth/login, POST /auth/logout, GET /auth/session.
 *   3. /api/* -> session-gated, allowlisted proxy to the sealed daemon (token injected here).
 *   4. anything else -> the static console build (SPA fallback to index.html).
 *
 * Secrets live only in this process and the daemon; they never cross to the browser.
 */

import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, resolve, relative } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { gatewayConfig } from "./config.js";
import { forwardToDaemon, isAllowed } from "./proxy.js";
import {
  issueSession,
  verifySession,
  readSessionCookie,
  sessionSetCookie,
  sessionClearCookie,
} from "./sessions.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Constant-time password check (avoids leaking length/prefix via timing). */
function passwordOk(presented: string): boolean {
  const expected = gatewayConfig.adminPassword;
  if (expected === "") return false; // no password configured -> login impossible (fail closed)
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
}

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

function applyCors(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const origin = req.headers.origin;
  if (gatewayConfig.devOrigin && origin === gatewayConfig.devOrigin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
    return true;
  }
  return false;
}

function isAuthed(req: http.IncomingMessage): boolean {
  return verifySession(readSessionCookie(req.headers.cookie));
}

function serveStatic(res: http.ServerResponse, pathname: string): void {
  const root = gatewayConfig.consoleDist;
  if (!root || !existsSync(root)) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><meta charset=utf-8><title>Lattice Console</title>` +
        `<body style="font:14px system-ui;max-width:40rem;margin:4rem auto;color:#ddd;background:#111">` +
        `<h1>Lattice Console — gateway is up</h1>` +
        `<p>The console UI is not built yet. Run the console dev server, or set ` +
        `<code>LATTICE_CONSOLE_DIST</code> to <code>packages/console/dist</code>.</p>` +
        `<p>API is mounted at <code>/api/*</code>; log in via <code>POST /auth/login</code>.</p></body>`,
    );
    return;
  }
  // Resolve within root (separator-safe), fall back to index.html for SPA routes. `relative` catches
  // traversal regardless of / vs \ — string startsWith() does not, since join() yields backslashes
  // on Windows while an env-supplied root may use forward slashes.
  const rootAbs = resolve(root);
  const file = resolve(rootAbs, pathname.replace(/^\/+/, ""));
  const within = file === rootAbs || !relative(rootAbs, file).startsWith("..");
  const serve = within && existsSync(file) && !statSync(file).isDirectory() ? file : join(rootAbs, "index.html");
  res.writeHead(200, { "content-type": MIME[extname(serve)] ?? "application/octet-stream" });
  createReadStream(serve).pipe(res);
}

export function startGateway(): http.Server {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${gatewayConfig.bindHost}:${gatewayConfig.port}`);
    const pathname = url.pathname;

    const corsOrigin = applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(corsOrigin ? 204 : 405);
      res.end();
      return;
    }

    // --- Auth endpoints ---
    if (pathname === "/auth/login" && req.method === "POST") {
      readJsonBody(req).then((body) => {
        if (!passwordOk(String(body?.password ?? ""))) {
          json(res, 401, { error: "invalid credentials" });
          return;
        }
        res.setHeader("set-cookie", sessionSetCookie(issueSession()));
        json(res, 200, { ok: true });
      });
      return;
    }
    if (pathname === "/auth/logout" && req.method === "POST") {
      res.setHeader("set-cookie", sessionClearCookie());
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === "/auth/session" && req.method === "GET") {
      json(res, 200, { authenticated: isAuthed(req) });
      return;
    }

    // --- Daemon proxy: /api/<daemon-path> ---
    if (pathname.startsWith("/api/")) {
      if (!isAuthed(req)) {
        json(res, 401, { error: "not authenticated" });
        return;
      }
      const daemonPath = pathname.slice(4); // strip "/api"
      const method = (req.method ?? "GET").toUpperCase();
      if (!isAllowed(method, daemonPath)) {
        json(res, 403, { error: "route not allowed", method, path: daemonPath });
        return;
      }
      forwardToDaemon(req, res, `${daemonPath}${url.search}`).catch((err) =>
        json(res, 502, { error: "proxy failed", message: (err as Error).message }),
      );
      return;
    }

    // --- Static console (everything else) ---
    serveStatic(res, pathname);
  });

  server.listen(gatewayConfig.port, gatewayConfig.bindHost, () => {
    console.log(
      `[gateway] listening on http://${gatewayConfig.bindHost}:${gatewayConfig.port} ` +
        `-> daemon ${gatewayConfig.daemonUrl}`,
    );
    if (!gatewayConfig.adminPassword)
      console.warn("[gateway] WARNING: LATTICE_CONSOLE_PASSWORD is unset — login is disabled (fail closed).");
    if (!gatewayConfig.controlToken)
      console.warn("[gateway] WARNING: LATTICE_CONTROL_TOKEN is unset — the daemon is UNSEALED (dev only).");
  });
  return server;
}
