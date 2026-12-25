#!/usr/bin/env node
/**
 * Zero-dependency fast hook shim (`rsion-hook`, TECH_SPEC §12).
 * Imports ONLY Node built-ins so hook cold-start overhead stays minimal.
 * Always fails open with `{}` and exit code `0` (NEVER exit code 2!).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = 19421;
const DEFAULT_TIMEOUT_MS = 45;
const SPAWN_LOCK_TTL_MS = 5_000;

const EVENT_TIMEOUT_TIERS_MS: Readonly<Record<string, number>> = {
  PreToolUse: 45,
  SessionStart: 150,
  UserPromptSubmit: 150,
  PreCompact: 150,
  PostCompact: 150,
  PostToolUse: 100,
  PostToolUseFailure: 100,
  Stop: 100,
  SubagentStop: 100,
  SessionEnd: 100
};

export interface CliHookFastOptions {
  host: "claude" | "codex";
  event: string;
  stdinText: string;
  rsionHome?: string;
  port?: number;
  authToken?: string;
  timeoutMs?: number;
  daemonBinPath?: string;
  /** Disable detached daemon auto-spawn on `ECONNREFUSED` when `false`. */
  autoSpawn?: boolean;
  env?: Record<string, string | undefined>;
}

export interface CliHookFastResult {
  stdout: string;
  exitCode: 0;
  failOpen: boolean;
  spawnAttempted: boolean;
}

function getRsionHome(
  override?: string,
  env: Record<string, string | undefined> = process.env
): string {
  if (override?.trim()) return path.resolve(override.trim());
  const fromEnv = env["RSION_HOME"]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".rsion");
}

function discoverPort(
  rsionHome: string,
  explicitPort?: number,
  env: Record<string, string | undefined> = process.env
): number {
  if (explicitPort && Number.isInteger(explicitPort) && explicitPort > 0) {
    return explicitPort;
  }
  try {
    const raw = fs.readFileSync(path.join(rsionHome, "rsiond.pid"), "utf8");
    const parsed = JSON.parse(raw) as { port?: unknown };
    if (typeof parsed.port === "number" && parsed.port > 0 && parsed.port <= 65535) {
      return parsed.port;
    }
  } catch {
    // ignore missing/corrupt pid file
  }
  const envPort = env["RSION_DAEMON_PORT"]?.trim();
  if (envPort && /^\d+$/.test(envPort)) {
    const n = Number(envPort);
    if (n > 0 && n <= 65535) return n;
  }
  return DEFAULT_PORT;
}

function loadToken(rsionHome: string, explicitToken?: string): string | undefined {
  if (explicitToken?.trim()) return explicitToken.trim();
  try {
    const raw = fs.readFileSync(path.join(rsionHome, ".auth_token"), "utf8").trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function resolveDefaultDaemonBin(
  explicit?: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const fromArg = explicit?.trim();
  if (fromArg && fs.existsSync(fromArg)) return fromArg;
  const fromEnv = env["RSION_DAEMON_BIN"]?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "..", "node_modules", "@rsion", "daemon", "dist", "bin.js"),
    path.resolve(thisDir, "..", "..", "daemon", "dist", "bin.js")
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function isEnvTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveEventTimeoutMs(
  event: string,
  explicitTimeoutMs?: number,
  env: Record<string, string | undefined> = process.env
): number {
  if (explicitTimeoutMs !== undefined && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const envTimeout = env["RSION_HOOK_TIMEOUT_MS"]?.trim();
  if (envTimeout && /^\d+$/.test(envTimeout)) {
    const n = Number(envTimeout);
    if (n > 0 && n <= 30_000) return n;
  }
  return EVENT_TIMEOUT_TIERS_MS[event] ?? DEFAULT_TIMEOUT_MS;
}

function tryDebouncedSpawn(
  rsionHome: string,
  daemonBinPath?: string,
  env: Record<string, string | undefined> = process.env,
  options?: { autoSpawn?: boolean; port?: number; explicitPort?: number }
): boolean {
  if (options?.autoSpawn === false || isEnvTruthy(env["RSION_NO_AUTO_SPAWN"])) {
    return false;
  }
  if (options?.port !== undefined && options.port <= 1024) {
    return false;
  }
  const envPortRaw = env["RSION_DAEMON_PORT"]?.trim();
  if (envPortRaw && /^\d+$/.test(envPortRaw) && Number(envPortRaw) <= 1024) {
    return false;
  }

  const bin = resolveDefaultDaemonBin(daemonBinPath, env);
  if (!bin) return false;

  const lockPath = path.join(rsionHome, "rsiond.spawn.lock");
  const now = Date.now();
  try {
    const stat = fs.statSync(lockPath);
    if (now - stat.mtimeMs < SPAWN_LOCK_TTL_MS) {
      return false;
    }
  } catch {
    // no existing spawn lock
  }

  try {
    fs.mkdirSync(rsionHome, { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: now }), "utf8");
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
      RSION_HOME: rsionHome
    };
    if (
      options?.explicitPort !== undefined &&
      Number.isInteger(options.explicitPort) &&
      options.explicitPort > 1024 &&
      options.explicitPort <= 65535 &&
      !childEnv["RSION_DAEMON_PORT"]
    ) {
      childEnv["RSION_DAEMON_PORT"] = String(options.explicitPort);
    }
    const child = spawn(process.execPath, [bin], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function runCliHookFast(options: CliHookFastOptions): Promise<CliHookFastResult> {
  const env = options.env ?? process.env;
  const rsionHome = getRsionHome(options.rsionHome, env);
  const port = discoverPort(rsionHome, options.port, env);
  const token = loadToken(rsionHome, options.authToken);
  const timeoutMs = resolveEventTimeoutMs(options.event, options.timeoutMs, env);
  const bodyBuf = Buffer.from(options.stdinText.trim() ? options.stdinText : "{}", "utf8");
  const reqPath = `/v1/hooks/${encodeURIComponent(options.host)}/${encodeURIComponent(options.event)}`;

  const headers: Record<string, string | number> = {
    "Content-Type": "application/json",
    "Content-Length": bodyBuf.byteLength,
    Accept: "application/json"
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  return new Promise<CliHookFastResult>((resolve) => {
    let settled = false;
    const finish = (result: CliHookFastResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            finish({ stdout: text || "{}", exitCode: 0, failOpen: false, spawnAttempted: false });
          } else {
            finish({ stdout: "{}", exitCode: 0, failOpen: true, spawnAttempted: false });
          }
        });
        res.on("error", () => {
          finish({ stdout: "{}", exitCode: 0, failOpen: true, spawnAttempted: false });
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ stdout: "{}", exitCode: 0, failOpen: true, spawnAttempted: false });
    }, timeoutMs);
    timer.unref();

    req.on("error", (err: NodeJS.ErrnoException) => {
      let spawnAttempted = false;
      if (err?.code === "ECONNREFUSED") {
        spawnAttempted = tryDebouncedSpawn(rsionHome, options.daemonBinPath, env, {
          ...(options.autoSpawn !== undefined ? { autoSpawn: options.autoSpawn } : {}),
          port,
          ...(options.port !== undefined ? { explicitPort: options.port } : {})
        });
      }
      finish({ stdout: "{}", exitCode: 0, failOpen: true, spawnAttempted });
    });

    req.end(bodyBuf);
  });
}

async function runFromStdinCli(): Promise<void> {
  const hostArg = process.argv[2];
  const eventArg = process.argv[3];
  const host: "claude" | "codex" = hostArg === "codex" ? "codex" : "claude";
  const event = eventArg || "SessionStart";

  let stdinText = "";
  try {
    stdinText = await new Promise<string>((resolve) => {
      if (process.stdin.isTTY) {
        resolve("{}");
        return;
      }
      const chunks: Buffer[] = [];
      const guard = setTimeout(() => resolve(Buffer.concat(chunks).toString("utf8")), 100);
      guard.unref();
      process.stdin.on("data", (c: Buffer | string) => {
        chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
      });
      process.stdin.on("end", () => {
        clearTimeout(guard);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      process.stdin.on("error", () => {
        clearTimeout(guard);
        resolve("{}");
      });
    });
  } catch {
    stdinText = "{}";
  }

  const res = await runCliHookFast({ host, event, stdinText });
  process.stdout.write(`${res.stdout}\n`);
  process.exitCode = 0;
}

const isDirectMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectMain) {
  void runFromStdinCli();
}
