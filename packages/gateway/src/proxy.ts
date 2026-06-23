/**
 * The daemon proxy — the only place that talks to the sealed daemon.
 *
 * Every forwarded request is matched against an explicit allowlist (method + path) BEFORE it leaves
 * the gateway: the daemon's surface is large, and the console should only ever reach the slice it
 * needs. The gateway injects the control token here so it never has to exist in the browser.
 */

import type http from "node:http";
import { gatewayConfig } from "./config.js";

/** Routes the console is permitted to reach on the daemon. `path` matches the pathname only. */
interface Allow {
  method: "GET" | "POST";
  path: RegExp;
}

const ALLOWLIST: Allow[] = [
  // Liveness + live graph (the canvas reads these through the gateway now).
  { method: "GET", path: /^\/health$/ },
  { method: "GET", path: /^\/metrics$/ },
  { method: "GET", path: /^\/graph$/ },
  // Retrieval / Q&A.
  { method: "GET", path: /^\/query$/ },
  { method: "GET", path: /^\/ask$/ },
  { method: "GET", path: /^\/howto$/ },
  { method: "GET", path: /^\/communities$/ },
  // Review queues (read + act).
  { method: "GET", path: /^\/insights(\/(refresh|act))?$/ },
  { method: "GET", path: /^\/procedures(\/(refresh|act))?$/ },
  { method: "GET", path: /^\/proposed-patterns(\/(refresh|act))?$/ },
  // Heal review queue + oscillation damper.
  { method: "GET", path: /^\/heal\/(proposals|frozen|stats)$/ },
  { method: "POST", path: /^\/heal\/(proposals\/resolve|unfreeze)$/ },
  // Connectors (senses).
  { method: "GET", path: /^\/connectors(\/slack\/import)?$/ },
  // Control plane (built in Phase 3 — allowlisted now so the gateway is forward-compatible).
  { method: "GET", path: /^\/config$/ },
  { method: "POST", path: /^\/config$/ },
  { method: "POST", path: /^\/bootstrap\/(dryrun|start)$/ },
  { method: "GET", path: /^\/bootstrap$/ },
  { method: "GET", path: /^\/bootstrap\/[\w-]+$/ },
  { method: "POST", path: /^\/bootstrap\/[\w-]+\/cancel$/ },
];

export function isAllowed(method: string, pathname: string): boolean {
  return ALLOWLIST.some((a) => a.method === method && a.path.test(pathname));
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Forward a vetted request to the daemon and stream the response back. The caller has already
 * checked the session and the allowlist; this just adds the token and relays.
 */
export async function forwardToDaemon(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathWithQuery: string,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (gatewayConfig.controlToken) headers["authorization"] = `Bearer ${gatewayConfig.controlToken}`;

  let body: Buffer | undefined;
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    body = await readBody(req);
    headers["content-type"] = req.headers["content-type"] ?? "application/json";
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${gatewayConfig.daemonUrl}${pathWithQuery}`, {
      method,
      headers,
      body: body && body.length ? body : undefined,
    });
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "daemon unreachable", message: (err as Error).message }));
    return;
  }

  const payload = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
  });
  res.end(payload);
}
