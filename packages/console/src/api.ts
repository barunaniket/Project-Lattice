/**
 * Thin client for the gateway. Every call is same-origin (dev: Vite proxies /api + /auth to the
 * gateway; prod: the gateway serves this app). Cookies carry the session, so we always send
 * credentials. A 401 means the session lapsed — callers surface that as "log in again".
 */

export class AuthError extends Error {}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: init?.body ? { "content-type": "application/json" } : undefined,
    ...init,
  });
  if (res.status === 401) throw new AuthError("not authenticated");
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    const msg = typeof body === "object" && body && "message" in body ? (body as any).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body as T;
}

// --- Auth ---
export const getSession = () => req<{ authenticated: boolean }>("/auth/session");
export const login = (password: string) =>
  req<{ ok: boolean }>("/auth/login", { method: "POST", body: JSON.stringify({ password }) });
export const logout = () => req<{ ok: boolean }>("/auth/logout", { method: "POST" });

// --- Health ---
export interface Health {
  status: string;
  loops: { name: string; fresh: boolean; running: boolean; runs: number; errors: number }[];
}
export const getHealth = () => req<Health>("/api/health");

// --- Config ---
export type ConfigTier = "live" | "restart" | "envOnly";
export interface ConfigEntry {
  key: string;
  group: string;
  label: string;
  type: "int" | "float" | "string" | "enum";
  tier: ConfigTier;
  min?: number;
  max?: number;
  options?: string[];
  description: string;
  value: number | string;
  pending: number | string | null;
  requiresRestart: boolean;
  overridden: boolean;
}
export interface ConfigState {
  entries: ConfigEntry[];
  groups: string[];
}
export interface UpdateResult {
  applied: string[];
  pendingRestart: string[];
  errors: { key: string; message: string }[];
  state: ConfigState;
}
export const getConfig = () => req<ConfigState>("/api/config");
export const updateConfig = (patch: Record<string, number | string>) =>
  req<UpdateResult>("/api/config", { method: "POST", body: JSON.stringify(patch) });
export const resetConfig = (key: string) =>
  req<ConfigState>("/api/config/reset", { method: "POST", body: JSON.stringify({ key }) });

// --- Bootstrap ---
export interface BootstrapOptions {
  path: string;
  sourceClass?: string;
  sourceAuthority?: number;
  documentDate?: string;
}
export interface DryRunEstimate {
  path: string;
  docs: number;
  totalChars: number;
  estimatedChunks: number;
  estimatedFlagged: number;
  files: { name: string; chars: number; chunks: number }[];
}
export interface BootstrapProgress {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  path: string;
  totalDocs: number;
  processedDocs: number;
  chunks: number;
  flagged: number;
  docErrors: number;
  currentFile: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}
export const dryRun = (opts: BootstrapOptions) =>
  req<DryRunEstimate>("/api/bootstrap/dryrun", { method: "POST", body: JSON.stringify(opts) });
export const startBootstrap = (opts: BootstrapOptions) =>
  req<BootstrapProgress>("/api/bootstrap/start", { method: "POST", body: JSON.stringify(opts) });
export const getBootstrap = (id: string) => req<BootstrapProgress>(`/api/bootstrap/${id}`);
export const cancelBootstrap = (id: string) =>
  req<BootstrapProgress>(`/api/bootstrap/${id}/cancel`, { method: "POST" });
