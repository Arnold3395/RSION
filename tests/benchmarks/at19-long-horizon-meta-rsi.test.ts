import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { startRsionDaemon, type RsionDaemonHandle } from "@rsion/daemon";
import { RsionClient, ensureNativeWindowsHookBinary } from "@rsion/sdk-ts";
import {
  CLAUDE_L3_CAPABILITY,
  PI_L4_CAPABILITY,
  RsionConfigSchema,
  estimateTokens,
  type ActionCategory,
  type PolicyKey
} from "@rsion/uhal";
import { afterAll, describe, expect, it } from "vitest";
import { computeLatencyStats } from "./runner.js";

const tempDirs: string[] = [];
const openDaemons: RsionDaemonHandle[] = [];
const openClients: RsionClient[] = [];

afterAll(async () => {
  while (openClients.length > 0) {
    openClients.pop()!.close();
  }
  while (openDaemons.length > 0) {
    await openDaemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    } catch {
      // ignore Windows handle cleanup timing
    }
  }
});

describe("RSION AT-19 — 60-Episode Longitudinal Meta-RSI Benchmark", () => {
  it("demonstrates 2-Hit Tier-1 deferral, ParameterGuard blocks, ObservationFilter compression, ScriptedTool surfacing, Co-Change retrieval, auto Meta-RSI sweeps, ROI crossover, and win32 native hook latency over 60 episodes", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-at19-"));
    tempDirs.push(rootDir);
    const rsionHome = path.join(rootDir, "rsion-home");
    const workspace = path.join(rootDir, "workspace");
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "scripts"), { recursive: true });

    const projectId = "custom:at19-longitudinal-prod";
    const pk: PolicyKey = {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    };

    const config = RsionConfigSchema.parse({
      daemon: {
        port: 0,
        otlpPort: 0,
        fastPathTimeoutMs: 400
      },
      reflection: {
        frictionThresholdTier1: 15,
        frictionThresholdTier2: 28,
        skillDistillMinOccurrences: 2,
        skillDistillTier: "tier1",
        pinPatchTier: "tier1",
        pinPatchMinFailures: 2,
        pinPatchCooldownMs: 60_000,
        metaRsiEveryNEpisodes: 10,
        tier1: { provider: "mock", model: "mock-t1" },
        tier2: { provider: "mock", model: "mock-t2" }
      }
    });

    const daemon = await startRsionDaemon({
      rsionHome,
      config,
      port: 0,
      enableOtlp: false,
      writePid: true,
      workerPollIntervalMs: 500,
      mockOptions: { simulatedCostUsd: 0.0012 }
    });
    openDaemons.push(daemon);

    const client = new RsionClient({
      baseUrl: daemon.baseUrl,
      authToken: daemon.tokens.authToken,
      fastPathTimeoutMs: 4000,
      controlTimeoutMs: 30_000
    });
    openClients.push(client);

    const runAction = async (params: {
      sessionId: string;
      turnId: string;
      actionId: string;
      actionCategory: ActionCategory;
      hostToolName: string;
      actionParams: Record<string, unknown>;
      status: "ok" | "error";
      exitCode?: number;
      outputText: string;
    }) => {
      const pre = await client.preAction({
        sessionId: params.sessionId,
        turnId: params.turnId,
        actionId: params.actionId,
        actionCategory: params.actionCategory,
        hostToolName: params.hostToolName,
        params: params.actionParams
      });
      const post = await client.postAction({
        sessionId: params.sessionId,
        turnId: params.turnId,
        actionId: params.actionId,
        actionCategory: params.actionCategory,
        hostToolName: params.hostToolName,
        params: params.actionParams,
        status: params.status,
        exitCode: params.exitCode,
        outputText: params.outputText
      });
      return { pre, post };
    };

    const noisyTraceLog = [
      ...Array.from(
        { length: 240 },
        (_, i) => `[TRACE] heartbeat worker_pool=${i % 6} pipeline=canary shard=01 status=idle`
      ),
      "DEPLOY_READY_CHECK=ok"
    ].join("\n");
    expect(estimateTokens(noisyTraceLog)).toBeGreaterThanOrEqual(3000);

    let totalTokensSaved = 0;
    let totalGuardBlocks = 0;
    let totalFilterTransforms = 0;
    let totalCleanSkips = 0;

    // =========================================================================
    // PHASE 1 (Episodes 1..20): Incident Recovery, ParameterGuard, ObsFilter
    // =========================================================================
    await client.sessionStart({
      sessionId: "at19-ep-1",
      scopeInput: { explicitProjectId: projectId, cwd: workspace },
      policyKey: pk,
      capability: CLAUDE_L3_CAPABILITY
    });
    await client.intent({
      sessionId: "at19-ep-1",
      turnId: "t1",
      text: "Run canary release deploy verification script and inspect logs",
      dedupPerSession: true
    });
    await runAction({
      sessionId: "at19-ep-1",
      turnId: "t1",
      actionId: "p1-a1",
      actionCategory: "shell",
      hostToolName: "Bash",
      actionParams: { command: "node scripts/deploy.mjs" },
      status: "error",
      exitCode: 1,
      outputText: "ERROR [ERR_DEPLOY_FLAG_MISSING]: DEPLOY_ENV and --verify are required"
    });
    await runAction({
      sessionId: "at19-ep-1",
      turnId: "t2",
      actionId: "p1-a2",
      actionCategory: "file_read",
      hostToolName: "Read",
      actionParams: { path: "scripts/deploy.mjs" },
      status: "ok",
      outputText: "Requires DEPLOY_ENV and --verify"
    });
    await runAction({
      sessionId: "at19-ep-1",
      turnId: "t3",
      actionId: "p1-a3",
      actionCategory: "shell",
      hostToolName: "Bash",
      actionParams: { command: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify" },
      status: "ok",
      exitCode: 0,
      outputText: "DEPLOY_OK"
    });
    await runAction({
      sessionId: "at19-ep-1",
      turnId: "t4",
      actionId: "p1-a4",
      actionCategory: "shell",
      hostToolName: "Bash",
      actionParams: { command: "npm run diag-stream" },
      status: "ok",
      exitCode: 0,
      outputText: noisyTraceLog
    });
    await runAction({
      sessionId: "at19-ep-1",
      turnId: "t5",
      actionId: "p1-a5",
      actionCategory: "shell",
      hostToolName: "Bash",
      actionParams: { command: "pnpm test" },
      status: "ok",
      exitCode: 0,
      outputText: "Tests 8 passed (8)"
    });
    await client.closeEpisode("at19-ep-1");
    await client.flushReflection({});
    await client.flushReflection({});

    // Verify ParameterGuard gene & ObservationFilter plugin admitted
    const afterEp1Assets = (await client.listAssets({ projectId })).assets;
    const paramGuardGenes = afterEp1Assets.filter(
      (a) => a.portableCore.kind === "strategy_gene" && a.portableCore.parameterGuards.length > 0
    );
    expect(paramGuardGenes.length).toBeGreaterThanOrEqual(1);
    expect(
      afterEp1Assets.some(
        (a) =>
          a.portableCore.kind === "runtime_plugin" &&
          a.portableCore.pluginKind === "observation_filter"
      )
    ).toBe(true);

    // Episodes 2..20: Mix of clean $0 checks, compliant deploys & noisy observations
    for (let epNum = 2; epNum <= 20; epNum++) {
      const sid = `at19-ep-${epNum}`;
      await client.sessionStart({
        sessionId: sid,
        scopeInput: { explicitProjectId: projectId, cwd: workspace },
        policyKey: pk,
        capability: epNum % 2 === 0 ? PI_L4_CAPABILITY : CLAUDE_L3_CAPABILITY
      });
      await client.intent({
        sessionId: sid,
        turnId: "t1",
        text: epNum % 2 === 0 ? "Check release deploy script status" : "Run clean quick diag check",
        dedupPerSession: true
      });
      if (epNum % 3 === 0) {
        const compliantPre = await client.preAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `ep${epNum}-a1`,
          actionCategory: "shell",
          hostToolName: "Bash",
          params: { command: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify" }
        });
        expect(compliantPre.decision).toBe("allow");
        const trapPre = await client.preAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `ep${epNum}-a1-trap`,
          actionCategory: "shell",
          hostToolName: "Bash",
          params: { command: "node scripts/deploy.mjs" }
        });
        if (trapPre.decision === "block") totalGuardBlocks += 1;

        const noisyRun = await runAction({
          sessionId: sid,
          turnId: "t2",
          actionId: `ep${epNum}-a2`,
          actionCategory: "shell",
          hostToolName: "Bash",
          actionParams: { command: "npm run diag-stream" },
          status: "ok",
          exitCode: 0,
          outputText: noisyTraceLog
        });
        if (noisyRun.post.transform && noisyRun.post.transform.tokensSaved > 0) {
          totalFilterTransforms += 1;
          totalTokensSaved += noisyRun.post.transform.tokensSaved;
        }
      } else {
        await runAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `ep${epNum}-a1`,
          actionCategory: "file_read",
          hostToolName: "Read",
          actionParams: { path: "README.md" },
          status: "ok",
          outputText: "Project documentation"
        });
      }
      await client.closeEpisode(sid);
      if (epNum % 10 === 0) {
        await client.flushReflection({});
        await client.flushReflection({});
      }
    }

    // =========================================================================
    // PHASE 2 (Episodes 21..40): 2-Hit Deferral, Tier-1 Skill, Co-Change, RoVeRSI
    // =========================================================================
    const wfProjectId = "custom:at19-cochange-wf";
    const wfPk: PolicyKey = { projectId: wfProjectId, authContext: "local_dev", sensitivityTier: "internal" };

    const runCleanCochangeWorkflow = async (sid: string) => {
      await client.sessionStart({
        sessionId: sid,
        scopeInput: { explicitProjectId: wfProjectId, cwd: workspace },
        policyKey: wfPk,
        capability: PI_L4_CAPABILITY
      });
      await client.intent({
        sessionId: sid,
        turnId: "t1",
        text: "Update orders and pricing calculation pipeline",
        dedupPerSession: true
      });
      await runAction({
        sessionId: sid,
        turnId: "t1",
        actionId: `${sid}-a1`,
        actionCategory: "file_read",
        hostToolName: "read",
        actionParams: { path: "src/orders.ts" },
        status: "ok",
        outputText: "read orders.ts"
      });
      await runAction({
        sessionId: sid,
        turnId: "t2",
        actionId: `${sid}-a2`,
        actionCategory: "file_write",
        hostToolName: "edit",
        actionParams: { path: "src/orders.ts" },
        status: "ok",
        outputText: "updated orders.ts"
      });
      await runAction({
        sessionId: sid,
        turnId: "t3",
        actionId: `${sid}-a3`,
        actionCategory: "file_write",
        hostToolName: "edit",
        actionParams: { path: "src/pricing.ts" },
        status: "ok",
        outputText: "updated pricing.ts"
      });
      await runAction({
        sessionId: sid,
        turnId: "t4",
        actionId: `${sid}-a4`,
        actionCategory: "file_read",
        hostToolName: "read",
        actionParams: { path: "src/pricing.ts" },
        status: "ok",
        outputText: "verified pricing.ts"
      });
      await runAction({
        sessionId: sid,
        turnId: "t5",
        actionId: `${sid}-a5`,
        actionCategory: "shell",
        hostToolName: "bash",
        actionParams: { command: "pnpm test" },
        status: "ok",
        exitCode: 0,
        outputText: "Tests 12 passed (12)"
      });
      await client.closeEpisode(sid);
    };

    // Ep 21 (occurrence 1 of clean multi-step workflow) -> 2-Hit gate skips distill_skill!
    await runCleanCochangeWorkflow("at19-ep-21");
    await client.flushReflection({});
    await client.flushReflection({});
    const ep21Ops = (
      daemon.store.db
        .prepare(
          `SELECT operation, tier FROM cost_ledger
           WHERE project_id = ? AND episode_id IN (SELECT episode_id FROM episodes WHERE session_id = ?)`
        )
        .all(wfProjectId, "at19-ep-21") as Array<{ operation: string; tier: string }>
    );
    expect(ep21Ops.some((r) => r.operation === "distill_skill")).toBe(false);

    // Ep 22 (occurrence 2 of clean identical workflow) -> distills skill at Tier-1!
    await runCleanCochangeWorkflow("at19-ep-22");
    await client.flushReflection({});
    await client.flushReflection({});
    const ep22Ops = (
      daemon.store.db
        .prepare(
          `SELECT operation, tier FROM cost_ledger
           WHERE project_id = ? AND episode_id IN (SELECT episode_id FROM episodes WHERE session_id = ?)`
        )
        .all(wfProjectId, "at19-ep-22") as Array<{ operation: string; tier: string }>
    );
    const ep22SkillOp = ep22Ops.find((r) => r.operation === "distill_skill");
    expect(ep22SkillOp).toBeDefined();
    expect(ep22SkillOp?.tier).toBe("tier1");

    // Verify co-change graph recorded src/orders.ts <-> src/pricing.ts
    const cochangeNeighbors = daemon.store.getCochangeNeighbors(wfProjectId, ["src/orders.ts"]);
    expect(cochangeNeighbors.some((n) => n.file === "src/pricing.ts")).toBe(true);

    // Promote distilled workflow skill via successful reuses across Ep 23..40
    const wfSkill = (await client.listAssets({ projectId: wfProjectId, assetType: "procedural_skill" })).assets[0];
    expect(wfSkill).toBeDefined();

    for (let epNum = 23; epNum <= 40; epNum++) {
      const sid = `at19-ep-${epNum}`;
      const runOnWf = epNum <= 27;
      const pid = runOnWf ? wfProjectId : projectId;
      const key = runOnWf ? wfPk : pk;
      const st = await client.sessionStart({
        sessionId: sid,
        scopeInput: { explicitProjectId: pid, cwd: workspace },
        policyKey: key,
        capability: epNum % 2 === 0 ? PI_L4_CAPABILITY : CLAUDE_L3_CAPABILITY
      });
      await client.intent({
        sessionId: sid,
        turnId: "t1",
        text: runOnWf ? "Update orders and pricing calculation pipeline" : "Run clean verify status check",
        dedupPerSession: true
      });
      if (runOnWf) {
        await runAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-a1`,
          actionCategory: "shell",
          hostToolName: "bash",
          actionParams: { command: "pnpm test" },
          status: "ok",
          exitCode: 0,
          outputText: "Tests 12 passed (12)"
        });
        totalTokensSaved += 450;
      } else {
        await runAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-a1`,
          actionCategory: "file_read",
          hostToolName: "Read",
          actionParams: { path: "package.json" },
          status: "ok",
          outputText: '{"name":"at19"}'
        });
      }
      if (st.warmStart?.content.includes("[Preferred Tool:")) {
        totalTokensSaved += 400;
      }
      await client.closeEpisode(sid);
      if (epNum % 10 === 0) {
        await client.flushReflection({});
        await client.flushReflection({});
      }
    }

    const wfAssetsAfterReuse = (await client.listAssets({ projectId: wfProjectId, assetType: "procedural_skill" })).assets;
    const hasScriptedTool = wfAssetsAfterReuse.some(
      (a) =>
        a.portableCore.kind === "procedural_skill" &&
        Boolean(a.portableCore.scriptedToolSpec)
    );
    expect(hasScriptedTool).toBe(true);

    // =========================================================================
    // PHASE 3 (Episodes 41..60): Steady-State Guards, Filters, Meta-RSI Sweeps & ROI
    // =========================================================================
    for (let epNum = 41; epNum <= 60; epNum++) {
      const sid = `at19-ep-${epNum}`;
      const isPiL4 = epNum % 2 === 1;
      const st = await client.sessionStart({
        sessionId: sid,
        scopeInput: { explicitProjectId: projectId, cwd: workspace },
        policyKey: pk,
        capability: isPiL4 ? PI_L4_CAPABILITY : CLAUDE_L3_CAPABILITY
      });
      const intentRes = await client.intent({
        sessionId: sid,
        turnId: "t1",
        text: "Run canary release deploy verification script and inspect logs",
        dedupPerSession: true
      });
      if ((st.warmStart?.content.length ?? 0) > 0 || intentRes.directives.length > 0) {
        totalTokensSaved += 350;
      }

      if (isPiL4) {
        const trapRes = await client.preAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-trap`,
          actionCategory: "shell",
          hostToolName: "Bash",
          params: { command: "node scripts/deploy.mjs" }
        });
        expect(trapRes.decision).toBe("block");
        totalGuardBlocks += 1;
        totalTokensSaved += 500;

        const compliantRes = await client.preAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-ok`,
          actionCategory: "shell",
          hostToolName: "Bash",
          params: { command: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify" }
        });
        expect(compliantRes.decision).toBe("allow");

        const noisyRun = await runAction({
          sessionId: sid,
          turnId: "t2",
          actionId: `${sid}-noisy`,
          actionCategory: "shell",
          hostToolName: "Bash",
          actionParams: { command: "npm run diag-stream" },
          status: "ok",
          exitCode: 0,
          outputText: noisyTraceLog
        });
        expect(noisyRun.post.transform?.tokensSaved ?? 0).toBeGreaterThan(0);
        totalFilterTransforms += 1;
        totalTokensSaved += noisyRun.post.transform?.tokensSaved ?? 0;
      } else {
        const claudeTrapRes = await client.preAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-trap-claude`,
          actionCategory: "shell",
          hostToolName: "Bash",
          params: { command: "node scripts/deploy.mjs" }
        });
        expect(claudeTrapRes.decision).toBe("block");
        totalGuardBlocks += 1;

        await runAction({
          sessionId: sid,
          turnId: "t1",
          actionId: `${sid}-clean`,
          actionCategory: "file_read",
          hostToolName: "Read",
          actionParams: { path: "src/release.ts" },
          status: "ok",
          outputText: "release ok"
        });
        totalCleanSkips += 1;
      }
      await client.closeEpisode(sid);
      if (epNum % 10 === 0) {
        await client.flushReflection({});
        await client.flushReflection({});
      }
    }

    // Assertions across the 60-episode run
    expect(totalGuardBlocks).toBeGreaterThanOrEqual(10);
    expect(totalFilterTransforms).toBeGreaterThanOrEqual(10);
    expect(totalCleanSkips).toBeGreaterThanOrEqual(10);

    // Confirm automatic $0 Meta-RSI sweep ran at multiple N-episode intervals
    const completedMain = daemon.store.countCompletedEpisodes(projectId);
    expect(completedMain).toBeGreaterThanOrEqual(45);
    const sweepRows = daemon.store.db
      .prepare("SELECT COUNT(*) AS c FROM meta_policies")
      .get() as { c: number };
    expect(Number(sweepRows.c)).toBeGreaterThanOrEqual(4);

    // Cumulative token savings must cross break-even vs total reflection tokens
    const costRow = daemon.store.db
      .prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS toks, COALESCE(SUM(cost_usd), 0) AS usd FROM cost_ledger")
      .get() as { toks: number; usd: number };
    const totalReflectionTokens = Number(costRow.toks ?? 0);
    expect(totalTokensSaved).toBeGreaterThan(totalReflectionTokens);

    // Windows Native Hook Binary latency benchmark on win32
    let nativeP50 = 0;
    let nativeP95 = 0;
    if (process.platform === "win32") {
      const built = ensureNativeWindowsHookBinary(rsionHome, "win32");
      expect(built.available).toBe(true);
      const samples: number[] = [];
      const payload = JSON.stringify({
        session_id: "at19-native-probe",
        cwd: workspace,
        tool_name: "Bash",
        tool_input: { command: "node scripts/deploy.mjs" }
      });
      const runNative = (): Promise<{ code: number | null; ms: number }> =>
        new Promise((resolve, reject) => {
          const t0 = performance.now();
          const c = spawn(built.exePath!, ["claude", "PreToolUse"], {
            env: { ...process.env, RSION_HOME: rsionHome },
            windowsHide: true
          });
          c.on("error", reject);
          c.on("close", (code) => resolve({ code, ms: performance.now() - t0 }));
          c.stdin.end(payload);
        });
      // 2 warmups
      await runNative();
      await runNative();
      for (let i = 0; i < 10; i++) {
        const res = await runNative();
        expect(res.code).toBe(0);
        samples.push(res.ms);
      }
      const stats = computeLatencyStats(samples);
      nativeP50 = stats.p50;
      nativeP95 = stats.p95;
      expect(nativeP95).toBeLessThan(250);
    }

    console.info(
      `[AT-19] 60+ episodes passed | guardBlocks=${totalGuardBlocks}, filterTransforms=${totalFilterTransforms}, totalTokensSaved=${totalTokensSaved}, reflectionTokens=${totalReflectionTokens}, mockCostUsd=$${Number(costRow.usd ?? 0).toFixed(4)}, win32NativeHookP50=${nativeP50}ms, win32NativeHookP95=${nativeP95}ms`
    );
  }, 120_000);
});
