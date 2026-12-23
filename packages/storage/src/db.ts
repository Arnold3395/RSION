import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runMigrations } from "./migrations.js";

export type DbConnectionRole = "fastpath" | "worker" | "readonly";

export interface OpenDatabaseOptions {
  role?: DbConnectionRole;
  /** Override busy_timeout in ms. For `fastpath`, strictly clamped to <= 20ms per TECH_SPEC §3.1. */
  busyTimeoutMs?: number;
  /** Whether to run schema migrations automatically (default true unless role === "readonly"). */
  runMigrations?: boolean;
}

/**
 * Node 24 `node:sqlite` returns rows with `Object.create(null)` prototype.
 * Always normalize rows to standard plain objects so prototype methods and deep-equal assertions work.
 */
export function plainRow<T>(row: unknown): T | undefined {
  if (row === undefined || row === null) return undefined;
  return Object.assign({}, row) as T;
}

export function plainRows<T>(rows: unknown[]): T[] {
  return rows.map((row) => Object.assign({}, row) as T);
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { errcode?: number; code?: string; message?: string };
  if (rec.errcode === 5 || rec.errcode === 6) return true; // SQLITE_BUSY / SQLITE_LOCKED
  const msg = (rec.message ?? "").toLowerCase();
  return msg.includes("database is locked") || msg.includes("sqlite_busy") || msg.includes("busy");
}

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  const role: DbConnectionRole = options.role ?? "worker";
  const isMemory = dbPath === ":memory:";

  if (!isMemory && role !== "readonly") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    readOnly: role === "readonly"
  });

  if (role === "readonly") {
    const timeout = Math.max(0, options.busyTimeoutMs ?? 200);
    db.exec(`PRAGMA busy_timeout = ${timeout};`);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA query_only = ON;");
    return db;
  }

  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA temp_store = MEMORY;");
  db.exec("PRAGMA cache_size = -16000;");

  if (role === "fastpath") {
    // Hard safety clamp <= 20ms so main HTTP event loop can NEVER stall on SQLITE_BUSY
    const clamped = Math.min(20, Math.max(0, options.busyTimeoutMs ?? 20));
    db.exec(`PRAGMA busy_timeout = ${clamped};`);
  } else {
    const workerTimeout = Math.max(0, options.busyTimeoutMs ?? 3000);
    db.exec(`PRAGMA busy_timeout = ${workerTimeout};`);
  }

  if (options.runMigrations !== false) {
    runMigrations(db);
  }

  return db;
}

export function withTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
  mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"
): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore if already rolled back
    }
    throw err;
  }
}
