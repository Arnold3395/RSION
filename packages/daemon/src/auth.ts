import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { getRsionPaths, writeAtomic } from "@rsion/storage";

export interface DaemonTokens {
  readonly authToken: string;
  readonly otlpToken: string;
  readonly authTokenPath: string;
  readonly otlpTokenPath: string;
  readonly curlAuthPath: string;
}

export interface DaemonPidInfo {
  readonly pid: number;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly otlpPort: number;
  readonly startedAt: number;
}

function readExistingToken(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const val = fs.readFileSync(filePath, "utf8").trim();
    return val.length >= 16 ? val : undefined;
  } catch {
    return undefined;
  }
}

export function ensureDaemonTokens(
  rsionHome?: string,
  overrides?: { authToken?: string; otlpToken?: string }
): DaemonTokens {
  const paths = getRsionPaths(rsionHome);
  fs.mkdirSync(paths.home, { recursive: true });

  const authToken =
    overrides?.authToken ??
    readExistingToken(paths.authToken) ??
    randomBytes(32).toString("hex");

  const otlpToken =
    overrides?.otlpToken ??
    readExistingToken(paths.otlpToken) ??
    randomBytes(32).toString("hex");

  if (!fs.existsSync(paths.authToken) || overrides?.authToken) {
    writeAtomic(paths.authToken, `${authToken}\n`, 0o600);
  }
  if (!fs.existsSync(paths.otlpToken) || overrides?.otlpToken) {
    writeAtomic(paths.otlpToken, `${otlpToken}\n`, 0o600);
  }
  // Always keep `.curl_auth` synchronized with `.auth_token`
  writeAtomic(paths.curlAuth, `header = "Authorization: Bearer ${authToken}"\n`, 0o600);

  return {
    authToken,
    otlpToken,
    authTokenPath: paths.authToken,
    otlpTokenPath: paths.otlpToken,
    curlAuthPath: paths.curlAuth
  };
}

export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string
): boolean {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw) return false;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match?.[1]) return false;
  const provided = match[1].trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

export function writePidFile(rsionHome: string | undefined, info: DaemonPidInfo): void {
  const { pidFile } = getRsionPaths(rsionHome);
  writeAtomic(pidFile, JSON.stringify(info, null, 2) + "\n");
}

export function removePidFile(rsionHome?: string): void {
  const { pidFile } = getRsionPaths(rsionHome);
  try {
    if (fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  } catch {
    // ignore cleanup errors
  }
}
