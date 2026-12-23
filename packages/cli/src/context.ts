import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RsionClient,
  RsionHttpError,
  readDaemonPidInfo,
  type DaemonPidInfo
} from "@rsion/sdk-ts";
import { RsionStore, getRsionPaths, openDatabase } from "@rsion/storage";
import type { StatusResponse } from "@rsion/uhal";

export interface CliExecutionContext {
  cwd?: string;
  rsionHome?: string;
  env?: Record<string, string | undefined>;
  daemonUrl?: string;
  authToken?: string;
  /** Optional host path overrides (useful for isolated tests without touching real $HOME). */
  piAgentDir?: string;
  claudeSettingsPath?: string;
  codexDir?: string;
  /** Optional custom stdout/stderr writers (defaults to `process.stdout` / `process.stderr`). */
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  /** Optional stdin text for `rsion hook` in tests. */
  stdinText?: string;
}

export interface ResolvedCliContext {
  readonly cwd: string;
  readonly rsionHome: string;
  readonly env: Record<string, string | undefined>;
  readonly daemonUrl?: string;
  readonly authToken?: string;
  readonly piAgentDir?: string;
  readonly claudeSettingsPath?: string;
  readonly codexDir?: string;
  readonly stdinText?: string;
  out(line: string): void;
  err(line: string): void;
  json(data: unknown): void;
}

export function resolveCliContext(
  ctx: CliExecutionContext = {},
  rsionHomeFlag?: string
): ResolvedCliContext {
  const env = ctx.env ?? process.env;
  const homeOverride = rsionHomeFlag ?? ctx.rsionHome ?? env["RSION_HOME"];
  const { home } = getRsionPaths(homeOverride);
  const stdoutFn = ctx.stdout ?? ((s: string) => process.stdout.write(s));
  const stderrFn = ctx.stderr ?? ((s: string) => process.stderr.write(s));

  return {
    cwd: path.resolve(ctx.cwd ?? process.cwd()),
    rsionHome: home,
    env,
    ...(ctx.daemonUrl ? { daemonUrl: ctx.daemonUrl } : {}),
    ...(ctx.authToken ? { authToken: ctx.authToken } : {}),
    ...(ctx.piAgentDir ? { piAgentDir: ctx.piAgentDir } : {}),
    ...(ctx.claudeSettingsPath ? { claudeSettingsPath: ctx.claudeSettingsPath } : {}),
    ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
    ...(ctx.stdinText !== undefined ? { stdinText: ctx.stdinText } : {}),
    out: (line: string) => stdoutFn(`${line}\n`),
    err: (line: string) => stderrFn(`${line}\n`),
    json: (data: unknown) => stdoutFn(`${JSON.stringify(data, null, 2)}\n`)
  };
}

export function createCliClient(ctx: ResolvedCliContext): RsionClient {
  return new RsionClient({
    ...(ctx.daemonUrl ? { baseUrl: ctx.daemonUrl } : {}),
    ...(ctx.authToken ? { authToken: ctx.authToken } : {}),
    rsionHome: ctx.rsionHome,
    env: ctx.env,
    keepAlive: false
  });
}

export interface DaemonProbeResult {
  /** `true` ONLY when `/healthz` AND authenticated `/v1/status` succeed for `ctx.rsionHome`. */
  alive: boolean;
  /** `true` when an unrelated RSION daemon responded on `/healthz` but rejected our token (HTTP 401/403). */
  authMismatch: boolean;
  baseUrl: string;
  pidInfo: DaemonPidInfo | null;
  healthPid?: number;
  status?: StatusResponse;
}

/**
 * Probes whether the daemon reachable for `ctx.rsionHome` is both healthy AND authenticated with
 * this `RSION_HOME`'s `.auth_token`. Prevents multi-`RSION_HOME` collisions where an unrelated
 * `rsiond` on fallback port `19421` returns 200 on `/healthz` but 401 on `/v1/*`.
 */
export async function probeMatchingDaemon(
  ctx: ResolvedCliContext,
  timeoutMs = 400
): Promise<DaemonProbeResult> {
  const pidInfo = readDaemonPidInfo(ctx.rsionHome, ctx.env);
  const client = new RsionClient({
    ...(ctx.daemonUrl ? { baseUrl: ctx.daemonUrl } : {}),
    ...(ctx.authToken ? { authToken: ctx.authToken } : {}),
    rsionHome: ctx.rsionHome,
    env: ctx.env,
    controlTimeoutMs: Math.max(timeoutMs, 2000),
    keepAlive: false
  });
  const baseUrl = client.getBaseUrl();
  try {
    const health = await client.healthz(timeoutMs);
    if (!health.ok) {
      return { alive: false, authMismatch: false, baseUrl, pidInfo };
    }
    try {
      const status = await client.status();
      return {
        alive: true,
        authMismatch: false,
        baseUrl,
        pidInfo,
        healthPid: health.pid,
        status
      };
    } catch (err) {
      if (err instanceof RsionHttpError && (err.statusCode === 401 || err.statusCode === 403)) {
        return {
          alive: false,
          authMismatch: true,
          baseUrl,
          pidInfo,
          healthPid: health.pid
        };
      }
      return {
        alive: false,
        authMismatch: false,
        baseUrl,
        pidInfo,
        healthPid: health.pid
      };
    }
  } finally {
    client.close();
  }
}

/**
 * Resolves the compiled `packages/cli/dist/hook-fast.js` path for `node` hook transport.
 */
export function resolveCliHookFastPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const distCandidate = path.resolve(thisDir, "..", "dist", "hook-fast.js");
  if (fs.existsSync(distCandidate)) return distCandidate;
  return path.resolve(thisDir, "hook-fast.js");
}

/**
 * Resolves the compiled `@rsion/daemon` executable `dist/bin.js` path for `rsion daemon start`.
 */
export function resolveDaemonBinPath(
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const fromEnv = env["RSION_DAEMON_BIN"]?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv);

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "..", "node_modules", "@rsion", "daemon", "dist", "bin.js"),
    path.resolve(thisDir, "..", "..", "daemon", "dist", "bin.js")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Opens a read-only `RsionStore(role: "readonly")` when `rsiond` is stopped (TECH_SPEC §3.1).
 * Always closes the SQLite handle cleanly in `finally` to avoid Windows `EPERM` handle leaks.
 */
export function withReadOnlyStore<T>(
  rsionHome: string,
  fn: (store: RsionStore) => T
): T | null {
  const { dbPath } = getRsionPaths(rsionHome);
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const db = openDatabase(dbPath, { role: "readonly", runMigrations: false });
  const store = new RsionStore(db, rsionHome);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/**
 * Acquires advisory `~/.rsion/rsiond.lock` for offline CLI write commands (`init`, `purge`)
 * when `rsiond` is stopped (TECH_SPEC §3.1).
 */
export function withOfflineWriteLock<T>(rsionHome: string, fn: () => T): T {
  const { home, lockFile } = getRsionPaths(rsionHome);
  fs.mkdirSync(home, { recursive: true });

  // Clean stale lock older than 30s
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs > 30_000) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // absent
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(lockFile, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new Error(`RSION lockfile is busy (${lockFile}); retry once active write completes.`);
    }
    throw err;
  }

  try {
    return fn();
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }
}
