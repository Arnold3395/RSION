import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoAutoApprovalOutput } from "@rsion/security";
import { RsionClient } from "@rsion/sdk-ts";
import { createStubDaemonServer, type StubDaemonServer } from "@rsion/sdk-ts/testing";
import {
  CODEX_HOOK_EVENTS,
  CODEX_HOOK_TRUST_NOTICE,
  buildCodexHookCommand,
  handleCodexHookEvent,
  inspectCodexConfig,
  installCodexHooks,
  isCodexCurlAvailable,
  parseCodexOtlpLogs,
  parseCodexOtlpTraces,
  resolveEventTimeoutMs,
  serializeCodexHookOutput,
  uninstallCodexHooks
} from "./index.js";

const openStubs: StubDaemonServer[] = [];
const openClients: RsionClient[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-codex-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function spawnWithStdin(
  command: string,
  args: string[],
  stdinText: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer | string) => {
      stdout += c.toString();
    });
    child.stderr?.on("data", (c: Buffer | string) => {
      stderr += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin?.end(stdinText);
  });
}

afterEach(async () => {
  while (openClients.length > 0) openClients.pop()!.close();
  while (openStubs.length > 0) await openStubs.pop()!.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows cleanup errors
    }
  }
});

describe("@rsion/adapter-codex — Hook Translator, Windows PS 5.1 Execution, Installer & OTLP", () => {
  it("translates all 8 Codex CLI hooks with zero auto-approval, secret redaction, and compact reset", async () => {
    const stub = await createStubDaemonServer({
      l0Content: "[Invariants] Use Node built-in node:sqlite.",
      l0AssetIds: ["a-l0"],
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-l1-cx",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "Use smol-toml for TOML validation",
          assetIds: ["a-l1-cx"],
          estimatedTokens: 10
        }
      ]
    });
    openStubs.push(stub);

    stub.addFailureRescue((req) =>
      req.outputText.includes("TOML_PARSE_ERR")
        ? {
            kind: "PostFailureRescue",
            interventionId: "int-r-cx",
            matchedErrorSignature: req.errorSignature ?? "shell:toml",
            verifiedFix: "Keep inline TOML tables strictly single-line",
            avoidDeadEnds: ["multi-line inline tables"],
            assetId: "g-toml",
            assetVersion: 1
          }
        : null
    );

    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 2000
    });
    openClients.push(client);

    const startOut = await handleCodexHookEvent(
      "SessionStart",
      { session_id: "cx-1", cwd: process.cwd(), model: "gpt-5.4" },
      client
    );
    expect(startOut.hookSpecificOutput?.additionalContext).toContain("node:sqlite");
    expect(serializeCodexHookOutput(startOut, true)).toContain("node:sqlite");

    const secret = "sk-proj-CODEXSECRETTOKEN1234567890ABCDEFGH";
    const prompt1 = await handleCodexHookEvent(
      "UserPromptSubmit",
      { session_id: "cx-1", cwd: process.cwd(), prompt: `Parse toml with ${secret}` },
      client
    );
    expect(prompt1.hookSpecificOutput?.additionalContext).toContain("smol-toml");

    // Turn 2 de-duped
    expect(
      await handleCodexHookEvent("UserPromptSubmit", { session_id: "cx-1", prompt: "next" }, client)
    ).toEqual({});

    // PreToolUse: safe command -> {} (NEVER allow); dangerous -> deny
    const safePre = await handleCodexHookEvent(
      "PreToolUse",
      { session_id: "cx-1", tool_name: "powershell", tool_input: { command: "pnpm test" } },
      client
    );
    expect(safePre).toEqual({});
    expect(assertNoAutoApprovalOutput(safePre)).toBe(true);

    const denyPre = await handleCodexHookEvent(
      "PreToolUse",
      {
        session_id: "cx-1",
        tool_name: "powershell",
        tool_input: { command: "git push --force main" }
      },
      client
    );
    expect(assertNoAutoApprovalOutput(denyPre)).toBe(true);
    expect(denyPre.hookSpecificOutput?.permissionDecision).toBe("deny");

    // PostToolUse failure -> rescue
    const postErr = await handleCodexHookEvent(
      "PostToolUse",
      {
        session_id: "cx-1",
        tool_name: "powershell",
        exit_code: 1,
        output: "TOML_PARSE_ERR: newline inside inline table"
      },
      client
    );
    expect(postErr.hookSpecificOutput?.additionalContext).toContain("strictly single-line");

    // PreCompact / PostCompact resets L1 dedup
    const preComp = await handleCodexHookEvent("PreCompact", { session_id: "cx-1" }, client);
    expect(preComp.hookSpecificOutput?.additionalContext).toContain("node:sqlite");
    const postComp = await handleCodexHookEvent("PostCompact", { session_id: "cx-1" }, client);
    expect(postComp.hookSpecificOutput?.additionalContext).toContain("node:sqlite");

    // SubagentStop & Stop
    expect(await handleCodexHookEvent("SubagentStop", { session_id: "cx-1" }, client)).toEqual({});
    expect(await handleCodexHookEvent("Stop", { session_id: "cx-1" }, client)).toEqual({});

    expect(JSON.stringify(stub.recordedRequests)).not.toContain(secret);
  });

  it("empirically executes Windows PowerShell 5.1 curl.exe hook wrapper with piped stdin JSON and clean exit 0 (#7 #3)", async () => {
    if (process.platform !== "win32" || !isCodexCurlAvailable("win32")) {
      return;
    }

    const home = makeTempDir("codex-ps51");
    const stub = await createStubDaemonServer({ l0Content: "Codex PS5.1 L0" });
    openStubs.push(stub);

    fs.writeFileSync(
      path.join(home, ".curl_auth"),
      `header = "Authorization: Bearer ${stub.authToken}"\n`,
      "utf8"
    );

    const psCmd = buildCodexHookCommand("PreToolUse", {
      transport: "curl",
      rsionHome: home,
      daemonPort: stub.port,
      platform: "win32"
    });
    expect(psCmd).toContain("curl.exe");
    expect(psCmd).toContain("'@-'");
    expect(psCmd.endsWith("; exit 0")).toBe(true);

    // 1. Live daemon: stdin JSON arrives intact, deny JSON returned, exit code 0!
    const stdinPayload = JSON.stringify({
      session_id: "ps51-sess",
      tool_name: "powershell",
      tool_input: { command: "git commit --no-verify -m nope" }
    });
    const liveRes = await spawnWithStdin(
      "powershell.exe",
      ["-NoProfile", "-Command", psCmd],
      stdinPayload
    );
    expect(liveRes.code).toBe(0);
    const liveJson = JSON.parse(liveRes.stdout.trim());
    expect(liveJson.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(assertNoAutoApprovalOutput(liveJson)).toBe(true);

    // 2. Unreachable daemon: MUST still exit 0 (never fail Codex turn!)
    const deadCmd = buildCodexHookCommand("SessionStart", {
      transport: "curl",
      rsionHome: home,
      daemonPort: 1,
      platform: "win32"
    });
    const deadRes = await spawnWithStdin(
      "powershell.exe",
      ["-NoProfile", "-Command", deadCmd],
      "{}"
    );
    expect(deadRes.code).toBe(0);
  });

  it("idempotently installs/uninstalls ~/.codex/config.toml (smol-toml valid, hooks=true, OTLP /v1/logs w/ .otlp_token) and hooks.json", () => {
    const tmp = makeTempDir("codex-install");
    const codexDir = path.join(tmp, ".codex");
    const rsionHome = path.join(tmp, ".rsion");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(rsionHome, { recursive: true });

    const masterToken = "master-admin-token-MUST-NOT-LEAK-INTO-CODEX-TOML";
    fs.writeFileSync(path.join(rsionHome, ".auth_token"), `${masterToken}\n`, "utf8");

    // Pre-existing user config.toml & hooks.json
    const originalToml = [
      'model = "gpt-5.4"',
      "",
      "[features]",
      "web_search = true",
      "",
      "[profiles.fast]",
      'model = "gpt-4o-mini"',
      ""
    ].join("\n");
    fs.writeFileSync(path.join(codexDir, "config.toml"), originalToml, "utf8");
    fs.writeFileSync(
      path.join(codexDir, "hooks.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo user-stop-hook", timeout: 3 }] }]
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const res1 = installCodexHooks({
      codexDir,
      rsionHome,
      transport: "curl",
      daemonPort: 19421,
      otlpPort: 43180
    });
    expect(res1.installed).toBe(true);
    expect(res1.updated).toBe(true);
    expect(res1.backupCreated).toBe(true);
    expect(res1.trustNotice).toBe(CODEX_HOOK_TRUST_NOTICE);
    expect(res1.otlpLogsEndpoint).toBe("http://127.0.0.1:43180/v1/logs");
    expect(res1.events).toEqual(CODEX_HOOK_EVENTS);
    expect(fs.readFileSync(path.join(codexDir, "config.toml.rsion.bak"), "utf8")).toBe(originalToml);

    // Validate generated config.toml via smol-toml round-trip!
    const rawToml = fs.readFileSync(res1.configTomlPath, "utf8");
    expect(rawToml).not.toContain("codex_hooks");
    expect(rawToml).not.toContain(masterToken);

    const otlpToken = fs.readFileSync(path.join(rsionHome, ".otlp_token"), "utf8").trim();
    expect(otlpToken).toHaveLength(64);
    expect(otlpToken).not.toBe(masterToken);
    expect(rawToml).toContain(otlpToken);

    const parsedToml = parseToml(rawToml) as Record<string, any>;
    expect(parsedToml["model"]).toBe("gpt-5.4");
    expect(parsedToml["features"]["web_search"]).toBe(true);
    expect(parsedToml["features"]["hooks"]).toBe(true);
    expect(parsedToml["profiles"]["fast"]["model"]).toBe("gpt-4o-mini");
    expect(parsedToml["otel"]["environment"]).toBe("local");
    expect(parsedToml["otel"]["exporter"]["otlp-http"]["endpoint"]).toBe(
      "http://127.0.0.1:43180/v1/logs"
    );
    expect(parsedToml["otel"]["exporter"]["otlp-http"]["protocol"]).toBe("json");
    expect(parsedToml["otel"]["exporter"]["otlp-http"]["headers"]["Authorization"]).toBe(
      `Bearer ${otlpToken}`
    );
    expect(parsedToml["otel"]["trace_exporter"]["otlp-http"]["endpoint"]).toBe(
      "http://127.0.0.1:43180/v1/traces"
    );

    // Inspect doctor check
    const inspected = inspectCodexConfig({ codexDir });
    expect(inspected.hooksInstalled).toBe(true);
    expect(inspected.featuresHooksEnabled).toBe(true);
    expect(inspected.deprecatedCodexHooksPresent).toBe(false);
    expect(inspected.otelLogsConfigured).toBe(true);
    expect(inspected.trustNotice).toBe(CODEX_HOOK_TRUST_NOTICE);

    // Idempotent second install
    const res2 = installCodexHooks({
      codexDir,
      rsionHome,
      transport: "curl",
      daemonPort: 19421,
      otlpPort: 43180
    });
    expect(res2.updated).toBe(false);
    expect(res2.backupCreated).toBe(false);

    // Uninstall removes ONLY RSION hooks & OTLP exporters, preserving user config & hooks
    const un = uninstallCodexHooks({ codexDir, otlpPort: 43180 });
    expect(un.removedHooks).toBe(true);
    expect(un.removedCount).toBe(CODEX_HOOK_EVENTS.length);
    expect(un.removedOtelConfig).toBe(true);

    const afterHooks = JSON.parse(fs.readFileSync(res1.hooksPath, "utf8")) as Record<string, any>;
    expect(afterHooks["hooks"]["Stop"]).toHaveLength(1);
    expect(afterHooks["hooks"]["Stop"][0].hooks[0].command).toBe("echo user-stop-hook");

    const afterToml = parseToml(fs.readFileSync(res1.configTomlPath, "utf8")) as Record<string, any>;
    expect(afterToml["model"]).toBe("gpt-5.4");
    expect(afterToml["otel"]?.["exporter"]).toBeUndefined();
  });

  it("parses AT-13 Codex OTLP /v1/logs and /v1/traces fixtures keyed on event.name with mandatory secret redaction", () => {
    const secretKey = "sk-ant-api03-OTLPSECRETKEY1234567890ABCDEFGHIJKL";
    const dsnSecret = "postgres://admin:TopSecret99@db.corp.internal:5432/prod";

    const otlpLogsFixture = {
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "codex-cli" } }]
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: "1766448000000000000",
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.sse_event" } },
                    { key: "conversation.id", value: { stringValue: "conv-at13-1" } },
                    { key: "model", value: { stringValue: "gpt-5.4" } },
                    { key: "input_token_count", value: { intValue: "4200" } },
                    { key: "output_token_count", value: { intValue: "380" } },
                    { key: "cached_token_count", value: { intValue: "3600" } },
                    { key: "duration_ms", value: { doubleValue: 412.5 } }
                  ]
                },
                {
                  timeUnixNano: "1766448001000000000",
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.user_prompt" } },
                    { key: "conversation.id", value: { stringValue: "conv-at13-1" } },
                    { key: "prompt", value: { stringValue: `Connect using ${dsnSecret}` } }
                  ]
                },
                {
                  timeUnixNano: "1766448002000000000",
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.tool_decision" } },
                    { key: "conversation.id", value: { stringValue: "conv-at13-1" } },
                    { key: "call_id", value: { stringValue: "call-9" } },
                    { key: "tool_name", value: { stringValue: "powershell" } },
                    { key: "decision", value: { stringValue: "approved" } }
                  ]
                },
                {
                  timeUnixNano: "1766448003000000000",
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.tool_result" } },
                    { key: "conversation.id", value: { stringValue: "conv-at13-1" } },
                    { key: "call_id", value: { stringValue: "call-9" } },
                    { key: "tool_name", value: { stringValue: "powershell" } },
                    { key: "success", value: { boolValue: false } },
                    { key: "exit_code", value: { intValue: "1" } },
                    { key: "duration_ms", value: { intValue: "95" } },
                    { key: "output", value: { stringValue: `Auth failed for ${secretKey}` } }
                  ]
                }
              ]
            }
          ]
        }
      ]
    };

    const parsedLogs = parseCodexOtlpLogs(otlpLogsFixture);
    expect(parsedLogs.sessionIds).toEqual(["conv-at13-1"]);
    expect(parsedLogs.usageMetrics).toHaveLength(1);
    expect(parsedLogs.usageMetrics[0]).toMatchObject({
      sessionId: "conv-at13-1",
      model: "gpt-5.4",
      inputTokens: 4200,
      outputTokens: 380,
      cachedTokens: 3600
    });
    expect(parsedLogs.toolDecisions).toHaveLength(1);
    expect(parsedLogs.events).toHaveLength(3);

    const promptEv = parsedLogs.events.find((e) => e.type === "UserIntentOrSteering");
    const actionEv = parsedLogs.events.find((e) => e.type === "AgentAction");
    const obsEv = parsedLogs.events.find((e) => e.type === "EnvironmentObservation");
    expect(promptEv?.type).toBe("UserIntentOrSteering");
    expect(actionEv?.type).toBe("AgentAction");
    expect(obsEv?.type).toBe("EnvironmentObservation");
    if (obsEv?.type === "EnvironmentObservation") {
      expect(obsEv.status).toBe("error");
      expect(obsEv.errorSignature).toMatch(/^shell:[a-f0-9]{16}$/);
    }

    // Zero plaintext secrets survive OTLP ingestion!
    const serialized = JSON.stringify(parsedLogs);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain("TopSecret99");

    // Optional /v1/traces parser
    const parsedTraces = parseCodexOtlpTraces({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  spanId: "sp-1",
                  name: "codex.turn",
                  startTimeUnixNano: "1766448000000000000",
                  endTimeUnixNano: "1766448000500000000",
                  attributes: [
                    { key: "conversation.id", value: { stringValue: "conv-trace-1" } },
                    { key: "gen_ai.request.model", value: { stringValue: "gpt-5.4" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: 1000 } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: 200 } },
                    { key: "tool_name", value: { stringValue: "bash" } },
                    { key: "output", value: { stringValue: `err ${secretKey}` } }
                  ],
                  status: { code: 2, message: "command failed" }
                }
              ]
            }
          ]
        }
      ]
    });
    expect(parsedTraces.usageMetrics).toHaveLength(1);
    expect(parsedTraces.events).toHaveLength(1);
    expect(JSON.stringify(parsedTraces)).not.toContain(secretKey);
  });

  it("skips SkillDispatch entries already covered by WarmStartPacket.assetIds to prevent L1 body duplication", async () => {
    const stub = await createStubDaemonServer({
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-core-l1",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "<rsion_context>\nCODEX_UNIQUE_SKILL_BODY\n</rsion_context>",
          assetIds: ["sk-1"],
          estimatedTokens: 16
        },
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-1",
          mode: "full_body",
          skillId: "sk-1",
          slug: "release",
          name: "Release",
          description: "Release flow",
          body: "CODEX_UNIQUE_SKILL_BODY"
        },
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-2",
          mode: "index_only",
          skillId: "sk-2",
          slug: "lint",
          name: "Lint",
          description: "CODEX_EXTRA_SKILL"
        }
      ]
    });
    openStubs.push(stub);

    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 2000
    });
    openClients.push(client);

    const out = await handleCodexHookEvent(
      "UserPromptSubmit",
      { session_id: "cx-dedup", cwd: process.cwd(), prompt: "run release" },
      client
    );
    const ctxText = out.hookSpecificOutput?.additionalContext ?? "";
    expect(ctxText.match(/CODEX_UNIQUE_SKILL_BODY/g)).toHaveLength(1);
    expect(ctxText).toContain("CODEX_EXTRA_SKILL");
  });

  it("applies tiered curl --max-time flags (0.045 PreToolUse, 0.150 SessionStart/Prompt/PreCompact, 0.100 PostToolUse/Stop) and keeps clean PostToolUse lightweight", async () => {
    expect(resolveEventTimeoutMs("PreToolUse", undefined, {})).toBe(45);
    expect(resolveEventTimeoutMs("SessionStart", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("UserPromptSubmit", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PreCompact", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PostToolUse", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("Stop", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("SessionStart", 45, { RSION_HOOK_TIMEOUT_MS: "300" })).toBe(45);
    expect(resolveEventTimeoutMs("PreToolUse", undefined, { RSION_HOOK_TIMEOUT_MS: "300" })).toBe(300);

    const home = makeTempDir("codex-tiers");
    for (const platform of ["win32", "linux"] as const) {
      expect(
        buildCodexHookCommand("PreToolUse", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.045");
      expect(
        buildCodexHookCommand("SessionStart", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.150");
      expect(
        buildCodexHookCommand("UserPromptSubmit", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.150");
      expect(
        buildCodexHookCommand("PreCompact", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.150");
      expect(
        buildCodexHookCommand("PostToolUse", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.100");
      expect(
        buildCodexHookCommand("Stop", { transport: "curl", rsionHome: home, platform })
      ).toContain("--max-time 0.100");
    }

    const stub = await createStubDaemonServer();
    openStubs.push(stub);
    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 2000
    });
    openClients.push(client);

    const noisyClean = "CODEX_LOG_LINE ".repeat(4500);
    const cleanRes = await handleCodexHookEvent(
      "PostToolUse",
      {
        session_id: "cx-tier-1",
        cwd: process.cwd(),
        tool_name: "powershell",
        exit_code: 0,
        output: noisyClean
      },
      client
    );
    expect(cleanRes).toEqual({});
    const recorded = stub.recordedRequests.filter((r) => r.path === "/v1/fastpath/post-action").at(-1);
    expect(((recorded?.body as Record<string, unknown>)["outputText"] as string).length).toBe(
      noisyClean.length
    );
  });

  it("supports native win32 rsion-hook.exe transport in buildCodexHookCommand, installCodexHooks, and inspectCodexConfig", () => {
    const dir = makeTempDir("codex-native");
    const codexDir = path.join(dir, ".codex");
    const rsionHome = path.join(dir, ".rsion");
    const fakeBin = path.join(rsionHome, "bin", "rsion-hook.exe");
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, "MZ", "utf8");

    const cmd = buildCodexHookCommand("PreToolUse", {
      transport: "native",
      rsionHome,
      nativeHookBinPath: fakeBin,
      platform: "win32"
    });
    expect(cmd).toContain("rsion-hook.exe");
    expect(cmd).toContain("codex PreToolUse");

    const installed = installCodexHooks({
      codexDir,
      rsionHome,
      transport: "native",
      nativeHookBinPath: fakeBin,
      platform: "win32"
    });
    expect(installed.transport).toBe("native");

    const inspected = inspectCodexConfig({ codexDir });
    expect(inspected.hooksInstalled).toBe(true);
    expect(inspected.transport).toBe("native");
    expect(inspected.hooksEvents).toHaveLength(CODEX_HOOK_EVENTS.length);
  });
});
