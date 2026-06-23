/**
 * Stateless signed sessions for the single-operator console.
 *
 * A session is a short JSON payload ({ exp }) signed with HMAC-SHA256 over the gateway's session
 * secret, carried in an HttpOnly cookie. No server-side store: verification is a constant-time HMAC
 * check plus an expiry check. One admin, one cookie — that's the whole model.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { gatewayConfig } from "./config.js";

const COOKIE_NAME = "lattice_console";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sign(payload: string): string {
  return b64url(createHmac("sha256", gatewayConfig.sessionSecret).update(payload).digest());
}

/** Mint a signed session token valid for sessionTtlMs from now. */
export function issueSession(): string {
  const payload = b64url(Buffer.from(JSON.stringify({ exp: Date.now() + gatewayConfig.sessionTtlMs })));
  return `${payload}.${sign(payload)}`;
}

/** True if the token is well-formed, correctly signed, and not expired. */
export function verifySession(token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const presented = token.slice(dot + 1);
  const expected = sign(payload);
  if (presented.length !== expected.length) return false;
  if (!timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
    return typeof exp === "number" && Date.now() < exp;
  } catch {
    return false;
  }
}

/** Read our cookie out of a raw Cookie header. */
export function readSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE_NAME) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** Set-Cookie value that installs the session (HttpOnly, SameSite=Strict, Path=/). */
export function sessionSetCookie(token: string): string {
  const maxAge = Math.floor(gatewayConfig.sessionTtlMs / 1000);
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

/** Set-Cookie value that clears the session. */
export function sessionClearCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
