import * as fs from "node:fs";
import * as path from "node:path";
import {
  installClaudeHooks,
  resolveClaudeSettingsPath,
  uninstallClaudeHooks,
  type ClaudeHookTransport
} from "@rsion/adapter-claude";
import {
  CODEX_HOOK_TRUST_NOTICE,
  installCodexHooks,
  resolveCodexDir,
  uninstallCodexHooks,
  type CodexHookTransport
} from "@rsion/adapter-codex";
import {
  installPiExtension,
  resolvePiAgentDir,
  uninstallPiExtension
} from "@rsion/adapter-pi";
import { ensureDaemonTokens } from "@rsion/daemon";
import { formatProxyEnvLines } from "@rsion/proxy-llm";
import { ensureNativeWindowsHookBinary } from "@rsion/sdk-ts";
import { loadRsionConfig } from "@rsion/storage";
import {
  getBoolFlag,
  getStringFlag,
  type ParsedCliArgs
} from "../args.js";
import {
  resolveCliHookFastPath,
  type ResolvedCliContext
} from "../context.js";

type AttachTarget = "pi" | "claude" | "codex";

function parseTargets(
  rawTarget: string | undefined,
  ctx: ResolvedCliContext,
  scope: "user" | "project",
  workspaceRoot: string
): AttachTarget[] {
  const normalized = (rawTarget ?? "auto").toLowerCase();
  if (normalized === "all") return ["pi", "claude", "codex"];
  if (normalized === "pi" || normalized === "claude" || normalized === "codex") {
    return [normalized];
  }
  if (normalized !== "auto") {
    throw new Error(`Unknown host target "${rawTarget}". Expected: pi | claude | codex | all`);
  }

  // Auto-detect installed hosts when no target specified
  const detected: AttachTarget[] = [];
  const piDir = resolvePiAgentDir(ctx.piAgentDir);
  if (fs.existsSync(piDir)) detected.push("pi");

  const claudeSettings = resolveClaudeSettingsPath({
    scope,
    workspaceRoot,
    settingsPath: ctx.claudeSettingsPath
  });
  if (fs.existsSync(path.dirname(claudeSettings))) detected.push("claude");

  const codexDir = resolveCodexDir(ctx.codexDir);
  if (fs.existsSync(codexDir)) detected.push("codex");

  return detected.length > 0 ? detected : ["pi", "claude", "codex"];
}

function parseTransport(raw: string | undefined): "auto" | "native" | "curl" | "node" {
  if (!raw) return "auto";
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "native" || lower === "curl" || lower === "node") return lower;
  throw new Error(`Unknown transport "${raw}". Expected: auto | native | curl | node`);
}

/**
 * `rsion attach [pi|claude|codex|all] [--scope user|project] [--transport auto|native|curl|node] [--dir <path>] [--json]`
 */
export async function runAttachCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const targetArg = args.positionals[1];
  const scopeRaw = (getStringFlag(args.flags, "scope") ?? "user").toLowerCase();
  if (scopeRaw !== "user" && scopeRaw !== "project") {
    ctx.err(`Invalid --scope "${scopeRaw}". Expected: user | project`);
    return 1;
  }
  const scope: "user" | "project" = scopeRaw;
  const transport = parseTransport(getStringFlag(args.flags, "transport"));
  const workspaceRoot = path.resolve(getStringFlag(args.flags, "dir") ?? ctx.cwd);
  const asJson = getBoolFlag(args.flags, "json");

  const cfg = loadRsionConfig(ctx.rsionHome);
  const tokens = ensureDaemonTokens(ctx.rsionHome);
  const hookFastScriptPath = resolveCliHookFastPath();
  const targets = parseTargets(targetArg, ctx, scope, workspaceRoot);
  const nativeHookBinPath =
    process.platform === "win32" &&
    (transport === "native" || process.env["RSION_PREFER_NATIVE_HOOK"] === "1")
      ? ensureNativeWindowsHookBinary(ctx.rsionHome).exePath
      : undefined;

  const attached: Record<string, unknown> = {};
  let codexAttached = false;

  for (const host of targets) {
    if (host === "pi") {
      attached["pi"] = installPiExtension({
        ...(ctx.piAgentDir ? { agentDir: ctx.piAgentDir } : {})
      });
    } else if (host === "claude") {
      attached["claude"] = installClaudeHooks({
        scope,
        workspaceRoot,
        ...(ctx.claudeSettingsPath ? { settingsPath: ctx.claudeSettingsPath } : {}),
        rsionHome: ctx.rsionHome,
        transport: transport as ClaudeHookTransport,
        daemonPort: cfg.daemon.port,
        ...(nativeHookBinPath ? { nativeHookBinPath } : {}),
        hookFastScriptPath,
        authToken: tokens.authToken
      });
    } else if (host === "codex") {
      codexAttached = true;
      attached["codex"] = installCodexHooks({
        ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
        rsionHome: ctx.rsionHome,
        transport: transport as CodexHookTransport,
        daemonPort: cfg.daemon.port,
        otlpPort: cfg.daemon.otlpPort,
        otlpToken: tokens.otlpToken,
        authToken: tokens.authToken,
        ...(nativeHookBinPath ? { nativeHookBinPath } : {}),
        hookFastScriptPath
      });
    }
  }

  const proxyUrl = `http://127.0.0.1:${cfg.proxy.llmPort}`;
  const proxyEnvLines = formatProxyEnvLines(proxyUrl);

  const summary = {
    ok: true,
    targets,
    attached,
    ...(codexAttached ? { codexTrustNotice: CODEX_HOOK_TRUST_NOTICE } : {}),
    proxyEnvLines
  };

  if (asJson) {
    ctx.json(summary);
  } else {
    ctx.out(`RSION attached hosts: ${targets.join(", ")}`);
    if (attached["pi"]) {
      const piRes = attached["pi"] as { entryFilePath: string };
      ctx.out(`  Pi:         ${piRes.entryFilePath}`);
    }
    if (attached["claude"]) {
      const cRes = attached["claude"] as { settingsPath: string; transport: string };
      ctx.out(`  Claude:     ${cRes.settingsPath} (transport=${cRes.transport})`);
    }
    if (attached["codex"]) {
      const cxRes = attached["codex"] as {
        hooksPath: string;
        configTomlPath: string;
        transport: string;
        otlpLogsEndpoint: string;
      };
      ctx.out(`  Codex:      ${cxRes.hooksPath} + ${cxRes.configTomlPath} (transport=${cxRes.transport}, otlp=${cxRes.otlpLogsEndpoint})`);
      ctx.out(`  NOTICE:     ${CODEX_HOOK_TRUST_NOTICE}`);
    }
    ctx.out("");
    ctx.out("Optional L1 Transparent LLM Proxy BASE_URL lines (run `rsion proxy` first):");
    ctx.out(`  OPENAI_BASE_URL=${proxyEnvLines["OPENAI_BASE_URL"]}`);
    ctx.out(`  ANTHROPIC_BASE_URL=${proxyEnvLines["ANTHROPIC_BASE_URL"]}`);
    ctx.out(`  GOOGLE_GEMINI_BASE_URL=${proxyEnvLines["GOOGLE_GEMINI_BASE_URL"]}`);
    ctx.out(`  # Codex config.toml: ${proxyEnvLines["CODEX_OPENAI_BASE_URL"]}`);
  }

  return 0;
}

/**
 * `rsion detach [pi|claude|codex|all] [--scope user|project] [--dir <path>] [--json]`
 */
export async function runDetachCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const targetArg = args.positionals[1];
  const scopeRaw = (getStringFlag(args.flags, "scope") ?? "user").toLowerCase();
  if (scopeRaw !== "user" && scopeRaw !== "project") {
    ctx.err(`Invalid --scope "${scopeRaw}". Expected: user | project`);
    return 1;
  }
  const scope: "user" | "project" = scopeRaw;
  const workspaceRoot = path.resolve(getStringFlag(args.flags, "dir") ?? ctx.cwd);
  const asJson = getBoolFlag(args.flags, "json");

  const cfg = loadRsionConfig(ctx.rsionHome);
  const targets = parseTargets(targetArg ?? "all", ctx, scope, workspaceRoot);

  const detached: Record<string, unknown> = {};
  for (const host of targets) {
    if (host === "pi") {
      detached["pi"] = uninstallPiExtension({
        ...(ctx.piAgentDir ? { agentDir: ctx.piAgentDir } : {})
      });
    } else if (host === "claude") {
      detached["claude"] = uninstallClaudeHooks({
        scope,
        workspaceRoot,
        ...(ctx.claudeSettingsPath ? { settingsPath: ctx.claudeSettingsPath } : {})
      });
    } else if (host === "codex") {
      detached["codex"] = uninstallCodexHooks({
        ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
        otlpPort: cfg.daemon.otlpPort
      });
    }
  }

  if (asJson) {
    ctx.json({ ok: true, targets, detached });
  } else {
    ctx.out(`RSION detached hosts: ${targets.join(", ")}`);
  }

  return 0;
}
