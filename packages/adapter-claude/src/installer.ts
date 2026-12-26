import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORTS } from "@rsion/uhal";
import { resolveRsionHome, resolveNativeWindowsHookBinary, ensureNativeWindowsHookBinary } from "@rsion/sdk-ts";
import { resolveEventTimeoutMs } from "./hook-fast.js";
import { CLAUDE_HOOK_EVENTS, type ClaudeHookEventName } from "./translator.js";

export type ClaudeHookTransport = "auto" | "native" | "curl" | "node";
export type ResolvedClaudeTransport = "native" | "curl" | "node";

export interface ClaudeHookEntry {
  type: "command";
  command: string;
  timeout: number;
}

export interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks: ClaudeHookEntry[];
}

export interface ClaudeInstallOptions {
  /** `"user"` writes `~/.claude/settings.json`; `"project"` writes `<workspaceRoot>/.claude/settings.json`. */
  scope?: "user" | "project";
  workspaceRoot?: string;
  /** Override exact path to Claude `settings.json`. */
  settingsPath?: string;
  /** Override `~/.rsion` directory path (for `.curl_auth` discovery). */
  rsionHome?: string;
  /** Transport mode: `"auto"` (prefers curl/curl.exe when available), `"curl"`, or `"node"`. */
  transport?: ClaudeHookTransport;
  /** Daemon port (default 19421). */
  daemonPort?: number;
  /** Override path to compiled native Windows hook executable (`rsion-hook.exe`). */
  nativeHookBinPath?: string;
  /** Override path to `hook-fast.js` for `node` transport. */
  hookFastScriptPath?: string;
  /** Override auth token written into `.curl_auth` when using curl transport. */
  authToken?: string;
  /** Target OS platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export interface ClaudeInstallResult {
  installed: boolean;
  updated: boolean;
  settingsPath: string;
  transport: ResolvedClaudeTransport;
  events: readonly ClaudeHookEventName[];
  curlAuthPath?: string;
}

export interface ClaudeUninstallResult {
  removed: boolean;
  removedCount: number;
  settingsPath: string;
}

export interface ClaudeHookInspectResult {
  installed: boolean;
  settingsPath: string;
  events: string[];
  transport?: ResolvedClaudeTransport;
}

const MATCHER_EVENTS = new Set<ClaudeHookEventName>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure"
]);

function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isRsionClaudeCommand(command: string): boolean {
  return (
    command.includes("rsion-hook.exe") ||
    command.includes("hook-fast.js") ||
    command.includes("/v1/hooks/claude/")
  );
}

export function isCurlAvailable(platform: NodeJS.Platform = process.platform): boolean {
  const bin = platform === "win32" ? "curl.exe" : "curl";
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveClaudeTransport(
  requested: ClaudeHookTransport = "auto",
  platform: NodeJS.Platform = process.platform,
  nativeHookBinPath?: string
): ResolvedClaudeTransport {
  if (requested === "native" || requested === "curl" || requested === "node") return requested;
  if (
    platform === "win32" &&
    (nativeHookBinPath || process.env["RSION_PREFER_NATIVE_HOOK"] === "1") &&
    nativeHookBinPath &&
    fs.existsSync(nativeHookBinPath)
  ) {
    return "native";
  }
  return isCurlAvailable(platform) ? "curl" : "node";
}

export function resolveClaudeSettingsPath(options: {
  scope?: "user" | "project";
  workspaceRoot?: string;
  settingsPath?: string;
}): string {
  if (options.settingsPath?.trim()) {
    return path.resolve(options.settingsPath.trim());
  }
  if (options.scope === "project") {
    const root = options.workspaceRoot ? path.resolve(options.workspaceRoot) : process.cwd();
    return path.join(root, ".claude", "settings.json");
  }
  return path.join(os.homedir(), ".claude", "settings.json");
}

export function resolveDefaultClaudeHookFastPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "hook-fast.js");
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
        // wait briefly for Windows lock release
      }
    }
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Ensures `<rsionHome>/.curl_auth` exists with mode `0o600` (POSIX) for curl hook transport.
 */
export function ensureCurlAuthFile(rsionHome: string, authToken?: string): string {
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
 * Builds a Claude Code hook command with strict exit-0 coercion so curl failures (e.g. exit 2
 * `CURLE_FAILED_INIT` or exit 7 connection refused) NEVER read as a Claude Code BLOCK!
 */
export function buildClaudeHookCommand(
  event: ClaudeHookEventName,
  options: {
    transport: ResolvedClaudeTransport;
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

  if (options.transport === "native") {
    const nativeBinFwd = toForwardSlashes(
      path.resolve(options.nativeHookBinPath ?? path.join(options.rsionHome, "bin", "rsion-hook.exe"))
    );
    return `"${nativeBinFwd}" claude ${event}`;
  }

  if (options.transport === "curl") {
    const curlBin = platform === "win32" ? "curl.exe" : "curl";
    const curlAuthFwd = toForwardSlashes(path.join(options.rsionHome, ".curl_auth"));
    const url = `http://127.0.0.1:${port}/v1/hooks/claude/${event}`;
    const timeoutMs = resolveEventTimeoutMs(event, options.timeoutMs, options.env ?? {});
    const maxTimeSec = (timeoutMs / 1000).toFixed(3);
    // `|| exit 0` works identically across POSIX `/bin/sh`, Git Bash, and Windows `cmd.exe`,
    // coercing any curl failure (including exit 2) to clean exit 0!
    return `${curlBin} -s --max-time ${maxTimeSec} --config "${curlAuthFwd}" -H "Content-Type: application/json" --data-binary @- ${url} || exit 0`;
  }

  const hookFastFwd = toForwardSlashes(
    path.resolve(options.hookFastScriptPath ?? resolveDefaultClaudeHookFastPath())
  );
  return `node "${hookFastFwd}" claude ${event}`;
}

/**
 * Idempotently installs RSION Claude Code hooks into `~/.claude/settings.json` (or project `.claude/settings.json`),
 * preserving all user hooks and non-hook settings untouched (TECH_SPEC §11.3).
 */
export function installClaudeHooks(options: ClaudeInstallOptions = {}): ClaudeInstallResult {
  const platform = options.platform ?? process.platform;
  const rsionHome = resolveRsionHome(options.rsionHome);
  const settingsPath = resolveClaudeSettingsPath(options);
  let resolvedNativeBin =
    options.nativeHookBinPath ??
    resolveNativeWindowsHookBinary(rsionHome, platform);
  if ((options.transport === "native" || process.env["RSION_PREFER_NATIVE_HOOK"] === "1") && platform === "win32" && !resolvedNativeBin) {
    resolvedNativeBin = ensureNativeWindowsHookBinary(rsionHome, platform).exePath;
  }
  const transport = resolveClaudeTransport(options.transport ?? "auto", platform, resolvedNativeBin);

  let curlAuthPath: string | undefined;
  if (transport === "curl") {
    curlAuthPath = ensureCurlAuthFile(rsionHome, options.authToken);
  }

  let settings: Record<string, unknown> = {};
  let existingRaw = "";
  let existed = false;
  try {
    existingRaw = fs.readFileSync(settingsPath, "utf8");
    existed = true;
    const parsed = JSON.parse(existingRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  } catch {
    settings = {};
  }

  const existingHooks =
    settings["hooks"] && typeof settings["hooks"] === "object" && !Array.isArray(settings["hooks"])
      ? { ...(settings["hooks"] as Record<string, unknown>) }
      : {};

  for (const event of CLAUDE_HOOK_EVENTS) {
    const command = buildClaudeHookCommand(event, {
      transport,
      rsionHome,
      daemonPort: options.daemonPort,
      nativeHookBinPath: resolvedNativeBin,
      hookFastScriptPath: options.hookFastScriptPath,
      platform
    });

    const newGroup: ClaudeHookMatcherGroup = {
      ...(MATCHER_EVENTS.has(event) ? { matcher: ".*" } : {}),
      hooks: [{ type: "command", command, timeout: 5 }]
    };

    const currentGroups = Array.isArray(existingHooks[event])
      ? (existingHooks[event] as ClaudeHookMatcherGroup[])
      : [];

    // Preserve all non-RSION user hook groups; strip prior RSION entries before re-adding cleanly
    const preserved: ClaudeHookMatcherGroup[] = [];
    for (const group of currentGroups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
      const nonRsionHooks = group.hooks.filter(
        (h) => !(h && typeof h.command === "string" && isRsionClaudeCommand(h.command))
      );
      if (nonRsionHooks.length > 0) {
        preserved.push({ ...group, hooks: nonRsionHooks });
      }
    }

    preserved.push(newGroup);
    existingHooks[event] = preserved;
  }

  const nextSettings = { ...settings, hooks: existingHooks };
  const nextRaw = `${JSON.stringify(nextSettings, null, 2)}\n`;

  if (existed && existingRaw === nextRaw) {
    return {
      installed: true,
      updated: false,
      settingsPath,
      transport,
      events: CLAUDE_HOOK_EVENTS,
      ...(curlAuthPath ? { curlAuthPath } : {})
    };
  }

  writeAtomicSync(settingsPath, nextRaw);
  return {
    installed: true,
    updated: true,
    settingsPath,
    transport,
    events: CLAUDE_HOOK_EVENTS,
    ...(curlAuthPath ? { curlAuthPath } : {})
  };
}

/**
 * Cleanly removes ONLY RSION-managed entries from Claude Code `settings.json`,
 * preserving all user hooks and settings.
 */
export function uninstallClaudeHooks(
  options: Pick<ClaudeInstallOptions, "scope" | "workspaceRoot" | "settingsPath"> = {}
): ClaudeUninstallResult {
  const settingsPath = resolveClaudeSettingsPath(options);
  let settings: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { removed: false, removedCount: 0, settingsPath };
    }
    settings = parsed as Record<string, unknown>;
  } catch {
    return { removed: false, removedCount: 0, settingsPath };
  }

  if (!settings["hooks"] || typeof settings["hooks"] !== "object" || Array.isArray(settings["hooks"])) {
    return { removed: false, removedCount: 0, settingsPath };
  }

  const hooksObj = { ...(settings["hooks"] as Record<string, unknown>) };
  let removedCount = 0;

  for (const [event, groupsVal] of Object.entries(hooksObj)) {
    if (!Array.isArray(groupsVal)) continue;
    const preserved: ClaudeHookMatcherGroup[] = [];
    for (const group of groupsVal as ClaudeHookMatcherGroup[]) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
      const kept = group.hooks.filter((h) => {
        if (h && typeof h.command === "string" && isRsionClaudeCommand(h.command)) {
          removedCount += 1;
          return false;
        }
        return true;
      });
      if (kept.length > 0) {
        preserved.push({ ...group, hooks: kept });
      }
    }
    if (preserved.length > 0) {
      hooksObj[event] = preserved;
    } else {
      delete hooksObj[event];
    }
  }

  if (removedCount === 0) {
    return { removed: false, removedCount: 0, settingsPath };
  }

  const nextSettings = { ...settings, hooks: hooksObj };
  writeAtomicSync(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`);
  return { removed: true, removedCount, settingsPath };
}

/** Inspects Claude Code `settings.json` for RSION hook presence (used by `rsion doctor`). */
export function inspectClaudeHooks(
  options: Pick<ClaudeInstallOptions, "scope" | "workspaceRoot" | "settingsPath"> = {}
): ClaudeHookInspectResult {
  const settingsPath = resolveClaudeSettingsPath(options);
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const hooksObj = parsed["hooks"];
    if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) {
      return { installed: false, settingsPath, events: [] };
    }

    const events: string[] = [];
    let transport: ResolvedClaudeTransport | undefined;
    for (const [event, groupsVal] of Object.entries(hooksObj as Record<string, unknown>)) {
      if (!Array.isArray(groupsVal)) continue;
      for (const group of groupsVal as ClaudeHookMatcherGroup[]) {
        if (!group || !Array.isArray(group.hooks)) continue;
        for (const h of group.hooks) {
          if (h && typeof h.command === "string" && isRsionClaudeCommand(h.command)) {
            if (!events.includes(event)) events.push(event);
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
    return {
      installed: events.length > 0,
      settingsPath,
      events,
      ...(transport ? { transport } : {})
    };
  } catch {
    return { installed: false, settingsPath, events: [] };
  }
}
