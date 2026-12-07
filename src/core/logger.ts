/**
 * Structured logger. Writes to the console and, when a database is attached,
 * to the `events` table that backs the dashboard's activity feed.
 */

import type { Db } from "../storage/db";
import type { Clock } from "./clock";

export type LogLevel = "debug" | "info" | "warn" | "error";

const ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEvent {
  t: number;
  level: LogLevel;
  scope: string;
  msg: string;
  data?: unknown;
}

export type LogListener = (event: LogEvent) => void;

export class Logger {
  private db: Db | null = null;
  private listeners: LogListener[] = [];

  constructor(
    private clock: Clock,
    private minLevel: LogLevel = "info",
    private silent = false
  ) {}

  attachDb(db: Db): void {
    this.db = db;
  }

  onEvent(listener: LogListener): void {
    this.listeners.push(listener);
  }

  scope(scope: string): ScopedLogger {
    return new ScopedLogger(this, scope);
  }

  write(level: LogLevel, scope: string, msg: string, data?: unknown): void {
    if (ORDER[level] < ORDER[this.minLevel]) return;
    const event: LogEvent = { t: this.clock.now(), level, scope, msg, data };

    if (!this.silent) {
      const line = `${new Date(event.t).toISOString()} ${level
        .toUpperCase()
        .padEnd(5)} [${scope}] ${msg}`;
      const extra = data === undefined ? "" : ` ${safeJson(data)}`;
      if (level === "error") console.error(line + extra);
      else if (level === "warn") console.warn(line + extra);
      else console.log(line + extra);
    }

    // Debug noise stays out of the database.
    if (this.db && level !== "debug") {
      try {
        this.db
          .query(
            "INSERT INTO events (t, level, scope, msg, data) VALUES (?, ?, ?, ?, ?)"
          )
          .run(
            event.t,
            level,
            scope,
            msg,
            data === undefined ? null : safeJson(data)
          );
      } catch {
        // Logging must never take the engine down.
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore listener failures
      }
    }
  }
}

export class ScopedLogger {
  constructor(
    private root: Logger,
    private name: string
  ) {}

  debug(msg: string, data?: unknown): void {
    this.root.write("debug", this.name, msg, data);
  }
  info(msg: string, data?: unknown): void {
    this.root.write("info", this.name, msg, data);
  }
  warn(msg: string, data?: unknown): void {
    this.root.write("warn", this.name, msg, data);
  }
  error(msg: string, data?: unknown): void {
    this.root.write("error", this.name, msg, data);
  }
}

function safeJson(value: unknown): string {
  try {
    if (value instanceof Error) {
      return JSON.stringify({ error: value.message });
    }
    return JSON.stringify(value);
  } catch {
    return '"<unserializable>"';
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
