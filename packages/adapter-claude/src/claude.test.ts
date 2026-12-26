import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoAutoApprovalOutput } from "@rsion/security";
import { RsionClient } from "@rsion/sdk-ts";
import { createStubDaemonServer, type StubDaemonServer } from "@rsion/sdk-ts/testing";
import {
  CLAUDE_HOOK_EVENTS,
  buildClaudeHookCommand,
  ensureCurlAuthFile,
  handleClaudeHookEvent,
  inspectClaudeHooks,
  installClaudeHooks,
  isCurlAvailable,
  resolveDefaultClaudeHookFastPath,
  resolveEventTimeoutMs,
  runHookFast,
  tryDebouncedDaemonSpawn,
  uninstallClaudeHooks
} from "./index.js";

function spawnWithStdin(
  command: string,
  args: string[],
  options: { shell?: boolean; env?: NodeJS.ProcessEnv },
  stdinText: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      windowsHide: true
    });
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

const openStubs: StubDaemonServer[] = [];
const openClients: RsionClient[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-claude-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openClients.length > 0) openClients.pop()!.close();
  while (openStubs.length > 0) await openStubs.pop()!.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows locks
    }
  }
});

describe("@rsion/adapter-claude — Hook Translator, hook-fast & Installer", () => {
  it("translates all 8 Claude Code hook events with zero auto-approval and secret redaction", async () => {
    const stub = await createStubDaemonServer({
      l0Content: "[Invariants] Use pnpm build before vitest.",
      l0AssetIds: ["a-l0"],
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-l1",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "Avoid deleting pnpm-lock.yaml",
          assetIds: ["a-l1"],
          estimatedTokens: 10
        }
      ]
    });
    openStubs.push(stub);

    stub.addFailureRescue((req) =>
      req.outputText.includes("EPERM")
        ? {
            kind: "PostFailureRescue",
            interventionId: "int-r1",
            matchedErrorSignature: req.errorSignature ?? "shell:abc",
            verifiedFix: "Retry pnpm install after releasing file lock",
            avoidDeadEnds: ["rm -rf node_modules"],
            assetId: "g-eperm",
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

    // 1. SessionStart
    const startOut = await handleClaudeHookEvent(
      "SessionStart",
      { session_id: "c-1", cwd: process.cwd(), source: "startup", model: "claude-sonnet-4-6" },
      client
    );
    expect(assertNoAutoApprovalOutput(startOut)).toBe(true);
    expect(startOut.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(startOut.hookSpecificOutput?.additionalContext).toContain("Use pnpm build before vitest.");

    // 2. UserPromptSubmit (with secret -> redacted before reaching daemon)
    const secret = "sk-ant-api03-SECRETTOKEN1234567890ABCDEFGHIJKLM";
    const prompt1 = await handleClaudeHookEvent(
      "UserPromptSubmit",
      { session_id: "c-1", cwd: process.cwd(), prompt: `Fix build using ${secret}` },
      client
    );
    expect(prompt1.hookSpecificOutput?.additionalContext).toContain("Avoid deleting pnpm-lock.yaml");

    // Per-session L1 de-dup suppresses repeat on turn 2
    const prompt2 = await handleClaudeHookEvent(
      "UserPromptSubmit",
      { session_id: "c-1", cwd: process.cwd(), prompt: "next prompt" },
      client
    );
    expect(prompt2).toEqual({});

    // 3. PreToolUse: safe command -> {} (NEVER permissionDecision: "allow")
    const allowOut = await handleClaudeHookEvent(
      "PreToolUse",
      { session_id: "c-1", cwd: process.cwd(), tool_name: "Bash", tool_input: { command: "pnpm test" } },
      client
    );
    expect(allowOut).toEqual({});
    expect(assertNoAutoApprovalOutput(allowOut)).toBe(true);

    // PreToolUse: Constitution block -> permissionDecision: "deny"
    const denyOut = await handleClaudeHookEvent(
      "PreToolUse",
      {
        session_id: "c-1",
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "git commit --no-verify -m bypass" }
      },
      client
    );
    expect(assertNoAutoApprovalOutput(denyOut)).toBe(true);
    expect(denyOut.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(denyOut.hookSpecificOutput?.permissionDecisionReason).toContain("CONST_NO_SKIP_HOOKS");

    // 4. PostToolUse -> {}
    const postOk = await handleClaudeHookEvent(
      "PostToolUse",
      {
        session_id: "c-1",
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
        tool_response: "All tests passed"
      },
      client
    );
    expect(postOk).toEqual({});

    // 4b. PostToolUse with structured non-zero exitCode & nested session.model propagates status="error" + model
    await handleClaudeHookEvent(
      "PostToolUse",
      {
        session_id: "c-1",
        cwd: process.cwd(),
        session: { model: "claude-haiku-5-5" },
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_response: { stdout: "ERR", exitCode: 1 }
      },
      client
    );
    const postErrReq = stub.recordedRequests
      .filter((r) => r.path === "/v1/fastpath/post-action")
      .at(-1);
    const postErrBody = postErrReq?.body as Record<string, unknown>;
    expect(postErrBody["status"]).toBe("error");
    expect(postErrBody["exitCode"]).toBe(1);
    expect((postErrBody["scopeInput"] as Record<string, unknown>)?.["backboneModel"]).toBe(
      "claude-haiku-5-5"
    );

    // 5. PostToolUseFailure -> rescue context
    const postFail = await handleClaudeHookEvent(
      "PostToolUseFailure",
      {
        session_id: "c-1",
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "pnpm install" },
        error: "EPERM: operation not permitted"
      },
      client
    );
    expect(postFail.hookSpecificOutput?.hookEventName).toBe("PostToolUseFailure");
    expect(postFail.hookSpecificOutput?.additionalContext).toContain("Retry pnpm install");

    // 6. PreCompact resets L1 dedup
    const compactOut = await handleClaudeHookEvent("PreCompact", { session_id: "c-1" }, client);
    expect(compactOut.hookSpecificOutput?.additionalContext).toContain("Use pnpm build before vitest.");

    // 7. Stop / SessionEnd
    expect(await handleClaudeHookEvent("Stop", { session_id: "c-1" }, client)).toEqual({});
    expect(await handleClaudeHookEvent("SessionEnd", { session_id: "c-1" }, client)).toEqual({});

    // Zero plaintext secret reached daemon
    expect(JSON.stringify(stub.recordedRequests)).not.toContain(secret);
  });

  it("runs hook-fast cleanly with 45ms fail-open, debounced spawn lock, and empirical Windows shell exit-0 check", async () => {
    const home = makeTempDir("claude-home");
    const stub = await createStubDaemonServer({ l0Content: "Hook-fast L0 context" });
    openStubs.push(stub);

    fs.writeFileSync(path.join(home, ".auth_token"), `${stub.authToken}\n`, "utf8");
    fs.writeFileSync(path.join(home, "rsiond.pid"), JSON.stringify({ pid: process.pid, port: stub.port }), "utf8");

    // 1. In-process runHookFast succeeds against stub daemon
    const ok = await runHookFast({
      host: "claude",
      event: "SessionStart",
      stdinText: JSON.stringify({ session_id: "hf-1", cwd: process.cwd() }),
      rsionHome: home,
      timeoutMs: 2000
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.failOpen).toBe(false);
    expect(JSON.parse(ok.stdout).hookSpecificOutput.additionalContext).toBe("Hook-fast L0 context");

    // 2. Hard 45ms fail-open when daemon stalls
    stub.setLatencyMs(180);
    const stalled = await runHookFast({
      host: "claude",
      event: "PreToolUse",
      stdinText: JSON.stringify({ session_id: "hf-1", tool_name: "Bash", tool_input: { command: "echo hi" } }),
      rsionHome: home,
      timeoutMs: 45
    });
    expect(stalled.exitCode).toBe(0);
    expect(stalled.failOpen).toBe(true);
    expect(stalled.stdout).toBe("{}");
    stub.setLatencyMs(0);

    // 3. Empirical shell stdin + exit-0 verification for curl transport (#7 #3)
    if (isCurlAvailable(process.platform)) {
      ensureCurlAuthFile(home, stub.authToken);
      const liveCmd = buildClaudeHookCommand("PreToolUse", {
        transport: "curl",
        rsionHome: home,
        daemonPort: stub.port,
        platform: process.platform
      });
      const payload = JSON.stringify({
        session_id: "hf-curl",
        tool_name: "Bash",
        tool_input: { command: "git commit --no-verify -m x" }
      });

      const liveRes = await spawnWithStdin(liveCmd, [], { shell: true }, payload);
      expect(liveRes.code).toBe(0);
      const parsedLive = JSON.parse(liveRes.stdout.trim());
      expect(parsedLive.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(assertNoAutoApprovalOutput(parsedLive)).toBe(true);

      // Unreachable port MUST still exit 0 (never exit 2 / false BLOCK!)
      const deadCmd = buildClaudeHookCommand("SessionStart", {
        transport: "curl",
        rsionHome: home,
        daemonPort: 1,
        platform: process.platform
      });
      const deadRes = await spawnWithStdin(deadCmd, [], { shell: true }, "{}");
      expect(deadRes.code).toBe(0);
    }

    // 4. Empirical child-process execution of built `dist/hook-fast.js` with stdin + exit 0
    const distHookFast = path.resolve(
      path.dirname(resolveDefaultClaudeHookFastPath()),
      "..",
      "dist",
      "hook-fast.js"
    );
    if (fs.existsSync(distHookFast)) {
      const nodeRes = await spawnWithStdin(
        process.execPath,
        [distHookFast, "claude", "SessionStart"],
        { env: { ...process.env, RSION_HOME: home, RSION_HOOK_TIMEOUT_MS: "2000" } },
        JSON.stringify({ session_id: "hf-node-cli", cwd: process.cwd() })
      );
      expect(nodeRes.code).toBe(0);
      expect(JSON.parse(nodeRes.stdout.trim()).hookSpecificOutput.additionalContext).toBe(
        "Hook-fast L0 context"
      );
    }

    // 5. Auto-spawn honors RSION_NO_AUTO_SPAWN & privileged port guard, and debounces repeated spawns
    const fakeDaemonBin = path.join(home, "noop-daemon.mjs");
    fs.writeFileSync(fakeDaemonBin, "process.exit(0);\n", "utf8");
    expect(
      tryDebouncedDaemonSpawn(home, fakeDaemonBin, { RSION_NO_AUTO_SPAWN: "1" })
    ).toBe(false);
    expect(
      tryDebouncedDaemonSpawn(home, fakeDaemonBin, { RSION_DAEMON_PORT: "1" })
    ).toBe(false);
    const firstSpawn = tryDebouncedDaemonSpawn(home, fakeDaemonBin);
    const secondSpawn = tryDebouncedDaemonSpawn(home, fakeDaemonBin);
    expect(firstSpawn).toBe(true);
    expect(secondSpawn).toBe(false);
  });

  it("idempotently installs and uninstalls Claude settings.json while preserving existing user hooks", () => {
    const tmp = makeTempDir("claude-settings");
    const settingsPath = path.join(tmp, ".claude", "settings.json");
    const rsionHome = path.join(tmp, ".rsion");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.mkdirSync(rsionHome, { recursive: true });
    fs.writeFileSync(path.join(rsionHome, ".auth_token"), "tok-claude-123\n", "utf8");

    // Seed pre-existing user hooks & settings
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo user-custom-hook", timeout: 3 }]
              }
            ]
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const res1 = installClaudeHooks({
      settingsPath,
      rsionHome,
      transport: "curl",
      daemonPort: 19421
    });
    expect(res1.installed).toBe(true);
    expect(res1.updated).toBe(true);
    expect(res1.events).toEqual(CLAUDE_HOOK_EVENTS);
    expect(fs.existsSync(path.join(rsionHome, ".curl_auth"))).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, any>;
    expect(parsed["theme"]).toBe("dark");
    // User hook preserved alongside RSION hook
    expect(parsed["hooks"]["PreToolUse"]).toHaveLength(2);
    expect(parsed["hooks"]["PreToolUse"][0].hooks[0].command).toBe("echo user-custom-hook");
    expect(parsed["hooks"]["PreToolUse"][1].hooks[0].timeout).toBe(5);
    expect(parsed["hooks"]["PreToolUse"][1].hooks[0].command).toContain("|| exit 0");

    // Idempotent second install
    const res2 = installClaudeHooks({
      settingsPath,
      rsionHome,
      transport: "curl",
      daemonPort: 19421
    });
    expect(res2.updated).toBe(false);

    const inspected = inspectClaudeHooks({ settingsPath });
    expect(inspected.installed).toBe(true);
    expect(inspected.events).toHaveLength(CLAUDE_HOOK_EVENTS.length);
    expect(inspected.transport).toBe("curl");

    // Uninstall removes ONLY RSION hooks, keeping user hook and theme
    const un = uninstallClaudeHooks({ settingsPath });
    expect(un.removed).toBe(true);
    expect(un.removedCount).toBe(CLAUDE_HOOK_EVENTS.length);
    const afterUn = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, any>;
    expect(afterUn["theme"]).toBe("dark");
    expect(afterUn["hooks"]["PreToolUse"]).toHaveLength(1);
    expect(afterUn["hooks"]["PreToolUse"][0].hooks[0].command).toBe("echo user-custom-hook");
    expect(inspectClaudeHooks({ settingsPath }).installed).toBe(false);
  });

  it("skips SkillDispatch entries already covered by WarmStartPacket.assetIds to prevent L1 body duplication", async () => {
    const stub = await createStubDaemonServer({
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-core-l1",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "<rsion_context>\nCLAUDE_UNIQUE_SKILL_BODY\n</rsion_context>",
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
          body: "CLAUDE_UNIQUE_SKILL_BODY"
        },
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-2",
          mode: "index_only",
          skillId: "sk-2",
          slug: "lint",
          name: "Lint",
          description: "CLAUDE_EXTRA_SKILL"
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

    const out = await handleClaudeHookEvent(
      "UserPromptSubmit",
      { session_id: "c-dedup", cwd: process.cwd(), prompt: "run release" },
      client
    );
    const ctxText = out.hookSpecificOutput?.additionalContext ?? "";
    expect(ctxText.match(/CLAUDE_UNIQUE_SKILL_BODY/g)).toHaveLength(1);
    expect(ctxText).toContain("CLAUDE_EXTRA_SKILL");
  });

  it("enforces tiered event timeouts (45ms PreToolUse, 150ms SessionStart/Prompt/PreCompact, 100ms Post/Stop) with clean overrides and lightweight clean PostToolUse", async () => {
    expect(resolveEventTimeoutMs("PreToolUse", undefined, {})).toBe(45);
    expect(resolveEventTimeoutMs("SessionStart", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("UserPromptSubmit", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PreCompact", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PostToolUse", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("PostToolUseFailure", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("Stop", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("SessionEnd", undefined, {})).toBe(100);

    expect(resolveEventTimeoutMs("SessionStart", 45, { RSION_HOOK_TIMEOUT_MS: "250" })).toBe(45);
    expect(resolveEventTimeoutMs("PreToolUse", undefined, { RSION_HOOK_TIMEOUT_MS: "250" })).toBe(250);

    const home = makeTempDir("claude-tiers");
    expect(
      buildClaudeHookCommand("PreToolUse", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.045");
    expect(
      buildClaudeHookCommand("SessionStart", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.150");
    expect(
      buildClaudeHookCommand("UserPromptSubmit", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.150");
    expect(
      buildClaudeHookCommand("PreCompact", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.150");
    expect(
      buildClaudeHookCommand("PostToolUse", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.100");
    expect(
      buildClaudeHookCommand("PostToolUseFailure", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.100");
    expect(
      buildClaudeHookCommand("Stop", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.100");
    expect(
      buildClaudeHookCommand("SessionEnd", { transport: "curl", rsionHome: home, platform: "linux" })
    ).toContain("--max-time 0.100");

    // Clean PostToolUse preserves full safeResp for telemetry/noise detection and returns `{}` fast
    const stub = await createStubDaemonServer();
    openStubs.push(stub);
    stub.addFailureRescue((req) =>
      req.outputText.includes("EPERM_POST_CLAUDE")
        ? {
            kind: "PostFailureRescue",
            interventionId: "int-post-rescue",
            matchedErrorSignature: req.errorSignature ?? "shell:post",
            verifiedFix: "Use clean retry",
            avoidDeadEnds: [],
            assetId: "g-post",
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

    const noisyClean = "LINE_NOISE ".repeat(5000);
    const cleanOut = await handleClaudeHookEvent(
      "PostToolUse",
      {
        session_id: "c-tier-1",
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "cat big.log" },
        tool_response: noisyClean
      },
      client
    );
    expect(cleanOut).toEqual({});
    const cleanReq = stub.recordedRequests.filter((r) => r.path === "/v1/fastpath/post-action").at(-1);
    expect(((cleanReq?.body as Record<string, unknown>)["outputText"] as string).length).toBe(
      noisyClean.length
    );

    const errOut = await handleClaudeHookEvent(
      "PostToolUse",
      {
        session_id: "c-tier-1",
        cwd: process.cwd(),
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
        tool_response: { stdout: "EPERM_POST_CLAUDE", exitCode: 1 }
      },
      client
    );
    expect(errOut.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(errOut.hookSpecificOutput?.additionalContext).toContain("Use clean retry");
  });

  it("supports native win32 rsion-hook.exe transport in buildClaudeHookCommand, installClaudeHooks, and inspectClaudeHooks", () => {
    const dir = makeTempDir("claude-native");
    const fakeBin = path.join(dir, "rsion-home", "bin", "rsion-hook.exe");
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, "MZ", "utf8");

    const cmd = buildClaudeHookCommand("PreToolUse", {
      transport: "native",
      rsionHome: path.join(dir, "rsion-home"),
      nativeHookBinPath: fakeBin,
      platform: "win32"
    });
    expect(cmd).toContain("rsion-hook.exe");
    expect(cmd).toContain("claude PreToolUse");

    const settingsPath = path.join(dir, "settings.json");
    const installed = installClaudeHooks({
      settingsPath,
      rsionHome: path.join(dir, "rsion-home"),
      transport: "native",
      nativeHookBinPath: fakeBin,
      platform: "win32"
    });
    expect(installed.transport).toBe("native");

    const inspected = inspectClaudeHooks({ settingsPath });
    expect(inspected.installed).toBe(true);
    expect(inspected.transport).toBe("native");
    expect(inspected.events).toHaveLength(CLAUDE_HOOK_EVENTS.length);
  });
});
