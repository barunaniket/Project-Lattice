/**
 * Minimal structured logger.
 *
 * Emits one JSON object per line ({ts, level, component, msg, ...fields}) so the
 * 24x7 daemon's output is machine-parseable for log aggregation, while still being
 * readable in a terminal. Replaces the ad-hoc console.log calls scattered across the
 * original codebase.
 */

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const minLevel: Level = (process.env.LATTICE_LOG_LEVEL as Level) || "info";

function emit(level: Level, component: string, msg: string, fields?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;

  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    component,
    msg,
    ...fields,
  };

  // Errors are serialized to a plain {name, message, stack} shape so they survive JSON.stringify.
  for (const [k, v] of Object.entries(record)) {
    if (v instanceof Error) {
      record[k] = { name: v.name, message: v.message, stack: v.stack };
    }
  }

  const line = JSON.stringify(record);
  if (level === "error" || level === "warn") {
    process.stderr.write(line + "\n");
  } else {
    process.stdout.write(line + "\n");
  }
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(component: string): Logger;
}

export function createLogger(component: string): Logger {
  return {
    debug: (msg, fields) => emit("debug", component, msg, fields),
    info: (msg, fields) => emit("info", component, msg, fields),
    warn: (msg, fields) => emit("warn", component, msg, fields),
    error: (msg, fields) => emit("error", component, msg, fields),
    child: (sub: string) => createLogger(`${component}:${sub}`),
  };
}

export const log = createLogger("lattice");
