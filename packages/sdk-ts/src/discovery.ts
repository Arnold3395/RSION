import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_PORTS } from "@rsion/uhal";

export interface DaemonPidInfo {
  pid: number;
  port: number;
  otlpPort?: number;
  startedAt?: number;
}

export interface DiscoverDaemonOptions {
  baseUrl?: string;
  port?: number;
  rsionHome?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Resolves the `~/.rsion` directory path (honoring explicit override and `RSION_HOME`).
 */
export function resolveRsionHome(
  override?: string,
  env: Record<string, string | undefined> = process.env
): string {
  const explicit = override?.trim();
  if (explicit) return path.resolve(explicit);
  const fromEnv = env["RSION_HOME"]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".rsion");
}

/**
 * Reads `~/.rsion/.auth_token` trimmed, returning `undefined` if missing or unreadable.
 */
export function readAuthToken(
  rsionHome?: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const dir = resolveRsionHome(rsionHome, env);
  const tokenPath = path.join(dir, ".auth_token");
  try {
    const raw = fs.readFileSync(tokenPath, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads `~/.rsion/rsiond.pid` JSON metadata (`{ pid, port, otlpPort, startedAt }`).
 */
export function readDaemonPidInfo(
  rsionHome?: string,
  env: Record<string, string | undefined> = process.env
): DaemonPidInfo | null {
  const dir = resolveRsionHome(rsionHome, env);
  const pidPath = path.join(dir, "rsiond.pid");
  try {
    const raw = fs.readFileSync(pidPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = typeof parsed["pid"] === "number" ? parsed["pid"] : Number(parsed["pid"]);
    const port = typeof parsed["port"] === "number" ? parsed["port"] : Number(parsed["port"]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    const otlpPort =
      typeof parsed["otlpPort"] === "number" && Number.isInteger(parsed["otlpPort"])
        ? parsed["otlpPort"]
        : undefined;
    const startedAt =
      typeof parsed["startedAt"] === "number" ? parsed["startedAt"] : undefined;
    return {
      pid,
      port,
      ...(otlpPort !== undefined ? { otlpPort } : {}),
      ...(startedAt !== undefined ? { startedAt } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Discovers the `rsiond` base URL in priority order:
 *   1. `options.baseUrl`
 *   2. `options.port` -> `http://127.0.0.1:<port>`
 *   3. `env.RSION_DAEMON_URL`
 *   4. `<rsionHome>/rsiond.pid` active port
 *   5. `env.RSION_DAEMON_PORT`
 *   6. Default `http://127.0.0.1:19421`
 */
export function discoverDaemonBaseUrl(options: DiscoverDaemonOptions = {}): string {
  const env = options.env ?? process.env;

  if (options.baseUrl?.trim()) {
    return options.baseUrl.trim().replace(/\/+$/, "");
  }

  if (options.port !== undefined && Number.isInteger(options.port) && options.port > 0) {
    return `http://127.0.0.1:${options.port}`;
  }

  const envUrl = env["RSION_DAEMON_URL"]?.trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, "");
  }

  const pidInfo = readDaemonPidInfo(options.rsionHome, env);
  if (pidInfo) {
    return `http://127.0.0.1:${pidInfo.port}`;
  }

  const envPort = env["RSION_DAEMON_PORT"]?.trim();
  if (envPort && /^\d+$/.test(envPort)) {
    const parsedPort = Number(envPort);
    if (parsedPort > 0 && parsedPort <= 65535) {
      return `http://127.0.0.1:${parsedPort}`;
    }
  }

  return `http://127.0.0.1:${DEFAULT_PORTS.daemon}`;
}
