import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { DEFAULT_PORTS } from "@rsion/uhal";
import { resolveRsionHome, resolveNativeWindowsHookBinary, ensureNativeWindowsHookBinary } from "@rsion/sdk-ts";
import { CODEX_HOOK_EVENTS, type CodexHookEventName } from "./translator.js";

export const CODEX_HOOK_TRUST_NOTICE =
  "Run /hooks in Codex CLI once to approve RSION hooks";

export type CodexHookTransport = "auto" | "native" | "curl" | "node";
export type ResolvedCodexTransport = "native" | "curl" | "node";

export interface CodexHookEntry {
  type: "command";
  command: string;
  timeout: number;
}

export interface CodexHookMatcherGroup {
  matcher?: string;
  hooks: CodexHookEntry[];
}

export interface CodexInstallOptions {
  /** Override `~/.codex` directory path. */
  codexDir?: string;
  /** Override `~/.rsion` directory path (for `.otlp_token` and `.curl_auth`). */
  rsionHome?: string;
  /** Transport mode: `"auto"` (prefers curl.exe/curl when available), `"curl"`, or `"node"`. */
  transport?: CodexHookTransport;
  /** Control daemon port (default 19421). */
  daemonPort?: number;
  /** OTLP ingest port (default 43180). */
  otlpPort?: number;
  /** Override dedicated ingest-only OTLP token (defaults to reading/creating `<rsionHome>/.otlp_token`). */
  otlpToken?: string;
  /** Override master auth token for `.curl_auth` (only used by hook curl transport, NEVER written to config.toml). */
  authToken?: string;
  /** Override path to compiled native Windows hook executable (`rsion-hook.exe`). */
  nativeHookBinPath?: string;
  /** Path to `hook-fast.js` for `node` transport. */
  hookFastScriptPath?: string;
  /** Target OS platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export interface CodexInstallResult {
  installed: boolean;
  updated: boolean;
  codexDir: string;
  hooksPath: string;
  configTomlPath: string;
  backupCreated: boolean;
  transport: ResolvedCodexTransport;
  otlpLogsEndpoint: string;
  otlpTracesEndpoint: string;
  trustNotice: string;
  events: readonly CodexHookEventName[];
}

export interface CodexUninstallResult {
  removedHooks: boolean;
  removedCount: number;
  removedOtelConfig: boolean;
  hooksPath: string;
  configTomlPath: string;
}

export interface CodexInspectResult {
  hooksInstalled: boolean;
  hooksEvents: string[];
  transport?: ResolvedCodexTransport;
  featuresHooksEnabled: boolean;
  deprecatedCodexHooksPresent: boolean;
  otelLogsConfigured: boolean;
  otelEndpoint?: string;
  trustNotice?: string;
  hooksPath: string;
  configTomlPath: string;
}

const MATCHER_EVENTS = new Set<CodexHookEventName>(["PreToolUse", "PostToolUse"]);
const DEFAULT_HOOK_TIMEOUT_MS = 45;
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
  return EVENT_TIMEOUT_TIERS_MS[event] ?? DEFAULT_HOOK_TIMEOUT_MS;
}

function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isRsionCodexCommand(command: string): boolean {
  return (
    command.includes("rsion-hook.exe") ||
    command.includes("hook-fast.js") ||
    command.includes("/v1/hooks/codex/")
  );
}

export function resolveCodexDir(override?: string): string {
  if (override?.trim()) return path.resolve(override.trim());
  const fromEnv = process.env["CODEX_HOME"]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".codex");
}

export function isCodexCurlAvailable(platform: NodeJS.Platform = process.platform): boolean {
  const bin = platform === "win32" ? "curl.exe" : "curl";
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexTransport(
  requested: CodexHookTransport = "auto",
  platform: NodeJS.Platform = process.platform,
  nativeHookBinPath?: string
): ResolvedCodexTransport {
  if (requested === "native" || requested === "curl" || requested === "node") return requested;
  if (
    platform === "win32" &&
    (nativeHookBinPath || process.env["RSION_PREFER_NATIVE_HOOK"] === "1") &&
    nativeHookBinPath &&
    fs.existsSync(nativeHookBinPath)
  ) {
    return "native";
  }
  return isCodexCurlAvailable(platform) ? "curl" : "node";
}

function writeAtomicSync(targetPath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  for (let i = 0; i < 3; i++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY") {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      const until = Date.now() + 10;
      while (Date.now() < until) {
        // spin briefly for Windows file lock release
      }
    }
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Ensures dedicated ingest-only `<rsionHome>/.otlp_token` exists (mode `0o600` on POSIX).
 * Strictly separated from master `.auth_token` per TECH_SPEC §10.1 & #7 P0-6!
 */
export function ensureOtlpToken(rsionHome: string, overrideToken?: string): string {
  const tokenPath = path.join(rsionHome, ".otlp_token");
  if (overrideToken?.trim()) {
    const val = overrideToken.trim();
    writeAtomicSync(tokenPath, `${val}\n`, 0o600);
    return val;
  }
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) return existing;
  } catch {
    // create fresh ingest-only token
  }
  const generated = randomBytes(32).toString("hex");
  writeAtomicSync(tokenPath, `${generated}\n`, 0o600);
  return generated;
}

function escapePowerShellSingleQuoted(val: string): string {
  return val.replace(/'/g, "''");
}

function ensureCodexCurlAuthFile(rsionHome: string, authToken?: string): string {
  const curlAuthPath = path.join(rsionHome, ".curl_auth");
  let token = authToken?.trim();
  if (!token) {
    try {
      token = fs.readFileSync(path.join(rsionHome, ".auth_token"), "utf8").trim();
    } catch {
      token = "";
    }
  }
  if (token) {
    const content = `header = "Authorization: Bearer ${token}"\n`;
    let existing = "";
    try {
      existing = fs.readFileSync(curlAuthPath, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== content) {
      writeAtomicSync(curlAuthPath, content, 0o600);
    }
  } else if (!fs.existsSync(curlAuthPath)) {
    writeAtomicSync(curlAuthPath, "# managed by rsion\n", 0o600);
  }
  return curlAuthPath;
}

/**
 * Builds a Codex CLI hook command safe for Codex's execution shell:
 * - On Windows (PowerShell 5.1 `powershell.exe -NoProfile -Command "<cmd>"`):
 *   MUST invoke `curl.exe` (NOT `curl` alias!), quote `'@-'` and forward-slash paths,
 *   and end with `; exit 0` (TECH_SPEC §11.4 & #7 #3)!
 * - On POSIX: uses `curl` + `|| exit 0` (or `node ... || exit 0`).
 */
export function buildCodexHookCommand(
  event: CodexHookEventName,
  options: {
    transport: ResolvedCodexTransport;
    rsionHome: string;
    daemonPort?: number;
    nativeHookBinPath?: string;
    hookFastScriptPath?: string;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
  }
): string {
  const platform = options.platform ?? process.platform;
  const port = options.daemonPort ?? DEFAULT_PORTS.daemon;
  const url = `http://127.0.0.1:${port}/v1/hooks/codex/${event}`;

  if (options.transport === "native") {
    const nativeBinFwd = toForwardSlashes(
      path.resolve(options.nativeHookBinPath ?? path.join(options.rsionHome, "bin", "rsion-hook.exe"))
    );
    if (platform === "win32") {
      return `& '${escapePowerShellSingleQuoted(nativeBinFwd)}' codex ${event}; exit 0`;
    }
    return `"${nativeBinFwd}" codex ${event} || exit 0`;
  }

  if (options.transport === "curl") {
    const curlAuthFwd = toForwardSlashes(path.join(options.rsionHome, ".curl_auth"));
    const timeoutMs = resolveEventTimeoutMs(event, options.timeoutMs, options.env ?? {});
    const maxTimeSec = (timeoutMs / 1000).toFixed(3);
    if (platform === "win32") {
      return `curl.exe -s --max-time ${maxTimeSec} --config '${escapePowerShellSingleQuoted(curlAuthFwd)}' -H 'Content-Type: application/json' --data-binary '@-' ${url}; exit 0`;
    }
    return `curl -s --max-time ${maxTimeSec} --config "${curlAuthFwd}" -H "Content-Type: application/json" --data-binary @- ${url} || exit 0`;
  }

  const hookFastFwd = toForwardSlashes(
    path.resolve(options.hookFastScriptPath ?? path.join(options.rsionHome, "hook-fast.js"))
  );
  if (platform === "win32") {
    return `node '${escapePowerShellSingleQuoted(hookFastFwd)}' codex ${event}; exit 0`;
  }
  return `node "${hookFastFwd}" codex ${event} || exit 0`;
}

function escapeTomlBasicString(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

interface TomlSectionSpan {
  headerIndex: number;
  endIndex: number;
}

function findTomlSection(lines: string[], sectionName: string): TomlSectionSpan | null {
  const headerRe = new RegExp(`^\\s*\\[${sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*(?:#.*)?$`);
  const anyTableRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headerRe.test(lines[i]!)) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex === -1) return null;

  let endIndex = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (anyTableRe.test(lines[i]!)) {
      endIndex = i;
      break;
    }
  }
  return { headerIndex, endIndex };
}

function upsertKeyInSection(
  lines: string[],
  sectionName: string,
  key: string,
  renderedLine: string
): string[] {
  const next = [...lines];
  const span = findTomlSection(next, sectionName);
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);

  if (!span) {
    while (next.length > 0 && next[next.length - 1]!.trim() === "") {
      next.pop();
    }
    if (next.length > 0) next.push("");
    next.push(`[${sectionName}]`, renderedLine);
    return next;
  }

  for (let i = span.headerIndex + 1; i < span.endIndex; i++) {
    if (keyRe.test(next[i]!)) {
      next[i] = renderedLine;
      return next;
    }
  }

  // Insert before trailing blank lines of the section
  let insertAt = span.endIndex;
  while (insertAt > span.headerIndex + 1 && next[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  next.splice(insertAt, 0, renderedLine);
  return next;
}

/**
 * Pure, round-trip `smol-toml`-validated merger for `~/.codex/config.toml` (TECH_SPEC §11.4):
 * - Preserves all existing user sections, comments, and keys.
 * - Sets `[features] hooks = true` (NEVER writes deprecated `codex_hooks`).
 * - Configures `[otel]` primary OTLP Logs (`exporter` -> `/v1/logs`) and optional `trace_exporter`
 *   (`/v1/traces`) as strictly single-line TOML inline tables using ingest-only `.otlp_token`.
 */
export function mergeCodexConfigToml(
  existingToml: string,
  options: { otlpPort?: number; otlpToken: string }
): string {
  const trimmed = existingToml.trim();
  const parsedExisting = trimmed ? (parseToml(existingToml) as Record<string, unknown>) : {};

  const otlpPort = options.otlpPort ?? DEFAULT_PORTS.otlp;
  const escapedToken = escapeTomlBasicString(options.otlpToken);
  const logsEndpoint = `http://127.0.0.1:${otlpPort}/v1/logs`;
  const tracesEndpoint = `http://127.0.0.1:${otlpPort}/v1/traces`;

  const eol = existingToml.includes("\r\n") ? "\r\n" : "\n";
  let lines = existingToml ? existingToml.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  // 1. Ensure `[features] hooks = true` (only touch if absent or false)
  const existingFeatures =
    parsedExisting["features"] && typeof parsedExisting["features"] === "object"
      ? (parsedExisting["features"] as Record<string, unknown>)
      : {};
  if (existingFeatures["hooks"] !== true) {
    lines = upsertKeyInSection(lines, "features", "hooks", "hooks = true");
  }

  // 2. Ensure `[otel]` environment, exporter (/v1/logs), and trace_exporter (/v1/traces)
  const existingOtel =
    parsedExisting["otel"] && typeof parsedExisting["otel"] === "object"
      ? (parsedExisting["otel"] as Record<string, unknown>)
      : {};
  if (typeof existingOtel["environment"] !== "string" || !existingOtel["environment"]) {
    lines = upsertKeyInSection(lines, "otel", "environment", 'environment = "local"');
  }

  const exporterLine = `exporter = { otlp-http = { endpoint = "${logsEndpoint}", protocol = "json", headers = { Authorization = "Bearer ${escapedToken}" } } }`;
  const traceExporterLine = `trace_exporter = { otlp-http = { endpoint = "${tracesEndpoint}", protocol = "json", headers = { Authorization = "Bearer ${escapedToken}" } } }`;

  lines = upsertKeyInSection(lines, "otel", "exporter", exporterLine);
  lines = upsertKeyInSection(lines, "otel", "trace_exporter", traceExporterLine);

  const nextToml = `${lines.join(eol)}${eol}`;
  // Mandatory smol-toml round-trip verification!
  parseToml(nextToml);
  return nextToml;
}

/**
 * Idempotently installs RSION Codex CLI hooks (`~/.codex/hooks.json`) and OTLP logs/features
 * config (`~/.codex/config.toml`), preserving all user config and emitting `/hooks` trust notice.
 */
export function installCodexHooks(options: CodexInstallOptions = {}): CodexInstallResult {
  const platform = options.platform ?? process.platform;
  const codexDir = resolveCodexDir(options.codexDir);
  const rsionHome = resolveRsionHome(options.rsionHome);
  let resolvedNativeBin =
    options.nativeHookBinPath ??
    resolveNativeWindowsHookBinary(rsionHome, platform);
  if ((options.transport === "native" || process.env["RSION_PREFER_NATIVE_HOOK"] === "1") && platform === "win32" && !resolvedNativeBin) {
    resolvedNativeBin = ensureNativeWindowsHookBinary(rsionHome, platform).exePath;
  }
  const transport = resolveCodexTransport(options.transport ?? "auto", platform, resolvedNativeBin);
  const daemonPort = options.daemonPort ?? DEFAULT_PORTS.daemon;
  const otlpPort = options.otlpPort ?? DEFAULT_PORTS.otlp;

  const otlpToken = ensureOtlpToken(rsionHome, options.otlpToken);
  if (transport === "curl") {
    ensureCodexCurlAuthFile(rsionHome, options.authToken);
  }

  // 1. Update ~/.codex/config.toml (with one-time backup)
  const configTomlPath = path.join(codexDir, "config.toml");
  const backupPath = `${configTomlPath}.rsion.bak`;
  let existingToml = "";
  let tomlExisted = false;
  try {
    existingToml = fs.readFileSync(configTomlPath, "utf8");
    tomlExisted = true;
  } catch {
    existingToml = "";
  }

  let backupCreated = false;
  if (tomlExisted && !fs.existsSync(backupPath)) {
    writeAtomicSync(backupPath, existingToml);
    backupCreated = true;
  }

  const nextToml = mergeCodexConfigToml(existingToml, { otlpPort, otlpToken });
  let updated = false;
  if (!tomlExisted || existingToml !== nextToml) {
    writeAtomicSync(configTomlPath, nextToml);
    updated = true;
  }

  // 2. Update ~/.codex/hooks.json (preserving all non-RSION user hooks)
  const hooksPath = path.join(codexDir, "hooks.json");
  let existingHooksRaw = "";
  let hooksExisted = false;
  let hooksDoc: Record<string, unknown> = {};
  try {
    existingHooksRaw = fs.readFileSync(hooksPath, "utf8");
    hooksExisted = true;
    const parsed = JSON.parse(existingHooksRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      hooksDoc = parsed as Record<string, unknown>;
    }
  } catch {
    hooksDoc = {};
  }

  const hooksMap =
    hooksDoc["hooks"] && typeof hooksDoc["hooks"] === "object" && !Array.isArray(hooksDoc["hooks"])
      ? { ...(hooksDoc["hooks"] as Record<string, unknown>) }
      : {};

  for (const event of CODEX_HOOK_EVENTS) {
    const command = buildCodexHookCommand(event, {
      transport,
      rsionHome,
      daemonPort,
      nativeHookBinPath: resolvedNativeBin,
      hookFastScriptPath: options.hookFastScriptPath,
      platform
    });

    const newGroup: CodexHookMatcherGroup = {
      ...(MATCHER_EVENTS.has(event) ? { matcher: ".*" } : {}),
      hooks: [{ type: "command", command, timeout: 5 }]
    };

    const currentGroups = Array.isArray(hooksMap[event])
      ? (hooksMap[event] as CodexHookMatcherGroup[])
      : [];

    const preserved: CodexHookMatcherGroup[] = [];
    for (const group of currentGroups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
      const nonRsion = group.hooks.filter(
        (h) => !(h && typeof h.command === "string" && isRsionCodexCommand(h.command))
      );
      if (nonRsion.length > 0) {
        preserved.push({ ...group, hooks: nonRsion });
      }
    }

    preserved.push(newGroup);
    hooksMap[event] = preserved;
  }

  const nextHooksRaw = `${JSON.stringify({ ...hooksDoc, hooks: hooksMap }, null, 2)}\n`;
  if (!hooksExisted || existingHooksRaw !== nextHooksRaw) {
    writeAtomicSync(hooksPath, nextHooksRaw);
    updated = true;
  }

  return {
    installed: true,
    updated,
    codexDir,
    hooksPath,
    configTomlPath,
    backupCreated,
    transport,
    otlpLogsEndpoint: `http://127.0.0.1:${otlpPort}/v1/logs`,
    otlpTracesEndpoint: `http://127.0.0.1:${otlpPort}/v1/traces`,
    trustNotice: CODEX_HOOK_TRUST_NOTICE,
    events: CODEX_HOOK_EVENTS
  };
}

/**
 * Cleanly removes ONLY RSION-managed hooks from `~/.codex/hooks.json` and RSION loopback
 * OTLP exporters from `~/.codex/config.toml`, preserving all user hooks & config.
 */
export function uninstallCodexHooks(
  options: Pick<CodexInstallOptions, "codexDir" | "otlpPort"> = {}
): CodexUninstallResult {
  const codexDir = resolveCodexDir(options.codexDir);
  const hooksPath = path.join(codexDir, "hooks.json");
  const configTomlPath = path.join(codexDir, "config.toml");

  let removedCount = 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    if (parsed["hooks"] && typeof parsed["hooks"] === "object" && !Array.isArray(parsed["hooks"])) {
      const hooksMap = { ...(parsed["hooks"] as Record<string, unknown>) };
      for (const [event, groupsVal] of Object.entries(hooksMap)) {
        if (!Array.isArray(groupsVal)) continue;
        const preserved: CodexHookMatcherGroup[] = [];
        for (const group of groupsVal as CodexHookMatcherGroup[]) {
          if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
          const kept = group.hooks.filter((h) => {
            if (h && typeof h.command === "string" && isRsionCodexCommand(h.command)) {
              removedCount += 1;
              return false;
            }
            return true;
          });
          if (kept.length > 0) preserved.push({ ...group, hooks: kept });
        }
        if (preserved.length > 0) hooksMap[event] = preserved;
        else delete hooksMap[event];
      }
      if (removedCount > 0) {
        writeAtomicSync(hooksPath, `${JSON.stringify({ ...parsed, hooks: hooksMap }, null, 2)}\n`);
      }
    }
  } catch {
    // hooks.json absent or unreadable
  }

  let removedOtelConfig = false;
  try {
    const existingToml = fs.readFileSync(configTomlPath, "utf8");
    const eol = existingToml.includes("\r\n") ? "\r\n" : "\n";
    const otlpPort = options.otlpPort ?? DEFAULT_PORTS.otlp;
    const rsionOtlpNeedle = `http://127.0.0.1:${otlpPort}/v1/`;
    const lines = existingToml.split(/\r?\n/);
    const filtered = lines.filter((line) => {
      if (
        /^\s*(?:exporter|trace_exporter)\s*=/.test(line) &&
        line.includes(rsionOtlpNeedle)
      ) {
        removedOtelConfig = true;
        return false;
      }
      return true;
    });
    if (removedOtelConfig) {
      const nextToml = filtered.join(eol);
      parseToml(nextToml);
      writeAtomicSync(configTomlPath, nextToml);
    }
  } catch {
    // config.toml absent or unreadable
  }

  return {
    removedHooks: removedCount > 0,
    removedCount,
    removedOtelConfig,
    hooksPath,
    configTomlPath
  };
}

/**
 * Inspects `~/.codex/config.toml` and `~/.codex/hooks.json` for `rsion doctor` health
 * & `/hooks` trust notice checks (TECH_SPEC §11.4 & §12).
 */
export function inspectCodexConfig(
  options: Pick<CodexInstallOptions, "codexDir"> = {}
): CodexInspectResult {
  const codexDir = resolveCodexDir(options.codexDir);
  const hooksPath = path.join(codexDir, "hooks.json");
  const configTomlPath = path.join(codexDir, "config.toml");

  const hooksEvents: string[] = [];
  let transport: ResolvedCodexTransport | undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    const hooksMap = parsed["hooks"];
    if (hooksMap && typeof hooksMap === "object" && !Array.isArray(hooksMap)) {
      for (const [event, groupsVal] of Object.entries(hooksMap as Record<string, unknown>)) {
        if (!Array.isArray(groupsVal)) continue;
        for (const group of groupsVal as CodexHookMatcherGroup[]) {
          if (!group || !Array.isArray(group.hooks)) continue;
          for (const h of group.hooks) {
            if (h && typeof h.command === "string" && isRsionCodexCommand(h.command)) {
              if (!hooksEvents.includes(event)) hooksEvents.push(event);
              if (!transport) {
                transport = h.command.includes("rsion-hook.exe")
                  ? "native"
                  : h.command.includes("hook-fast.js")
                    ? "node"
                    : "curl";
              }
            }
          }
        }
      }
    }
  } catch {
    // hooks.json absent
  }

  let featuresHooksEnabled = false;
  let deprecatedCodexHooksPresent = false;
  let otelLogsConfigured = false;
  let otelEndpoint: string | undefined;

  try {
    const parsedToml = parseToml(fs.readFileSync(configTomlPath, "utf8")) as Record<string, unknown>;
    const features =
      parsedToml["features"] && typeof parsedToml["features"] === "object"
        ? (parsedToml["features"] as Record<string, unknown>)
        : {};
    featuresHooksEnabled = features["hooks"] === true;
    deprecatedCodexHooksPresent = "codex_hooks" in features;

    const otel =
      parsedToml["otel"] && typeof parsedToml["otel"] === "object"
        ? (parsedToml["otel"] as Record<string, unknown>)
        : {};
    const exporter =
      otel["exporter"] && typeof otel["exporter"] === "object"
        ? (otel["exporter"] as Record<string, unknown>)
        : {};
    const otlpHttp =
      exporter["otlp-http"] && typeof exporter["otlp-http"] === "object"
        ? (exporter["otlp-http"] as Record<string, unknown>)
        : {};
    if (typeof otlpHttp["endpoint"] === "string" && otlpHttp["endpoint"].endsWith("/v1/logs")) {
      otelLogsConfigured = true;
      otelEndpoint = otlpHttp["endpoint"];
    }
  } catch {
    // config.toml absent
  }

  const hooksInstalled = hooksEvents.length > 0;

  return {
    hooksInstalled,
    hooksEvents,
    ...(transport ? { transport } : {}),
    featuresHooksEnabled,
    deprecatedCodexHooksPresent,
    otelLogsConfigured,
    ...(otelEndpoint ? { otelEndpoint } : {}),
    ...(hooksInstalled ? { trustNotice: CODEX_HOOK_TRUST_NOTICE } : {}),
    hooksPath,
    configTomlPath
  };
}
