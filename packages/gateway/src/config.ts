/**
 * Gateway (BFF) configuration — deliberately self-contained.
 *
 * The gateway is its own trust boundary: it sits between the browser and the sealed daemon, so it
 * reads its OWN environment rather than importing the daemon's config. The only value shared with
 * the daemon is `controlToken` (LATTICE_CONTROL_TOKEN) — they must match for the gateway to be
 * allowed through the daemon's auth gate.
 */

import { randomBytes } from "node:crypto";

function envStr(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? fallback : raw;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const gatewayConfig = {
  // Where the console + browser talk to. Bind to localhost by default; this is the only port a
  // human ever points a browser at.
  port: envInt("LATTICE_GATEWAY_PORT", 8090),
  bindHost: envStr("LATTICE_GATEWAY_BIND_HOST", "127.0.0.1"),

  // The sealed daemon's control API. Reached server-to-server only (never from the browser).
  daemonUrl: envStr("LATTICE_API_URL", "http://127.0.0.1:8088").replace(/\/+$/, ""),
  // Must equal the daemon's LATTICE_CONTROL_TOKEN. Empty => daemon is unsealed (dev only); we warn.
  controlToken: envStr("LATTICE_CONTROL_TOKEN", ""),

  // Operator login. Single shared admin password establishes a signed session cookie. Empty =>
  // login is impossible (fail closed) and we warn loudly at boot.
  adminPassword: envStr("LATTICE_CONSOLE_PASSWORD", ""),
  // HMAC key for signing session cookies. If unset we generate a per-process random key, which means
  // sessions don't survive a gateway restart — fine for local use, set it to persist sessions.
  sessionSecret: envStr("LATTICE_CONSOLE_SESSION_SECRET", randomBytes(32).toString("hex")),
  sessionTtlMs: envInt("LATTICE_CONSOLE_SESSION_TTL_MS", 12 * 60 * 60_000),

  // Dev convenience: when the console runs under Vite on another origin, allow it to call the
  // gateway with credentials. Empty in production (console is served same-origin from here).
  devOrigin: envStr("LATTICE_CONSOLE_DEV_ORIGIN", ""),

  // Absolute path to the built console (packages/console/dist). Served same-origin if present.
  consoleDist: envStr("LATTICE_CONSOLE_DIST", ""),
} as const;

export type GatewayConfig = typeof gatewayConfig;
