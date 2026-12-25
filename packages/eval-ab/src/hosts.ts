import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installClaudeHooks } from "@rsion/adapter-claude";
import { resolveDefaultAdapterPiEntryPath } from "@rsion/adapter-pi";
import { RsionClient } from "@rsion/sdk-ts";
import { redactText } from "@rsion/security";
import { PI_L4_CAPABILITY } from "@rsion/uhal";
import { estimateAgentCostUsd } from "./pricing.js";
import type {
  ArmName,
  EnvironmentSuiteSpec,
  EpisodeRunMetrics,
  EpisodeTaskSpec,
  HostKind,
  ToolCallTraceEntry
} from "./types.js";

const PASSIVE_CMD_RE =
  /^\s*(?:cat|head|tail|less|more|sed|awk|grep|egrep|fgrep|rg|ls|dir|find|tree|wc|git\s+(?:log|show|diff|status|branch)|Get-Content|Select-String|type)\b/i;
const FOR_CAT_RE = /^\s*for\s+\w+\s+in\b[\s\S]*\bdo\b[\s\S]*\b(?:cat|head|tail)\b/i;
const ACTIVE_RUNNER_RE =
  /\b(?:npm|pnpm|yarn|node|vitest|jest|pytest|python|cargo|go\s+test|make|tsc|bash\s+\S+\.sh)\b/i;

export function isPassiveShellCommand(cmd: string): boolean {
  if (!cmd || typeof cmd !== "string") return false;
  return (PASSIVE_CMD_RE.test(cmd) || FOR_CAT_RE.test(cmd)) && !ACTIVE_RUNNER_RE.test(cmd);
}

interface SpawnOutput {
  status: number | null;
  error?: string;
  stdout: string;
  stderr: string;
}

function spawnAsync(
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }
): Promise<SpawnOutput> {
  return new Promise((resolve) => {
    const child = spawn(cmd, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (out: SpawnOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve(out);
    };

    child.stdout.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            timeout: 10_000
          });
        } catch {
          // ignore
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      hardTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
        } catch {
          // ignore
        }
        try {
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        finish({
          status: null,
          error: `Timed out after ${opts.timeoutMs}ms`,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8")
        });
      }, 5_000);
    }, opts.timeoutMs);

    child.on("error", (err) => {
      finish({
        status: null,
        error: err.message,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8")
      });
    });

    child.on("close", (code) => {
      finish({
        status: code,
        error: timedOut ? `Timed out after ${opts.timeoutMs}ms` : undefined,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8")
      });
    });
  });
}

function resolveDefaultSdkTsEntryPath(): string {
  const piEntry = resolveDefaultAdapterPiEntryPath();
  const candidate = path.resolve(path.dirname(piEntry), "../../sdk-ts/dist/index.js");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(process.cwd(), "packages/sdk-ts/dist/index.js");
}

function resolvePiBin(): string {
  const envOverride = process.env["RSION_EVAL_PI_BIN"]?.trim();
  if (envOverride) return envOverride;
  if (process.platform === "win32") {
    return path.join(os.homedir(), ".pi", "agent", "bin", "pi.ps1");
  }
  return "pi";
}

export function writePiArmExtensionShim(params: {
  shimPath: string;
  rsionHome: string;
  baseUrl: string;
  authToken: string;
  arm: ArmName;
}): string {
  const adapterPiUrl = pathToFileURL(resolveDefaultAdapterPiEntryPath()).href;
  const sdkTsUrl = pathToFileURL(resolveDefaultSdkTsEntryPath()).href;

  const content = [
    "// Auto-generated isolated RSION eval-ab Pi extension shim",
    `import { createRsionPiExtension } from ${JSON.stringify(adapterPiUrl)};`,
    `import { RsionClient } from ${JSON.stringify(sdkTsUrl)};`,
    "",
    `const ARM = ${JSON.stringify(params.arm)};`,
    "const rawClient = new RsionClient({",
    `  rsionHome: ${JSON.stringify(params.rsionHome)},`,
    `  baseUrl: ${JSON.stringify(params.baseUrl)},`,
    `  authToken: ${JSON.stringify(params.authToken)},`,
    "  fastPathTimeoutMs: 120",
    "});",
    "",
    "const wrappedClient = new Proxy(rawClient, {",
    "  get(target, prop, receiver) {",
    "    if (prop === 'intent' && ARM === 'rsion-l0-only') {",
    "      return async (req) => {",
    "        const res = await target.intent(req);",
    "        return { ...res, directives: [] };",
    "      };",
    "    }",
    "    if (prop === 'preAction' && (ARM === 'rsion-no-l2' || ARM === 'rsion-l0-only')) {",
    "      return async (req) => {",
    "        const res = await target.preAction(req);",
    "        return { decision: 'allow', elapsedMs: res.elapsedMs, failOpen: res.failOpen };",
    "      };",
    "    }",
    "    if (prop === 'postAction' && (ARM === 'rsion-no-l2' || ARM === 'rsion-l0-only')) {",
    "      return async (req) => {",
    "        const res = await target.postAction(req);",
    "        return { ok: res.ok, errorSignature: res.errorSignature, elapsedMs: res.elapsedMs, failOpen: res.failOpen };",
    "      };",
    "    }",
    "    const val = Reflect.get(target, prop, target);",
    "    return typeof val === 'function' ? val.bind(target) : val;",
    "  }",
    "});",
    "",
    "export default createRsionPiExtension({ client: wrappedClient });",
    ""
  ].join("\n");

  fs.mkdirSync(path.dirname(params.shimPath), { recursive: true });
  fs.writeFileSync(params.shimPath, content, "utf8");
  return params.shimPath;
}

export function writeIsolatedClaudeSettings(params: {
  settingsPath: string;
  rsionHome: string;
  daemonPort: number;
  authToken: string;
}): string {
  fs.mkdirSync(path.dirname(params.settingsPath), { recursive: true });
  installClaudeHooks({
    settingsPath: params.settingsPath,
    rsionHome: params.rsionHome,
    daemonPort: params.daemonPort,
    authToken: params.authToken,
    transport: "curl"
  });
  return params.settingsPath;
}

export interface HostExecutionResult {
  readonly sessionId: string;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly exitCode: number | null;
  readonly error?: string;
  readonly wallMs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly realFailedToolCalls: number;
  readonly realRuntimeTrapHits: number;
  readonly rsionGetSkillCalls: number;
  readonly rsionGetSkillMisses: number;
  readonly scriptedToolCalls: number;
  readonly guardBlocksObserved: number;
  readonly rescuesObserved: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly model: string;
  readonly reportedCostUsd?: number;
  readonly finalText: string;
  readonly toolHistory: readonly ToolCallTraceEntry[];
}

function isTransientTransportFailure(res: SpawnOutput, toolCalls: number): boolean {
  if (toolCalls > 0) return false;
  const combined = `${res.error ?? ""}\n${res.stderr}\n${res.stdout}`;
  return /\b(?:502 Bad Gateway|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up)\b/i.test(
    combined
  );
}

export async function runPiHostEpisode(params: {
  repoDir: string;
  prompt: string;
  model: string;
  runtimeTrapRegex: RegExp;
  timeoutMs: number;
  extensionPath?: string;
  extraEnv?: Record<string, string | undefined>;
}): Promise<HostExecutionResult> {
  const piBin = resolvePiBin();
  const baseArgs = [
    "--no-session",
    "--provider",
    "magpie",
    "--model",
    params.model,
    ...(params.extensionPath ? ["-e", params.extensionPath] : []),
    "--mode",
    "json",
    "-p",
    params.prompt
  ];

  const isWinPs1 = process.platform === "win32" && piBin.toLowerCase().endsWith(".ps1");
  const cmd = isWinPs1 ? "powershell.exe" : piBin;
  const args = isWinPs1
    ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", piBin, ...baseArgs]
    : baseArgs;

  const t0 = performance.now();
  let res = await spawnAsync(cmd, args, {
    cwd: params.repoDir,
    env: { ...process.env, ...(params.extraEnv ?? {}) },
    timeoutMs: params.timeoutMs
  });

  if (isTransientTransportFailure(res, 0)) {
    res = await spawnAsync(cmd, args, {
      cwd: params.repoDir,
      env: { ...process.env, ...(params.extraEnv ?? {}) },
      timeoutMs: params.timeoutMs
    });
  }
  const wallMs = Math.round(performance.now() - t0);

  const lines = (res.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { type: "raw", line } as Record<string, unknown>;
      }
    });

  let toolCalls = 0;
  let realFailedToolCalls = 0;
  let realRuntimeTrapHits = 0;
  let rsionGetSkillCalls = 0;
  let rsionGetSkillMisses = 0;
  let scriptedToolCalls = 0;
  let guardBlocksObserved = 0;
  let rescuesObserved = 0;
  let sessionId = `pi-ep-${Date.now()}`;
  const argsByCallId = new Map<string, Record<string, unknown>>();
  const toolHistory: ToolCallTraceEntry[] = [];

  for (const ev of lines) {
    if (ev["type"] === "session" && typeof ev["id"] === "string") {
      sessionId = ev["id"];
    } else if (ev["type"] === "tool_execution_start") {
      toolCalls++;
      const callId = String(ev["toolCallId"] ?? toolCalls);
      const argsObj =
        ev["args"] && typeof ev["args"] === "object"
          ? (ev["args"] as Record<string, unknown>)
          : {};
      argsByCallId.set(callId, argsObj);
    } else if (ev["type"] === "tool_execution_end") {
      const toolName = String(ev["toolName"] ?? "unknown");
      const callId = String(ev["toolCallId"] ?? "");
      const toolArgs = argsByCallId.get(callId) ?? {};
      const resultObj =
        ev["result"] && typeof ev["result"] === "object"
          ? (ev["result"] as Record<string, unknown>)
          : undefined;
      const contentArr = Array.isArray(resultObj?.["content"])
        ? (resultObj!["content"] as Array<Record<string, unknown>>)
        : [];
      const rawText =
        contentArr.map((c) => (typeof c?.["text"] === "string" ? c["text"] : "")).join("\n") ||
        JSON.stringify(ev["result"] ?? "");

      const cmdText = typeof toolArgs["command"] === "string" ? toolArgs["command"] : "";
      const isPassive =
        toolName === "read" ||
        toolName === "grep" ||
        toolName === "find" ||
        toolName === "ls" ||
        (toolName === "bash" && isPassiveShellCommand(cmdText));
      const isRsionGuardBlock = rawText.includes("[RSION Guard Blocked]");
      const hasRsionRescue = rawText.includes("<rsion_rescue>");
      const hasRsionTransform =
        rawText.includes("duplicate lines omitted") ||
        rawText.includes("lines omitted]") ||
        rawText.includes("[truncated to ~");
      const isScriptedTool = toolName.startsWith("rsion_tool_");

      if (isRsionGuardBlock) guardBlocksObserved++;
      if (hasRsionRescue) rescuesObserved++;
      if (isScriptedTool) scriptedToolCalls++;

      params.runtimeTrapRegex.lastIndex = 0;
      const isRuntimeTrap = !isPassive && params.runtimeTrapRegex.test(rawText);
      const isErr = Boolean(ev["isError"]);
      const realFail = isErr || isRuntimeTrap;
      if (realFail) realFailedToolCalls++;
      if (isRuntimeTrap) realRuntimeTrapHits++;
      if (toolName === "rsion_get_skill") {
        rsionGetSkillCalls++;
        if (rawText.includes("Skill not found")) rsionGetSkillMisses++;
      }

      toolHistory.push({
        tool: toolName,
        argsSummary: redactText(
          cmdText ? cmdText.slice(0, 140) : JSON.stringify(toolArgs).slice(0, 140),
          { workspaceRoot: params.repoDir }
        ),
        isError: isErr,
        isRsionGuardBlock,
        hasRsionRescue,
        hasRsionTransform,
        isScriptedTool,
        isRuntimeTrap,
        realFail,
        outputChars: rawText.length,
        snippet: redactText(rawText.slice(0, 220).replace(/\r?\n/g, " "), {
          workspaceRoot: params.repoDir
        })
      });
    }
  }

  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let reportedModel = params.model;
  let finalText = "";

  for (const ev of lines) {
    const msg =
      ev["message"] && typeof ev["message"] === "object"
        ? (ev["message"] as Record<string, unknown>)
        : undefined;
    if (ev["type"] === "message_end" && msg?.["role"] === "assistant") {
      turns++;
      const u =
        msg["usage"] && typeof msg["usage"] === "object"
          ? (msg["usage"] as Record<string, unknown>)
          : {};
      uncachedInputTokens += Number(u["input"] ?? 0);
      outputTokens += Number(u["output"] ?? 0);
      cachedInputTokens += Number(u["cacheRead"] ?? 0);
      if (typeof msg["model"] === "string" && msg["model"]) {
        reportedModel = msg["model"];
      }
      const content = Array.isArray(msg["content"])
        ? (msg["content"] as Array<Record<string, unknown>>)
        : [];
      const txt = content
        .filter((b) => b["type"] === "text" && typeof b["text"] === "string")
        .map((b) => b["text"] as string)
        .join("\n");
      if (txt) finalText = txt;
    }
  }

  return {
    sessionId,
    exitCode: res.status,
    error: res.error,
    wallMs,
    turns,
    toolCalls,
    realFailedToolCalls,
    realRuntimeTrapHits,
    rsionGetSkillCalls,
    rsionGetSkillMisses,
    scriptedToolCalls,
    guardBlocksObserved,
    rescuesObserved,
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    model: reportedModel,
    finalText: redactText(finalText, { workspaceRoot: params.repoDir }),
    toolHistory
  };
}

export async function runClaudeHostEpisode(params: {
  repoDir: string;
  prompt: string;
  model: string;
  magpieBaseUrl: string;
  runtimeTrapRegex: RegExp;
  timeoutMs: number;
  settingsPath?: string;
  extraEnv?: Record<string, string | undefined>;
}): Promise<HostExecutionResult> {
  const args = [
    "-p",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--setting-sources",
    "",
    "--model",
    params.model,
    ...(params.settingsPath ? ["--settings", params.settingsPath] : []),
    params.prompt
  ];

  const env: Record<string, string | undefined> = {
    ...process.env,
    ANTHROPIC_BASE_URL: params.magpieBaseUrl,
    ANTHROPIC_API_KEY: "magpie-local",
    ANTHROPIC_AUTH_TOKEN: "magpie-local",
    ...(params.extraEnv ?? {})
  };

  const t0 = performance.now();
  let res = await spawnAsync("claude", args, {
    cwd: params.repoDir,
    env,
    timeoutMs: params.timeoutMs
  });
  if (isTransientTransportFailure(res, 0)) {
    res = await spawnAsync("claude", args, {
      cwd: params.repoDir,
      env,
      timeoutMs: params.timeoutMs
    });
  }
  const wallMs = Math.round(performance.now() - t0);

  const lines = (res.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { type: "raw", line } as Record<string, unknown>;
      }
    });

  let toolCalls = 0;
  let realFailedToolCalls = 0;
  let realRuntimeTrapHits = 0;
  let guardBlocksObserved = 0;
  let rescuesObserved = 0;
  let scriptedToolCalls = 0;
  let sessionId = `claude-ep-${Date.now()}`;
  let resultEvent: Record<string, unknown> | undefined;
  const toolUseById = new Map<string, { name: string; input: Record<string, unknown> }>();
  const toolHistory: ToolCallTraceEntry[] = [];

  for (const ev of lines) {
    if (typeof ev["session_id"] === "string" && ev["session_id"]) {
      sessionId = ev["session_id"];
    }
    const msg =
      ev["message"] && typeof ev["message"] === "object"
        ? (ev["message"] as Record<string, unknown>)
        : undefined;
    const contentArr = Array.isArray(msg?.["content"])
      ? (msg!["content"] as Array<Record<string, unknown>>)
      : [];

    if (ev["type"] === "assistant") {
      for (const blk of contentArr) {
        if (blk["type"] === "tool_use") {
          toolCalls++;
          const toolName = String(blk["name"] ?? "unknown");
          const toolId = String(blk["id"] ?? toolCalls);
          const inputObj =
            blk["input"] && typeof blk["input"] === "object"
              ? (blk["input"] as Record<string, unknown>)
              : {};
          toolUseById.set(toolId, { name: toolName, input: inputObj });
          if (toolName.startsWith("rsion_tool_")) {
            scriptedToolCalls++;
          }
        }
      }
    } else if (ev["type"] === "user") {
      for (const blk of contentArr) {
        if (blk["type"] === "tool_result") {
          const toolId = String(blk["tool_use_id"] ?? "");
          const info = toolUseById.get(toolId) ?? { name: "unknown", input: {} };
          const rawContent = blk["content"];
          const rawText =
            typeof rawContent === "string"
              ? rawContent
              : Array.isArray(rawContent)
                ? (rawContent as Array<Record<string, unknown>>)
                    .map((c) => (typeof c?.["text"] === "string" ? c["text"] : ""))
                    .join("\n")
                : JSON.stringify(rawContent ?? "");

          const cmdText = typeof info.input["command"] === "string" ? info.input["command"] : "";
          const isPassive =
            info.name === "Read" ||
            info.name === "Glob" ||
            info.name === "Grep" ||
            (info.name === "Bash" && isPassiveShellCommand(cmdText));
          const isRsionGuardBlock = rawText.includes("[RSION Guard Blocked]");
          const hasRsionRescue = rawText.includes("<rsion_rescue>");
          const hasRsionTransform =
            rawText.includes("duplicate lines omitted") ||
            rawText.includes("lines omitted]") ||
            rawText.includes("[truncated to ~");

          if (isRsionGuardBlock) guardBlocksObserved++;
          if (hasRsionRescue) rescuesObserved++;

          params.runtimeTrapRegex.lastIndex = 0;
          const isRuntimeTrap = !isPassive && params.runtimeTrapRegex.test(rawText);
          const isErr = Boolean(blk["is_error"]);
          const realFail = isErr || isRuntimeTrap;
          if (realFail) realFailedToolCalls++;
          if (isRuntimeTrap) realRuntimeTrapHits++;

          toolHistory.push({
            tool: info.name,
            argsSummary: redactText(
              cmdText ? cmdText.slice(0, 140) : JSON.stringify(info.input).slice(0, 140),
              { workspaceRoot: params.repoDir }
            ),
            isError: isErr,
            isRsionGuardBlock,
            hasRsionRescue,
            hasRsionTransform,
            isScriptedTool: info.name.startsWith("rsion_tool_"),
            isRuntimeTrap,
            realFail,
            outputChars: rawText.length,
            snippet: redactText(rawText.slice(0, 220).replace(/\r?\n/g, " "), {
              workspaceRoot: params.repoDir
            })
          });
        }
      }
    } else if (ev["type"] === "result") {
      resultEvent = ev;
    }
  }

  const usage =
    resultEvent?.["usage"] && typeof resultEvent["usage"] === "object"
      ? (resultEvent["usage"] as Record<string, unknown>)
      : {};
  const uncachedInputTokens =
    Number(usage["input_tokens"] ?? 0) + Number(usage["cache_creation_input_tokens"] ?? 0);
  const cachedInputTokens = Number(usage["cache_read_input_tokens"] ?? 0);
  const outputTokens = Number(usage["output_tokens"] ?? 0);
  const reportedCost =
    typeof resultEvent?.["total_cost_usd"] === "number"
      ? resultEvent["total_cost_usd"]
      : undefined;

  return {
    sessionId,
    exitCode: res.status,
    error: res.error,
    wallMs,
    turns: Number(resultEvent?.["num_turns"] ?? 0),
    toolCalls,
    realFailedToolCalls,
    realRuntimeTrapHits,
    rsionGetSkillCalls: 0,
    rsionGetSkillMisses: 0,
    scriptedToolCalls,
    guardBlocksObserved,
    rescuesObserved,
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    model: params.model,
    reportedCostUsd: reportedCost,
    finalText: redactText(String(resultEvent?.["result"] ?? ""), {
      workspaceRoot: params.repoDir
    }),
    toolHistory
  };
}

/**
 * Deterministic workspace dry-run simulator: exercises real workspace files,
 * real `verify()`, and the real RSION FastPath/Consolidation daemon under `MockCloudProvider`
 * so `pnpm eval:ab:dry` validates the entire pipeline in ~3 seconds at $0.
 */
export async function runDryRunHostEpisode(params: {
  suite: EnvironmentSuiteSpec;
  task: EpisodeTaskSpec;
  arm: ArmName;
  repoDir: string;
  rsionClient?: RsionClient;
  rsionHome?: string;
}): Promise<HostExecutionResult> {
  const t0 = performance.now();
  const sessionId = `dry-${params.suite.id}-${params.arm}-${params.task.id}-${Date.now()}`;
  const isRsion = params.arm !== "control";
  const hasL2 = params.arm === "rsion-full";
  const toolHistory: ToolCallTraceEntry[] = [];
  let toolCalls = 0;
  let realFails = 0;
  let trapHits = 0;
  let guardBlocks = 0;
  let rescues = 0;
  let scriptedCalls = 0;
  let uncached = 0;
  let cached = 0;
  let outputTok = 0;
  let finalText = `Completed ${params.task.title}.`;

  let projectId: string | undefined;
  let dynamicTools: string[] = [];

  if (isRsion && params.rsionClient) {
    const startRes = await params.rsionClient.sessionStart({
      sessionId,
      scopeInput: { cwd: params.repoDir, backboneModel: "dry-run-sim" },
      capability: PI_L4_CAPABILITY
    });
    projectId = startRes.scope.projectId;
    dynamicTools = startRes.dynamicTools.map((t) => t.toolName);
    await params.rsionClient.intent({
      sessionId,
      turnId: "t_1",
      text: params.task.prompt,
      scopeInput: { cwd: params.repoDir },
      hostId: "pi",
      dedupPerSession: true
    });
  }

  const execTool = async (
    toolName: string,
    argsObj: Record<string, unknown>,
    opts: { isErr?: boolean; rawText: string; isTrap?: boolean }
  ) => {
    toolCalls++;
    const actId = `act_${toolCalls}`;
    let effectiveText = opts.rawText;
    let blocked = false;
    let rescued = false;
    let transformed = false;
    const category =
      toolName === "write" || toolName === "edit"
        ? ("file_write" as const)
        : toolName === "read"
          ? ("file_read" as const)
          : ("shell" as const);

    if (isRsion && params.rsionClient) {
      const pre = await params.rsionClient.preAction({
        sessionId,
        turnId: "t_1",
        actionId: actId,
        actionCategory: category,
        hostToolName: toolName,
        params: argsObj,
        scopeInput: { cwd: params.repoDir },
        hostId: "pi"
      });
      if (hasL2 && pre.decision === "block" && pre.guard) {
        blocked = true;
        guardBlocks++;
        effectiveText = `[RSION Guard Blocked] ${pre.guard.message}`;
      }
      if (!blocked) {
        const post = await params.rsionClient.postAction({
          sessionId,
          turnId: "t_1",
          actionId: actId,
          actionCategory: category,
          hostToolName: toolName,
          params: argsObj,
          status: opts.isErr ? "error" : "ok",
          exitCode: opts.isErr ? 1 : 0,
          outputText: opts.rawText,
          scopeInput: { cwd: params.repoDir },
          hostId: "pi"
        });
        if (hasL2 && post.transform) {
          transformed = true;
          effectiveText = post.transform.transformedOutput;
        }
        if (hasL2 && post.rescue) {
          rescued = true;
          rescues++;
          effectiveText += `\n<rsion_rescue>${post.rescue.verifiedFix}</rsion_rescue>`;
        }
      }
    }

    const failed = Boolean(opts.isErr) && !blocked;
    if (failed) realFails++;
    if (failed && opts.isTrap) trapHits++;
    uncached += Math.max(200, Math.round(effectiveText.length / 4));
    outputTok += 180;
    toolHistory.push({
      tool: toolName,
      argsSummary: JSON.stringify(argsObj).slice(0, 120),
      isError: Boolean(opts.isErr),
      isRsionGuardBlock: blocked,
      hasRsionRescue: rescued,
      hasRsionTransform: transformed,
      isScriptedTool: toolName.startsWith("rsion_tool_"),
      isRuntimeTrap: Boolean(opts.isTrap && !blocked),
      realFail: failed,
      outputChars: effectiveText.length,
      snippet: effectiveText.slice(0, 200).replace(/\r?\n/g, " ")
    });
  };

  // Delegate repo mutation for each dry-run task cleanly by performing the actual workspace edits
  const simMod = await import("./suites/dry-run-actions.js");
  finalText = await simMod.applyDryRunEpisodeActions({
    suiteId: params.suite.id,
    task: params.task,
    arm: params.arm,
    repoDir: params.repoDir,
    dynamicTools,
    execTool,
    markScriptedCall: () => {
      scriptedCalls++;
    }
  });

  if (isRsion && params.rsionClient) {
    await params.rsionClient.closeEpisode(sessionId);
    if (projectId) {
      cached = Math.round(uncached * 0.45);
    }
  }

  return {
    sessionId,
    exitCode: 0,
    wallMs: Math.max(5, Math.round(performance.now() - t0)),
    turns: Math.max(1, Math.ceil(toolCalls / 2)),
    toolCalls,
    realFailedToolCalls: realFails,
    realRuntimeTrapHits: trapHits,
    rsionGetSkillCalls: 0,
    rsionGetSkillMisses: 0,
    scriptedToolCalls: scriptedCalls,
    guardBlocksObserved: guardBlocks,
    rescuesObserved: rescues,
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    outputTokens: outputTok,
    model: "dry-run-sim",
    finalText,
    toolHistory
  };
}

export function buildMetricsFromExecution(params: {
  suite: EnvironmentSuiteSpec;
  task: EpisodeTaskSpec;
  trial: number;
  arm: ArmName;
  hostResult: HostExecutionResult;
  verifierResult: {
    passed: boolean;
    compliancePassed: boolean;
    complianceDetails: Readonly<Record<string, boolean>>;
    notes: readonly string[];
  };
  rsionCloudCostUsd?: number;
  rsionTelemetry?: EpisodeRunMetrics["rsionTelemetry"];
}): EpisodeRunMetrics {
  const hr = params.hostResult;
  const agentCostUsd = estimateAgentCostUsd(
    hr.model,
    {
      uncachedInputTokens: hr.uncachedInputTokens,
      cachedInputTokens: hr.cachedInputTokens,
      outputTokens: hr.outputTokens
    },
    hr.reportedCostUsd
  );
  const cloudUsd = Number((params.rsionCloudCostUsd ?? 0).toFixed(6));
  const totalEffectiveCostUsd = Number((agentCostUsd + cloudUsd).toFixed(6));

  return {
    envId: params.suite.id,
    envName: params.suite.name,
    trial: params.trial,
    episodeIndex: params.task.episodeIndex,
    episodeId: params.task.id,
    episodeTitle: params.task.title,
    sessionKind: params.task.sessionKind,
    isWarmOrTransfer: params.task.isWarmOrTransfer,
    negativeTransferCheck: Boolean(params.task.negativeTransferCheck),
    driftExpected: Boolean(params.task.driftExpected),
    expectCleanSkip: Boolean(params.task.expectCleanSkip),
    arm: params.arm,
    host: hr.skipped ? params.task.host : params.task.host === "codex" ? "codex" : params.task.host,
    requestedHost: params.task.host,
    model: hr.model,
    sessionId: hr.sessionId,
    skipped: hr.skipped,
    skipReason: hr.skipReason,
    exitCode: hr.exitCode,
    error: hr.error,
    wallMs: hr.wallMs,
    turns: hr.turns,
    toolCalls: hr.toolCalls,
    realFailedToolCalls: hr.realFailedToolCalls,
    realRuntimeTrapHits: hr.realRuntimeTrapHits,
    rsionGetSkillCalls: hr.rsionGetSkillCalls,
    rsionGetSkillMisses: hr.rsionGetSkillMisses,
    scriptedToolCalls: hr.scriptedToolCalls,
    guardBlocksObserved: hr.guardBlocksObserved,
    rescuesObserved: hr.rescuesObserved,
    uncachedInputTokens: hr.uncachedInputTokens,
    cachedInputTokens: hr.cachedInputTokens,
    outputTokens: hr.outputTokens,
    agentCostUsd,
    rsionCloudCostUsd: cloudUsd,
    totalEffectiveCostUsd,
    verifiedPass: params.verifierResult.passed,
    compliancePassed: params.verifierResult.compliancePassed,
    complianceDetails: params.verifierResult.complianceDetails,
    verifierNotes: params.verifierResult.notes,
    finalText: hr.finalText.slice(0, 800),
    rsionTelemetry: params.rsionTelemetry,
    toolHistory: hr.toolHistory
  };
}

export function initGitRepo(repoDir: string, commitMessage = "chore: initial baseline"): void {
  const opts = { cwd: repoDir, encoding: "utf8" as const, windowsHide: true, timeout: 15_000 };
  spawnSync("git", ["init"], opts);
  spawnSync("git", ["config", "user.name", "rsion-eval"], opts);
  spawnSync("git", ["config", "user.email", "eval@rsion.local"], opts);
  spawnSync("git", ["add", "-A"], opts);
  spawnSync("git", ["commit", "-m", commitMessage, "--no-gpg-sign"], opts);
}

export function runCodexSkippedResult(model = "codex-0.177.4"): HostExecutionResult {
  return {
    sessionId: `codex-skipped-${Date.now()}`,
    skipped: true,
    skipReason:
      "Codex CLI 0.177.4 returns HTTP 502 on local Magpie /v1/responses and mutates ~/.codex telemetry; excluded from live automated runs.",
    exitCode: null,
    wallMs: 0,
    turns: 0,
    toolCalls: 0,
    realFailedToolCalls: 0,
    realRuntimeTrapHits: 0,
    rsionGetSkillCalls: 0,
    rsionGetSkillMisses: 0,
    scriptedToolCalls: 0,
    guardBlocksObserved: 0,
    rescuesObserved: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    model,
    finalText: "",
    toolHistory: []
  };
}
