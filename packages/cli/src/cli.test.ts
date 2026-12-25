import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startRsionDaemon, type RsionDaemonHandle } from "@rsion/daemon";
import { loadRsionConfig } from "@rsion/storage";
import { DualLayerAssetSchema, RsionConfigSchema } from "@rsion/uhal";
import {
  resolveCliHookFastPath,
  resolveEventTimeoutMs,
  runCli,
  runCliHookFast,
  type CliExecutionContext
} from "./index.js";

const tempDirs: string[] = [];
const openDaemons: RsionDaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-cli-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  ctx: CliExecutionContext
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    ...ctx,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    }
  });
  return { code, stdout, stderr };
}

function spawnWithStdin(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdinText: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, windowsHide: true });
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
  while (openDaemons.length > 0) {
    await openDaemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows locks
    }
  }
});

describe("@rsion/cli — Init, Attach/Detach, Governance (AT-18), Read-Only Fallback & Daemon", () => {
  it("runs init, attach all, doctor, and detach all cleanly inside isolated temp dirs without touching $HOME or .gitignore", async () => {
    const sandbox = makeTempDir("init-attach");
    const rsionHome = path.join(sandbox, ".rsion");
    const repoDir = path.join(sandbox, "repo");
    const piAgentDir = path.join(sandbox, ".pi", "agent");
    const claudeSettingsPath = path.join(sandbox, ".claude", "settings.json");
    const codexDir = path.join(sandbox, ".codex");
    fs.mkdirSync(repoDir, { recursive: true });

    // Initialize temp git repo with tracked .gitignore
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");

    const baseCtx: CliExecutionContext = {
      cwd: repoDir,
      rsionHome,
      env: { RSION_HOME: rsionHome, OPENAI_API_KEY: "test-key-present", ANTHROPIC_API_KEY: "test-key-present" },
      piAgentDir,
      claudeSettingsPath,
      codexDir
    };

    // 1. rsion init (pure Cloud API Tier 1/2 config, zero Ollama)
    const initRes = await execCli(
      [
        "init",
        "--dir",
        repoDir,
        "--tier1-provider",
        "openai",
        "--tier1-model",
        "gpt-4o-mini",
        "--tier2-provider",
        "anthropic",
        "--tier2-model",
        "claude-sonnet-4-6",
        "--daily-cap",
        "1.5",
        "--monthly-cap",
        "20",
        "--json"
      ],
      baseCtx
    );
    expect(initRes.code).toBe(0);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson.ok).toBe(true);
    expect(initJson.tokensReady.authToken).toBe(true);
    expect(initJson.tokensReady.otlpToken).toBe(true);
    expect(initJson.gitInfoExcludeUpdated).toBe(true);

    // .gitignore must remain 100% untouched; .git/info/exclude must be updated
    expect(fs.readFileSync(path.join(repoDir, ".gitignore"), "utf8")).toBe("node_modules/\n");
    expect(fs.readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8")).toContain(
      ".agents/skills/rsion-*/"
    );

    const cfg = loadRsionConfig(rsionHome);
    expect(cfg.reflection.tier1.provider).toBe("openai");
    expect(cfg.reflection.tier2.provider).toBe("anthropic");
    expect(cfg.budget.dailyUsdCap).toBe(1.5);
    expect(cfg.budget.monthlyUsdCap).toBe(20);
    expect(cfg.proxy.upstreams.anthropic).toBe("https://api.anthropic.com");

    // 2. rsion attach all (prints Codex /hooks trust notice & exact BASE_URL env lines!)
    const attachRes = await execCli(["attach", "all", "--transport", "node"], baseCtx);
    expect(attachRes.code).toBe(0);
    expect(attachRes.stdout).toContain("Run /hooks in Codex CLI once to approve RSION hooks");
    expect(attachRes.stdout).toContain("OPENAI_BASE_URL=http://127.0.0.1:19420/v1/openai");
    expect(attachRes.stdout).toContain("ANTHROPIC_BASE_URL=http://127.0.0.1:19420/v1/anthropic");
    expect(attachRes.stdout).not.toContain("/v1/v1/");
    expect(attachRes.stdout).toContain("GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:19420/v1/gemini");

    // 3. rsion doctor --json verifies Node >=22.5, node:sqlite FTS5+trigram, tokens, all 3 hosts + Codex notice
    const docRes = await execCli(["doctor", "--json"], baseCtx);
    expect(docRes.code).toBe(0);
    const docJson = JSON.parse(docRes.stdout);
    expect(docJson.ok).toBe(true);
    expect(docJson.checks.find((c: { name: string }) => c.name === "node_version").status).toBe("ok");
    expect(docJson.checks.find((c: { name: string }) => c.name === "node_sqlite_fts5").status).toBe("ok");
    expect(docJson.checks.find((c: { name: string }) => c.name === "host_pi").status).toBe("ok");
    expect(docJson.checks.find((c: { name: string }) => c.name === "host_claude").status).toBe("ok");
    expect(docJson.checks.find((c: { name: string }) => c.name === "host_codex").status).toBe("ok");
    expect(docJson.notices).toContain("Run /hooks in Codex CLI once to approve RSION hooks");

    // 4. rsion detach all cleanly uninstalls all 3 hosts
    const detachRes = await execCli(["detach", "all", "--json"], baseCtx);
    expect(detachRes.code).toBe(0);
    const detachJson = JSON.parse(detachRes.stdout);
    expect(detachJson.detached.pi.removed).toBe(true);
    expect(detachJson.detached.claude.removed).toBe(true);
    expect(detachJson.detached.codex.removedHooks).toBe(true);
  });

  it("exercises full AT-18 governance suite against a live rsiond AND read-only SQLite fallback when stopped", async () => {
    const sandbox = makeTempDir("gov");
    const rsionHome = path.join(sandbox, ".rsion");
    const projectId = "custom:cli-gov-demo";

    const daemonConfig = RsionConfigSchema.parse({
      daemon: { port: 0, otlpPort: 0 },
      reflection: {
        tier1: { provider: "mock", model: "mock-tier1" },
        tier2: { provider: "mock", model: "mock-tier2" }
      }
    });

    const daemon = await startRsionDaemon({
      rsionHome,
      config: daemonConfig,
      port: 0,
      otlpPort: 0,
      writePid: true
    });
    openDaemons.push(daemon);

    // Seed project + 2 versions of an asset so inspect/diff/pin/mute/rollback/purge all have real data
    daemon.store.upsertProject({
      projectId,
      resolverType: "explicit_tag",
      driftAnchors: {}
    });
    const now = Date.now();
    const baseAsset = DualLayerAssetSchema.parse({
      assetId: "asset-cli-1",
      projectId,
      assetType: "strategy_gene",
      slug: "build-before-test",
      nicheBucket: "shell:build_test",
      status: "active",
      version: 1,
      policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "strategy_gene",
        title: "Build before Vitest v1",
        summary: "Compile composite workspace packages before running tests",
        triggerCategories: ["shell"],
        triggerKeywords: ["vitest"],
        actionPolicy: {
          mode: "advise",
          rule: "Run pnpm build first",
          verifiedFix: "Execute `pnpm exec tsc -b && pnpm test`"
        },
        verificationContract: {
          verifierIds: ["cli_code_git"],
          expectedSignal: "vitest exits 0"
        }
      },
      confidence: 0.88,
      createdAt: now,
      updatedAt: now
    });
    daemon.store.upsertAsset(baseAsset, { changeReason: "initial_seed" });
    daemon.store.upsertAsset(
      {
        ...baseAsset,
        version: 2,
        confidence: 0.94,
        portableCore: {
          ...baseAsset.portableCore,
          title: "Build before Vitest v2"
        },
        updatedAt: now + 100
      },
      { changeReason: "improve_title", parentRevId: undefined }
    );

    const liveCtx: CliExecutionContext = {
      cwd: sandbox,
      rsionHome,
      env: { RSION_HOME: rsionHome }
    };

    // status & list & inspect & diff
    const stLive = await execCli(["status", "--json"], liveCtx);
    expect(stLive.code).toBe(0);
    expect(JSON.parse(stLive.stdout).running).toBe(true);

    const listLive = await execCli(["list", "--project", projectId, "--json"], liveCtx);
    expect(listLive.code).toBe(0);
    expect(JSON.parse(listLive.stdout).assets).toHaveLength(1);

    const inspectLive = await execCli(["inspect", "build-before-test", "--revisions", "--json"], liveCtx);
    expect(inspectLive.code).toBe(0);
    const inspected = JSON.parse(inspectLive.stdout);
    expect(inspected.asset.assetId).toBe("asset-cli-1");
    expect(inspected.revisions.length).toBeGreaterThanOrEqual(2);

    // Missing asset -> exit code 2 (TECH_SPEC §12)
    expect((await execCli(["inspect", "does-not-exist"], liveCtx)).code).toBe(2);

    const diffLive = await execCli(["diff", "asset-cli-1", "--from", "1", "--to", "2", "--json"], liveCtx);
    expect(diffLive.code).toBe(0);
    const diffJson = JSON.parse(diffLive.stdout);
    expect(diffJson.fromVersion).toBe(1);
    expect(diffJson.toVersion).toBe(2);

    // pin / unpin / mute / unmute
    expect(JSON.parse((await execCli(["pin", "asset-cli-1", "--json"], liveCtx)).stdout).asset.pinned).toBe(true);
    expect(JSON.parse((await execCli(["unpin", "asset-cli-1", "--json"], liveCtx)).stdout).asset.pinned).toBe(false);
    expect(JSON.parse((await execCli(["mute", "asset-cli-1", "--json"], liveCtx)).stdout).asset.muted).toBe(true);
    expect(JSON.parse((await execCli(["unmute", "asset-cli-1", "--json"], liveCtx)).stdout).asset.muted).toBe(false);

    // rollback --to 1 -> creates monotonic v3 restoring v1 title
    const rbLive = await execCli(["rollback", "asset-cli-1", "--to", "1", "--json"], liveCtx);
    expect(rbLive.code).toBe(0);
    const rbAsset = JSON.parse(rbLive.stdout).asset;
    expect(rbAsset.version).toBe(3);
    expect(rbAsset.portableCore.title).toBe("Build before Vitest v1");

    // pause / resume / stats / reflect flush
    expect(JSON.parse((await execCli(["pause", "--json"], liveCtx)).stdout).paused).toBe(true);
    expect(JSON.parse((await execCli(["resume", "--json"], liveCtx)).stdout).paused).toBe(false);

    const statsLive = await execCli(["stats", "--project", projectId, "--json"], liveCtx);
    expect(statsLive.code).toBe(0);
    expect(JSON.parse(statsLive.stdout).source).toBe("daemon");

    const flushLive = await execCli(["reflect", "flush", "--json"], liveCtx);
    expect(flushLive.code).toBe(0);
    expect(JSON.parse(flushLive.stdout).processed).toBe(0);

    // Real zero-dep `dist/hook-fast.js` child-process execution against live rsiond (Constitution deny, exit 0!)
    const hookFastBin = resolveCliHookFastPath();
    if (fs.existsSync(hookFastBin)) {
      const hookProc = await spawnWithStdin(
        process.execPath,
        [hookFastBin, "claude", "PreToolUse"],
        { ...process.env, RSION_HOME: rsionHome, RSION_HOOK_TIMEOUT_MS: "2000" },
        JSON.stringify({
          session_id: "cli-hook-1",
          cwd: sandbox,
          tool_name: "Bash",
          tool_input: { command: "git commit --no-verify -m nope" }
        })
      );
      expect(hookProc.code).toBe(0);
      expect(JSON.parse(hookProc.stdout.trim()).hookSpecificOutput.permissionDecision).toBe("deny");
    }

    // STOP rsiond -> verify read-only SQLite fallback works for status, list, inspect, diff, stats, doctor!
    await daemon.stop();
    openDaemons.pop();

    const stOffline = await execCli(["status", "--json"], liveCtx);
    expect(stOffline.code).toBe(0);
    expect(JSON.parse(stOffline.stdout).source).toBe("readonly_sqlite");

    const listOffline = await execCli(["list", "--project", projectId, "--json"], liveCtx);
    expect(listOffline.code).toBe(0);
    expect(JSON.parse(listOffline.stdout).assets).toHaveLength(1);

    const inspectOffline = await execCli(["inspect", "asset-cli-1", "--revisions", "--json"], liveCtx);
    expect(inspectOffline.code).toBe(0);
    expect(JSON.parse(inspectOffline.stdout).asset.version).toBe(3);

    const diffOffline = await execCli(["diff", "asset-cli-1", "--from", "1", "--to", "2", "--json"], liveCtx);
    expect(diffOffline.code).toBe(0);

    const statsOffline = await execCli(["stats", "--project", projectId, "--json"], liveCtx);
    expect(statsOffline.code).toBe(0);
    expect(JSON.parse(statsOffline.stdout).source).toBe("readonly_sqlite");

    // Purge refuses without --yes, then purges cleanly offline with --yes!
    expect((await execCli(["purge", "--project", projectId], liveCtx)).code).toBe(1);
    const purgeRes = await execCli(["purge", "--project", projectId, "--yes", "--json"], liveCtx);
    expect(purgeRes.code).toBe(0);
    expect(JSON.parse(purgeRes.stdout).purgedAssets).toBe(1);
    expect(JSON.parse((await execCli(["list", "--project", projectId, "--json"], liveCtx)).stdout).assets).toHaveLength(0);
  }, 20_000);

  it("starts, checks status of, and gracefully stops a detached rsiond process via `rsion daemon`", async () => {
    const sandbox = makeTempDir("daemon-detached");
    const rsionHome = path.join(sandbox, ".rsion");
    const ctx: CliExecutionContext = {
      cwd: sandbox,
      rsionHome,
      env: { RSION_HOME: rsionHome }
    };

    try {
      const startRes = await execCli(
        ["daemon", "start", "--port", "0", "--otlp-port", "0", "--json"],
        ctx
      );
      expect(startRes.code).toBe(0);
      const started = JSON.parse(startRes.stdout);
      expect(started.started).toBe(true);
      expect(started.pid).toBeGreaterThan(0);
      expect(started.port).toBeGreaterThan(0);

      const statusRes = await execCli(["daemon", "status", "--json"], ctx);
      expect(statusRes.code).toBe(0);
      expect(JSON.parse(statusRes.stdout).running).toBe(true);

      const stopRes = await execCli(["daemon", "stop", "--json"], ctx);
      expect(stopRes.code).toBe(0);
      expect(JSON.parse(stopRes.stdout).wasRunning).toBe(true);

      const afterStop = await execCli(["daemon", "status", "--json"], ctx);
      expect(JSON.parse(afterStop.stdout).running).toBe(false);
    } finally {
      // Ensure detached daemon is always stopped even if an assertion failed
      await execCli(["daemon", "stop"], ctx);
    }
  }, 20_000);

  it("verifies bin.js CLI entry, zero-dep hook-fast.js imports, and offline hook fail-open exit 0", async () => {
    const sandbox = makeTempDir("bin-check");
    const rsionHome = path.join(sandbox, ".rsion");

    // 1. Verify compiled hook-fast.js imports ONLY node:* built-ins
    const hookFastBin = resolveCliHookFastPath();
    expect(fs.existsSync(hookFastBin)).toBe(true);
    const hookSource = fs.readFileSync(hookFastBin, "utf8");
    const imports = [...hookSource.matchAll(/^import\s+.*?\s+from\s+["']([^"']+)["'];?$/gm)].map(
      (m) => m[1]
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec?.startsWith("node:")).toBe(true);
    }

    // 2. Real bin.js --version and --help
    const binPath = path.resolve(path.dirname(hookFastBin), "bin.js");
    const verProc = await spawnWithStdin(process.execPath, [binPath, "--version"], process.env, "");
    expect(verProc.code).toBe(0);
    expect(verProc.stdout.trim()).toBe("0.1.0");

    const helpProc = await spawnWithStdin(process.execPath, [binPath, "--help"], process.env, "");
    expect(helpProc.code).toBe(0);
    expect(helpProc.stdout).toContain("RSION v0.1.0");
    expect(helpProc.stdout).toContain("mcp-gateway");

    // 3. Offline `rsion hook` fails open with `{}` and exit code 0 without leaking a detached daemon!
    const hookOffline = await execCli(["hook", "claude", "PreToolUse"], {
      rsionHome,
      env: { RSION_HOME: rsionHome, RSION_DAEMON_PORT: "1", RSION_NO_AUTO_SPAWN: "1" },
      stdinText: JSON.stringify({ session_id: "off-1", tool_name: "Bash" })
    });
    expect(hookOffline.code).toBe(0);
    expect(hookOffline.stdout.trim()).toBe("{}");
    expect(fs.existsSync(path.join(rsionHome, "rsiond.pid"))).toBe(false);
    expect(fs.existsSync(path.join(rsionHome, "rsiond.spawn.lock"))).toBe(false);

    // Direct runCliHookFast check: privileged port (<=1024) AND RSION_NO_AUTO_SPAWN both refuse auto-spawn
    const privPortRes = await runCliHookFast({
      host: "claude",
      event: "PreToolUse",
      stdinText: "{}",
      rsionHome,
      env: { RSION_HOME: rsionHome, RSION_DAEMON_PORT: "1" }
    });
    expect(privPortRes.exitCode).toBe(0);
    expect(privPortRes.failOpen).toBe(true);
    expect(privPortRes.spawnAttempted).toBe(false);
    expect(fs.existsSync(path.join(rsionHome, "rsiond.spawn.lock"))).toBe(false);

    const noSpawnRes = await runCliHookFast({
      host: "claude",
      event: "PreToolUse",
      stdinText: "{}",
      rsionHome,
      port: 19997,
      env: { RSION_HOME: rsionHome, RSION_NO_AUTO_SPAWN: "1" }
    });
    expect(noSpawnRes.exitCode).toBe(0);
    expect(noSpawnRes.failOpen).toBe(true);
    expect(noSpawnRes.spawnAttempted).toBe(false);
    expect(fs.existsSync(path.join(rsionHome, "rsiond.spawn.lock"))).toBe(false);
  });

  it("isolates multiple RSION_HOME instances cleanly without HTTP 401 crashes or cross-home daemon adoption", async () => {
    const sandbox = makeTempDir("multi-home");
    const homeA = path.join(sandbox, ".rsion-a");
    const homeB = path.join(sandbox, ".rsion-b");
    const repoB = path.join(sandbox, "repo-b");
    fs.mkdirSync(repoB, { recursive: true });

    const daemonA = await startRsionDaemon({
      rsionHome: homeA,
      config: RsionConfigSchema.parse({
        daemon: { port: 0, otlpPort: 0 },
        reflection: {
          tier1: { provider: "mock", model: "mock-tier1" },
          tier2: { provider: "mock", model: "mock-tier2" }
        }
      }),
      port: 0,
      otlpPort: 0,
      writePid: true
    });
    openDaemons.push(daemonA);
    const portA = Number(new URL(daemonA.baseUrl).port);

    // Home B has NO rsiond.pid yet, and its fallback/env port points straight at Home A's daemon!
    const ctxB: CliExecutionContext = {
      cwd: repoB,
      rsionHome: homeB,
      env: { RSION_HOME: homeB, RSION_DAEMON_PORT: String(portA) },
      piAgentDir: path.join(sandbox, ".pi-b"),
      claudeSettingsPath: path.join(sandbox, ".claude-b", "settings.json"),
      codexDir: path.join(sandbox, ".codex-b")
    };

    try {
      // init must NOT skip offline SQLite initialization due to Home A's /healthz
      const initB = await execCli(["init", "--dir", repoB, "--project", "custom:home-b", "--json"], ctxB);
      expect(initB.code).toBe(0);

      // status, stats, list, inspect, doctor, daemon status must all avoid HTTP 401 and fall back cleanly
      const statusB = await execCli(["status", "--json"], ctxB);
      expect(statusB.code).toBe(0);
      const statusBJson = JSON.parse(statusB.stdout);
      expect(statusBJson.running).toBe(false);
      expect(statusBJson.authMismatch).toBe(true);
      expect(statusBJson.source).toBe("readonly_sqlite");
      expect(statusBJson.projectCount).toBe(1);

      const statsB = await execCli(["stats", "--json"], ctxB);
      expect(statsB.code).toBe(0);
      expect(JSON.parse(statsB.stdout).source).toBe("readonly_sqlite");

      const listB = await execCli(["list", "--json"], ctxB);
      expect(listB.code).toBe(0);
      expect(JSON.parse(listB.stdout).assets).toEqual([]);

      const inspectB = await execCli(["inspect", "missing-asset"], ctxB);
      expect(inspectB.code).toBe(2);

      const doctorB = await execCli(["doctor", "--json"], ctxB);
      expect(doctorB.code).toBe(0);
      const doctorBJson = JSON.parse(doctorB.stdout);
      expect(doctorBJson.ok).toBe(true);
      const rsiondCheck = doctorBJson.checks.find((c: { name: string }) => c.name === "rsiond");
      expect(rsiondCheck.status).toBe("warn");
      expect(rsiondCheck.detail).toContain("different auth token");

      const dStatusB = await execCli(["daemon", "status", "--json"], ctxB);
      expect(dStatusB.code).toBe(0);
      expect(JSON.parse(dStatusB.stdout).running).toBe(false);
      expect(JSON.parse(dStatusB.stdout).authMismatch).toBe(true);

      // daemon stop on Home B must NEVER touch Home A's daemon!
      const stopBNoop = await execCli(["daemon", "stop", "--json"], ctxB);
      expect(stopBNoop.code).toBe(0);
      expect(JSON.parse(stopBNoop.stdout).wasRunning).toBe(false);

      // Home A must still be healthy and running
      const statusA = await execCli(["status", "--json"], {
        cwd: sandbox,
        rsionHome: homeA,
        env: { RSION_HOME: homeA }
      });
      expect(statusA.code).toBe(0);
      expect(JSON.parse(statusA.stdout).running).toBe(true);

      // daemon start --port 0 --otlp-port 0 on Home B MUST launch its own detached daemon (not adopt Home A!)
      const startB = await execCli(
        ["daemon", "start", "--port", "0", "--otlp-port", "0", "--json"],
        ctxB
      );
      expect(startB.code).toBe(0);
      const startedB = JSON.parse(startB.stdout);
      expect(startedB.started).toBe(true);
      expect(startedB.alreadyRunning).toBe(false);
      expect(startedB.port).not.toBe(portA);
      expect(startedB.pid).toBeGreaterThan(0);

      const dStatusBAlive = await execCli(["daemon", "status", "--json"], ctxB);
      expect(dStatusBAlive.code).toBe(0);
      const dStatusBAliveJson = JSON.parse(dStatusBAlive.stdout);
      expect(dStatusBAliveJson.running).toBe(true);
      expect(dStatusBAliveJson.pid).toBe(startedB.pid);
    } finally {
      await execCli(["daemon", "stop"], ctxB);
    }
  }, 20_000);

  it("resolves tiered CLI hook timeouts (45ms PreToolUse, 150ms SessionStart/Prompt/PreCompact, 100ms Post/Stop/SessionEnd) with overrides", () => {
    expect(resolveEventTimeoutMs("PreToolUse", undefined, {})).toBe(45);
    expect(resolveEventTimeoutMs("SessionStart", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("UserPromptSubmit", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PreCompact", undefined, {})).toBe(150);
    expect(resolveEventTimeoutMs("PostToolUse", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("PostToolUseFailure", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("Stop", undefined, {})).toBe(100);
    expect(resolveEventTimeoutMs("SessionEnd", undefined, {})).toBe(100);

    expect(resolveEventTimeoutMs("SessionStart", 45, { RSION_HOOK_TIMEOUT_MS: "400" })).toBe(45);
    expect(resolveEventTimeoutMs("PreToolUse", undefined, { RSION_HOOK_TIMEOUT_MS: "400" })).toBe(400);
  });
});
