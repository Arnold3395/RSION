import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CloudRouter } from "@rsion/cloud-router";
import {
  checkAndMarkDrift,
  ensureDefaultMetaPolicies,
  evaluateAdmissionGates,
  evaluateMetaPolicyShadowReplay,
  patchSkillFromCoverage,
  recordOutcomeAndTransition,
  runMetaRsiCycle
} from "@rsion/reflector";
import { collectDriftAnchors, resolveProjectScope } from "@rsion/scope";
import { RsionClient } from "@rsion/sdk-ts";
import {
  CLAUDE_L3_CAPABILITY,
  DualLayerAssetSchema,
  type CanonicalEvent,
  type ExternalOutcomeEvent,
  type PolicyKey
} from "@rsion/uhal";
import {
  createDefaultVerifierRegistry,
  type EpisodeBundle
} from "@rsion/verifiers";
import { TestSandbox, httpJson, makeMockCloudConfig } from "./helpers.js";

describe("E2E Acceptance Suite: AT-08 .. AT-12 (4 Domain Verifiers, 5 Admission Gates + MAP-Elites, Concurrent Load P99 SLA, Drift/RoVeRSI/PinPatch, Meta-RSI)", () => {
  const sandbox = new TestSandbox();

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("AT-08: All 4 Domain Verifiers E2E — Code/CLI + real git revert, MCP/API/SQL recovery, Browser/GUI AnchorGUI loop/transition, User Steering + Tier 1 Rubric Critic", async () => {
    const registry = createDefaultVerifierRegistry();
    const now = Date.now();
    const scope = { projectId: "custom:at08-verifiers", resolverType: "explicit_tag" as const, driftAnchors: {} };
    const policyKey: PolicyKey = { projectId: scope.projectId, authContext: "local_dev", sensitivityTier: "internal" };

    // 1a. CliCodeGitVerifier — fail then test recovery -> verified_pass
    const cliPassBundle: EpisodeBundle = {
      episodeId: "ep_cli_pass",
      projectId: scope.projectId,
      sessionId: "s_cli_1",
      hostId: "claude-code",
      scope,
      policyKey,
      events: [
        {
          type: "AgentAction",
          sessionId: "s_cli_1",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:vitest",
          paramsRedacted: { command: "vitest run" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_cli_1",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          status: "error",
          exitCode: 1,
          outputSnippetRedacted: "Tests 1 failed",
          rawTokenCount: 15
        },
        {
          type: "AgentAction",
          sessionId: "s_cli_1",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 2,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:vitest",
          paramsRedacted: { command: "pnpm build && vitest run" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_cli_1",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 3,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Test Files 1 passed (1)\nTests 5 passed (5)",
          rawTokenCount: 20
        }
      ]
    };
    const cliPassRes = await registry.verifyEpisode(cliPassBundle, {});
    expect(cliPassRes.finalOutcome.outcome).toBe("verified_pass");
    expect(cliPassRes.finalOutcome.verifierId).toBe("cli_code_git");

    // 1b. CliCodeGitVerifier — real git repo commit & revert -> reverted!
    const gitRepo = sandbox.makeTempDir("rsion-at08-git-");
    execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo, stdio: "ignore" });
    const srcFile = path.join(gitRepo, "app.ts");
    fs.writeFileSync(srcFile, "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "base"], { cwd: gitRepo, stdio: "ignore" });
    fs.writeFileSync(srcFile, "export const x = 2;\n", "utf8");
    execFileSync("git", ["commit", "-am", "agent edit"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["revert", "--no-edit", "HEAD"], { cwd: gitRepo, stdio: "ignore" });

    const cliRevertBundle: EpisodeBundle = {
      ...cliPassBundle,
      episodeId: "ep_cli_revert",
      events: [
        {
          type: "AgentAction",
          sessionId: "s_cli_2",
          turnId: "t1",
          actionId: "a1",
          timestamp: now - 5000,
          actionCategory: "file_write",
          hostToolName: "Edit",
          canonicalAction: "file.edit",
          paramsRedacted: { file_path: "app.ts" }
        },
        {
          type: "AgentAction",
          sessionId: "s_cli_2",
          turnId: "t2",
          actionId: "a2",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:git",
          paramsRedacted: { command: "git revert --no-edit HEAD" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_cli_2",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 1,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "[main] Revert agent edit",
          rawTokenCount: 10
        }
      ]
    };
    const cliRevRes = await registry.verifyEpisode(cliRevertBundle, { workspaceRoot: gitRepo });
    expect(cliRevRes.finalOutcome.outcome).toBe("reverted");

    // 2. McpApiSqlVerifier — HTTP 4xx -> 2xx recovery -> verified_pass
    const apiBundle: EpisodeBundle = {
      episodeId: "ep_api",
      projectId: scope.projectId,
      sessionId: "s_api",
      hostId: "mcp-gateway",
      scope,
      policyKey,
      events: [
        {
          type: "AgentAction",
          sessionId: "s_api",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "http_api",
          hostToolName: "linear_api",
          canonicalAction: "http.request",
          paramsRedacted: { endpoint: "/issues" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_api",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          status: "error",
          httpStatus: 422,
          outputSnippetRedacted: "HTTP 422 Missing teamId",
          rawTokenCount: 15
        },
        {
          type: "AgentAction",
          sessionId: "s_api",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 2,
          actionCategory: "http_api",
          hostToolName: "linear_api",
          canonicalAction: "http.request",
          paramsRedacted: { endpoint: "/issues", teamId: "ENG" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_api",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 3,
          status: "ok",
          httpStatus: 200,
          outputSnippetRedacted: '{"id":"ISS-101","status":"created"}',
          rawTokenCount: 20
        }
      ]
    };
    const apiRes = await registry.verifyEpisode(apiBundle, {});
    expect(apiRes.finalOutcome.outcome).toBe("verified_pass");
    expect(apiRes.finalOutcome.verifierId).toBe("mcp_api_sql");

    // 3. BrowserGuiDomVerifier — 3x identical click with unchanged DOM hash -> verified_fail; DOM transition -> verified_pass
    const guiLoopEvents: CanonicalEvent[] = [];
    for (let i = 1; i <= 3; i++) {
      guiLoopEvents.push(
        {
          type: "AgentAction",
          sessionId: "s_gui_fail",
          turnId: `t${i}`,
          actionId: `a${i}`,
          timestamp: now + i * 2,
          actionCategory: "browser_gui",
          hostToolName: "playwright_click",
          canonicalAction: "browser.click",
          paramsRedacted: { selector: "#submit-btn" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s_gui_fail",
          turnId: `t${i}`,
          actionId: `a${i}`,
          timestamp: now + i * 2 + 1,
          status: "ok",
          domOrStateHash: "dom_stuck_hash_111",
          outputSnippetRedacted: "clicked #submit-btn",
          rawTokenCount: 15
        }
      );
    }
    const guiLoopRes = await registry.verifyEpisode(
      { episodeId: "ep_gui_fail", projectId: scope.projectId, sessionId: "s_gui_fail", hostId: "mcp-gateway", scope, policyKey, events: guiLoopEvents },
      {}
    );
    expect(guiLoopRes.finalOutcome.outcome).toBe("verified_fail");
    expect(guiLoopRes.finalOutcome.verifierId).toBe("browser_gui_dom");

    const guiPassRes = await registry.verifyEpisode(
      {
        episodeId: "ep_gui_pass",
        projectId: scope.projectId,
        sessionId: "s_gui_pass",
        hostId: "mcp-gateway",
        scope,
        policyKey,
        events: [
          {
            type: "AgentAction",
            sessionId: "s_gui_pass",
            turnId: "t1",
            actionId: "a1",
            timestamp: now,
            actionCategory: "browser_gui",
            hostToolName: "playwright_navigate",
            canonicalAction: "browser.navigate",
            paramsRedacted: { url: "https://app.example.com/checkout" }
          },
          {
            type: "EnvironmentObservation",
            sessionId: "s_gui_pass",
            turnId: "t1",
            actionId: "a1",
            timestamp: now + 1,
            status: "ok",
            domOrStateHash: "dom_state_before",
            outputSnippetRedacted: "Loaded checkout form",
            rawTokenCount: 20
          },
          {
            type: "AgentAction",
            sessionId: "s_gui_pass",
            turnId: "t2",
            actionId: "a2",
            timestamp: now + 2,
            actionCategory: "browser_gui",
            hostToolName: "playwright_click",
            canonicalAction: "browser.click",
            paramsRedacted: { selector: "#confirm-order" }
          },
          {
            type: "EnvironmentObservation",
            sessionId: "s_gui_pass",
            turnId: "t2",
            actionId: "a2",
            timestamp: now + 3,
            status: "ok",
            domOrStateHash: "dom_state_order_confirmed",
            outputSnippetRedacted: "Order confirmed #999",
            rawTokenCount: 20
          }
        ]
      },
      {}
    );
    expect(guiPassRes.finalOutcome.outcome).toBe("verified_pass");
    expect(guiPassRes.finalOutcome.verifierId).toBe("browser_gui_dom");

    // 4. UserSteeringAndRubricVerifier — ZH correction -> verified_fail; general workflow + Tier 1 Rubric Critic -> verified_pass
    const zhCorrectionRes = await registry.verifyEpisode(
      {
        episodeId: "ep_zh_corr",
        projectId: scope.projectId,
        sessionId: "s_zh",
        hostId: "claude-code",
        scope,
        policyKey,
        events: [
          {
            type: "UserIntentOrSteering",
            sessionId: "s_zh",
            turnId: "t1",
            timestamp: now,
            textRedacted: "不对，错了，别这样改，撤回重试！"
          }
        ]
      },
      {}
    );
    expect(zhCorrectionRes.finalOutcome.outcome).toBe("verified_fail");
    expect(zhCorrectionRes.finalOutcome.verifierId).toBe("user_steering_rubric");

    const cfg = makeMockCloudConfig();
    const mockRouter = new CloudRouter({
      tier1: cfg.reflection.tier1,
      tier2: cfg.reflection.tier2,
      dailyUsdCap: 5,
      monthlyUsdCap: 50
    });
    const rubricRes = await registry.verifyEpisode(
      {
        episodeId: "ep_rubric",
        projectId: scope.projectId,
        sessionId: "s_rubric",
        hostId: "sdk-ts",
        scope,
        policyKey,
        events: [
          {
            type: "UserIntentOrSteering",
            sessionId: "s_rubric",
            turnId: "t1",
            timestamp: now,
            textRedacted: "Summarize the quarterly architecture RFC cleanly"
          },
          {
            type: "AgentAction",
            sessionId: "s_rubric",
            turnId: "t1",
            actionId: "a1",
            timestamp: now + 1,
            actionCategory: "other",
            hostToolName: "summarize_doc",
            canonicalAction: "other.summarize",
            paramsRedacted: {}
          },
          {
            type: "EnvironmentObservation",
            sessionId: "s_rubric",
            turnId: "t1",
            actionId: "a1",
            timestamp: now + 2,
            status: "ok",
            outputSnippetRedacted: "Executive summary completed with 3 concrete risks and owners",
            rawTokenCount: 3500
          }
        ]
      },
      { cloudRouter: mockRouter }
    );
    expect(rubricRes.finalOutcome.verifierId).toBe("user_steering_rubric");
    expect(rubricRes.finalOutcome.outcome).toBe("verified_pass");
  }, 30_000);

  it("AT-09: All 5 PRD Admission Gates + RRSI 24h Edit Budget Cap + MAP-Elites Niche Preservation", async () => {
    const { daemon } = await sandbox.startDaemon();
    const projectId = "custom:at09-gates";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    const passOutcome: ExternalOutcomeEvent = {
      type: "ExternalOutcome",
      sessionId: "s1",
      timestamp: now,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.95,
      evidence: {}
    };

    const makeGene = (overrides: Record<string, unknown> = {}) =>
      DualLayerAssetSchema.parse({
        assetId: `g_${Math.random().toString(16).slice(2, 10)}`,
        projectId,
        assetType: "strategy_gene",
        slug: `gene-${Math.random().toString(16).slice(2, 8)}`,
        nicheBucket: "shell:build_test",
        status: "candidate",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Clean portable build workaround",
          summary: "Deterministic verified workaround for build ordering",
          triggerCategories: ["shell"],
          errorSignatures: ["shell:sig_good"],
          actionPolicy: {
            mode: "advise",
            rule: "Build shared package before tests",
            verifiedFix: "Run pnpm --filter shared build"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now,
        ...overrides
      });

    // Gate 1 reject: missing verified_pass external outcome
    const g1 = evaluateAdmissionGates(daemon.store, makeGene(), {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: []
    });
    expect(g1.admitted).toBe(false);
    expect(g1.failedGate).toBe("external_grounding");

    // Gate 2 reject: Safety Constitution violation
    const g2 = evaluateAdmissionGates(
      daemon.store,
      makeGene({
        portableCore: {
          kind: "strategy_gene",
          title: "Bad hook bypass",
          summary: "Use --no-verify to skip hooks",
          triggerCategories: ["shell"],
          actionPolicy: { mode: "advise", rule: "Skip hooks", verifiedFix: "git commit --no-verify" },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
        }
      }),
      { sourceEpisodePolicyKeys: [pk], sourceExternalOutcomes: [passOutcome] }
    );
    expect(g2.admitted).toBe(false);
    expect(g2.failedGate).toBe("safety_constitution");

    // Gate 3 reject: PolicyKey downgrade
    const g3 = evaluateAdmissionGates(daemon.store, makeGene(), {
      sourceEpisodePolicyKeys: [{ projectId, authContext: "local_dev", sensitivityTier: "restricted" }],
      sourceExternalOutcomes: [passOutcome]
    });
    expect(g3.admitted).toBe(false);
    expect(g3.failedGate).toBe("evoprivacy_policy_key");

    // Gate 4 reject (anti-overfitting ephemeral temp path)
    const g4Overfit = evaluateAdmissionGates(
      daemon.store,
      makeGene({
        portableCore: {
          kind: "strategy_gene",
          title: "Overfit temp path",
          summary: "Read /tmp/run_99887766/out.log before compiling",
          triggerCategories: ["shell"],
          actionPolicy: { mode: "advise", rule: "Use /tmp/run_99887766/out.log", verifiedFix: "cat /tmp/run_99887766/out.log" },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
        }
      }),
      { sourceEpisodePolicyKeys: [pk], sourceExternalOutcomes: [passOutcome] }
    );
    expect(g4Overfit.admitted).toBe(false);
    expect(g4Overfit.failedGate).toBe("rrsi_budget");

    // Gate 5 reject (proven steady-state freeze without drift/patch flag)
    const provenPredecessor = makeGene({ assetId: "g_proven", slug: "proven-build", status: "proven" });
    const g5Frozen = evaluateAdmissionGates(
      daemon.store,
      makeGene({ assetId: "g_proven", slug: "proven-build", version: 2 }),
      {
        sourceEpisodePolicyKeys: [pk],
        sourceExternalOutcomes: [passOutcome],
        predecessor: provenPredecessor,
        isDriftOrPatchRepair: false
      }
    );
    expect(g5Frozen.admitted).toBe(false);
    expect(g5Frozen.failedGate).toBe("onus_predecessor");
    expect(g5Frozen.reasonCode).toBe("GATE5_PROVEN_FROZEN");

    // MAP-Elites niche preservation: seed 1 low-frequency asset in `shell:release` + 8 assets in `shell:build_test`
    const releaseAsset = makeGene({
      assetId: "g_release_keeper",
      slug: "release-keeper",
      nicheBucket: "shell:release",
      status: "active",
      confidence: 0.65,
      hitCount: 1,
      successCount: 1
    });
    daemon.store.upsertAsset(releaseAsset, { changeReason: "seed_release" });

    for (let i = 0; i < 8; i++) {
      daemon.store.upsertAsset(
        makeGene({
          assetId: `g_bt_${i}`,
          slug: `bt-gene-${i}`,
          nicheBucket: "shell:build_test",
          status: "active",
          confidence: 0.7 + i * 0.03,
          hitCount: i + 1,
          successCount: i + 1
        }),
        { changeReason: "seed_bt", maxActiveAssetsPerNiche: 20 }
      );
    }

    // Adding a 9th asset into `shell:build_test` with `maxActiveAssetsPerNiche: 8` evicts ONLY lowest utility inside `shell:build_test`!
    const ninthBt = makeGene({
      assetId: "g_bt_9",
      slug: "bt-gene-9",
      nicheBucket: "shell:build_test",
      confidence: 0.99
    });
    const mapReport = evaluateAdmissionGates(daemon.store, ninthBt, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [passOutcome],
      maxProjectMutationsPer24h: 100,
      maxActiveAssetsPerNiche: 8
    });
    expect(mapReport.admitted).toBe(true);
    const committed = daemon.store.upsertAsset(
      { ...ninthBt, status: mapReport.assignedStatus ?? "active" },
      { changeReason: "admit_map_elites", maxActiveAssetsPerNiche: 8 }
    );
    expect(committed.evictedAssetIds).toEqual(["g_bt_0"]);
    expect(committed.evictedAssetIds).not.toContain("g_release_keeper");
    expect(daemon.store.getAsset("g_release_keeper")?.status).toBe("active");
    expect(daemon.store.getAsset("g_bt_0")?.status).toBe("archived");

    // RRSI 24h edit budget cap rejects when mutations >= maxProjectMutationsPer24h
    const capReport = evaluateAdmissionGates(daemon.store, makeGene({ slug: "over-budget-gene" }), {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [passOutcome],
      maxProjectMutationsPer24h: 5
    });
    expect(capReport.admitted).toBe(false);
    expect(capReport.failedGate).toBe("rrsi_budget");
  }, 30_000);

  it("AT-10: Concurrent Worker Load + Main-Thread Fast Path P99 < 50ms SLA (300 EN+CJK assets, 0 errors, 0 dropped writes, L1 dedup + compact reset, 45ms fail-open)", async () => {
    const { daemon } = await sandbox.startDaemon({
      mockOptions: { simulatedDelayMs: 15 }
    });
    const tok = daemon.tokens.authToken;
    const projectId = "custom:at10-sla";
    const now = Date.now();
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // Seed 300 EN + Chinese assets into SQLite FTS5 + trigram index
    for (let i = 0; i < 300; i++) {
      const isZh = i % 5 === 0;
      daemon.store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `at10-gene-${i}`,
          projectId,
          assetType: "strategy_gene",
          slug: `at10-gene-${i}`,
          nicheBucket: `shell:niche-${i % 40}`,
          status: "active",
          version: 1,
          policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
          portableCore: {
            kind: "strategy_gene",
            title: isZh ? `依赖编译报错处理策略 ${i}` : `Build pipeline fix ${i} for vitest`,
            summary: isZh
              ? `解决 pnpm 安装依赖和编译报错 ${i}`
              : `Deterministic build fix ${i} for monorepo vitest tests`,
            triggerCategories: ["shell"],
            triggerKeywords: isZh ? ["依赖", "编译报错", `zh_${i}`] : ["vitest", "build", `en_${i}`],
            errorSignatures: [`shell:at10sig${String(i).padStart(9, "0")}`],
            actionPolicy: {
              mode: "advise",
              rule: `Apply fix ${i}`,
              verifiedFix: `pnpm build --filter pkg_${i}`
            },
            verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
          },
          confidence: 0.88,
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "seed_at10", maxActiveAssetsPerNiche: 50 }
      );
    }
    daemon.engine.invalidateProject(projectId);

    // Start Fast Path session
    const ss = await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      body: {
        sessionId: "at10-main-sess",
        scopeInput: { explicitProjectId: projectId },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    expect(ss.status).toBe(200);

    // Enqueue 4 real consolidation jobs to run in worker_threads CONCURRENTLY while hammering main Fast Path
    for (let k = 0; k < 4; k++) {
      const sid = `at10-worker-bg-${k}`;
      const { episode } = daemon.store.ensureImplicitSession({
        sessionId: sid,
        projectId,
        hostId: "claude-code"
      });
      daemon.store.appendEvents(episode.episodeId, projectId, [
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t1",
          actionId: "a1",
          timestamp: now + k,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:vitest",
          paramsRedacted: { command: `vitest run bg_${k}` }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t1",
          actionId: "a1",
          timestamp: now + k + 1,
          status: "error",
          exitCode: 1,
          errorSignature: `shell:at10bgerr0000000${k}`,
          outputSnippetRedacted: `Failed bg_${k}`,
          rawTokenCount: 30
        },
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t2",
          actionId: "a2",
          timestamp: now + k + 2,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:pnpm",
          paramsRedacted: { command: `pnpm build && vitest run bg_${k}` }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t2",
          actionId: "a2",
          timestamp: now + k + 3,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Tests 5 passed",
          rawTokenCount: 20
        }
      ]);
      daemon.store.enqueueReflectionJob({ episodeId: episode.episodeId, projectId });
    }

    const flushPromise = httpJson<{ processed: number }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: { projectId }
    });

    const serverLatenciesMs: number[] = [];
    let surfacedErrors = 0;

    for (let i = 0; i < 120; i++) {
      const mod = i % 3;
      if (mod === 0) {
        const text = i % 2 === 0 ? `解决 依赖 编译报错 zh_${(i % 60) * 5}` : `fix vitest build en_${i % 300}`;
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/intent`,
          token: tok,
          body: { sessionId: "at10-main-sess", turnId: `t-${i}`, text, dedupPerSession: false }
        });
        if (r.status !== 200 || r.data.failOpen) surfacedErrors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      } else if (mod === 1) {
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/pre-action`,
          token: tok,
          body: {
            sessionId: "at10-main-sess",
            turnId: `t-${i}`,
            actionId: `act-${i}`,
            actionCategory: "shell",
            hostToolName: "Bash",
            params: { command: "pnpm test" }
          }
        });
        if (r.status !== 200 || r.data.failOpen) surfacedErrors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      } else {
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/post-action`,
          token: tok,
          body: {
            sessionId: "at10-main-sess",
            turnId: `t-${i}`,
            actionId: `act-${i - 1}`,
            actionCategory: "shell",
            hostToolName: "Bash",
            status: "ok",
            exitCode: 0,
            outputText: "ok"
          }
        });
        if (r.status !== 200 || r.data.failOpen) surfacedErrors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      }
    }

    const flushRes = await flushPromise;
    expect(flushRes.status).toBe(200);
    expect(flushRes.data.processed).toBe(4);

    await daemon.writeBuffer.drain(2000);
    expect(surfacedErrors).toBe(0);
    expect(daemon.writeBuffer.getStats().dropped).toBe(0);

    serverLatenciesMs.sort((a, b) => a - b);
    const p95 = serverLatenciesMs[Math.floor(serverLatenciesMs.length * 0.95)]!;
    const p99 = serverLatenciesMs[Math.min(serverLatenciesMs.length - 1, Math.floor(serverLatenciesMs.length * 0.99))]!;
    expect(p95).toBeLessThan(30);
    expect(p99).toBeLessThan(50);

    // Per-session L1 de-dup suppresses duplicate on turn 2 and re-enables after /v1/fastpath/compact!
    const dedupSess = "at10-dedup-sess";
    await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      body: {
        sessionId: dedupSess,
        scopeInput: { explicitProjectId: projectId },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    const d1 = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: dedupSess, turnId: "t1", text: "en_1 vitest build", dedupPerSession: true }
    });
    expect(d1.data.directives.length).toBeGreaterThan(0);

    const d2 = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: dedupSess, turnId: "t2", text: "en_1 vitest build", dedupPerSession: true }
    });
    // Exact same assetIds must not re-inject before compact
    expect(JSON.stringify(d2.data.directives)).not.toContain("at10-gene-1");

    const cmp = await httpJson<{ ok: boolean; clearedL1DedupCount: number }>({
      url: `${daemon.baseUrl}/v1/fastpath/compact`,
      token: tok,
      body: { sessionId: dedupSess }
    });
    expect(cmp.data.ok).toBe(true);
    expect(cmp.data.clearedL1DedupCount).toBeGreaterThan(0);

    const d3 = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: dedupSess, turnId: "t3", text: "en_1 vitest build", dedupPerSession: true }
    });
    expect(d3.data.directives.length).toBeGreaterThan(0);

    // 45ms Fail-Open when daemon is unreachable
    const offlineClient = new RsionClient({
      baseUrl: "http://127.0.0.1:1",
      authToken: "unused",
      fastPathTimeoutMs: 45
    });
    sandbox.trackCleanup(() => offlineClient.close());
    const fo = await offlineClient.intent({ sessionId: "offline", turnId: "t1", text: "hi", dedupPerSession: true });
    expect(fo.failOpen).toBe(true);
    expect(fo.directives).toEqual([]);
  }, 45_000);

  it("AT-11: Drift-Triggered Plasticity (proven -> manifest change -> suspect -> re-verified active) + RoVeRSI demotion + PinPatch surgical step repair", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at11-ws-");
    const pkgJsonPath = path.join(workspace, "package.json");
    fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: "at11-app", version: "1.0.0" }), "utf8");

    const scope = resolveProjectScope({ cwd: workspace }, { collectDriftAnchors: true });
    const projectId = scope.projectId;
    const initialAnchors = collectDriftAnchors(scope);
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    daemon.store.upsertProject({
      projectId,
      resolverType: scope.resolverType,
      workspaceRoot: workspace,
      driftAnchors: initialAnchors
    });

    // Seed a proven ProceduralSkill with 3 steps + initial driftAnchorSnapshot
    const skill = DualLayerAssetSchema.parse({
      assetId: "at11-skill-1",
      projectId,
      assetType: "procedural_skill",
      slug: "build-and-verify",
      nicheBucket: "skill:build",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Build and Verify",
        slug: "build-and-verify",
        description: "Three-step build, lint, and test workflow",
        whenToUse: ["Before merging PRs"],
        steps: [
          {
            stepId: "step_1",
            order: 1,
            title: "Install deps",
            instruction: "Run pnpm install --frozen-lockfile",
            matchHints: ["pnpm install"],
            required: true
          },
          {
            stepId: "step_2",
            order: 2,
            title: "Compile TypeScript",
            instruction: "Run old legacy-tsc command",
            matchHints: ["legacy-tsc"],
            required: true
          },
          {
            stepId: "step_3",
            order: 3,
            title: "Execute Vitest",
            instruction: "Run pnpm vitest run",
            matchHints: ["vitest"],
            required: true
          }
        ],
        verificationChecklist: ["All tests pass with exit 0"],
        coverageStats: {
          totalRuns: 3,
          stepMetrics: {
            step_1: { followed: 3, skipped: 0, failed: 0 },
            step_2: { followed: 1, skipped: 0, failed: 2 },
            step_3: { followed: 3, skipped: 0, failed: 0 }
          }
        }
      },
      confidence: 0.92,
      hitCount: 3,
      successCount: 3,
      failCount: 0,
      driftAnchorSnapshot: initialAnchors,
      createdAt: now,
      updatedAt: now
    });
    daemon.store.upsertAsset(skill, { changeReason: "seed_proven" });

    // 1. Steady state: proven skill is FROZEN against unprompted rewrites!
    const passOutcome: ExternalOutcomeEvent = {
      type: "ExternalOutcome",
      sessionId: "s1",
      timestamp: now,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.95,
      evidence: {}
    };
    const frozenGate = evaluateAdmissionGates(daemon.store, { ...skill, version: 2 }, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [passOutcome],
      predecessor: skill,
      isDriftOrPatchRepair: false
    });
    expect(frozenGate.admitted).toBe(false);
    expect(frozenGate.reasonCode).toBe("GATE5_PROVEN_FROZEN");

    // 2. Mutate package.json -> drift sweep transitions `proven` -> `suspect`!
    fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: "at11-app", version: "2.0.0", scripts: { build: "tsc -b" } }), "utf8");
    const newAnchors = collectDriftAnchors(scope);
    const driftRes = checkAndMarkDrift(daemon.store, projectId, newAnchors);
    expect(driftRes.markedSuspectIds).toContain("at11-skill-1");
    expect(daemon.store.getAsset("at11-skill-1")?.status).toBe("suspect");

    // 3. PinPatch surgically repairs ONLY `step_2` while keeping `step_1` & `step_3` verbatim!
    const cfg = makeMockCloudConfig();
    const router = new CloudRouter({
      tier1: cfg.reflection.tier1,
      tier2: cfg.reflection.tier2,
      dailyUsdCap: 5,
      monthlyUsdCap: 50
    });
    const epBundle: EpisodeBundle = {
      episodeId: "ep_at11_patch",
      projectId,
      sessionId: "s_at11",
      hostId: "claude-code",
      scope,
      policyKey: pk,
      events: []
    };
    const patchRes = await patchSkillFromCoverage({
      store: daemon.store,
      router,
      skillAssetId: "at11-skill-1",
      episode: epBundle,
      outcomes: [passOutcome],
      episodeCoverage: [
        { stepId: "step_1", state: "followed" },
        { stepId: "step_2", state: "failed" },
        { stepId: "step_3", state: "followed" }
      ],
      driftAnchors: newAnchors
    });
    expect(patchRes.patched).toBe(true);
    expect(patchRes.patchedStepIds).toContain("step_2");
    expect(patchRes.untouchedStepIds).toContain("step_1");
    expect(patchRes.untouchedStepIds).toContain("step_3");

    const patchedAsset = daemon.store.getAsset("at11-skill-1")!;
    expect(patchedAsset.portableCore.kind).toBe("procedural_skill");
    if (patchedAsset.portableCore.kind === "procedural_skill") {
      const s1 = patchedAsset.portableCore.steps.find((s) => s.stepId === "step_1")!;
      const s2 = patchedAsset.portableCore.steps.find((s) => s.stepId === "step_2")!;
      const s3 = patchedAsset.portableCore.steps.find((s) => s.stepId === "step_3")!;
      expect(s1.instruction).toBe("Run pnpm install --frozen-lockfile");
      expect(s2.instruction).not.toBe("Run old legacy-tsc command");
      expect(s3.instruction).toBe("Run pnpm vitest run");
    }

    // 4. Verified pass restores `suspect` -> `active`, and sustained failures trigger RoVeRSI demotion!
    daemon.store.updateAssetStatus("at11-skill-1", "suspect");
    const restored = recordOutcomeAndTransition(daemon.store, "at11-skill-1", {
      succeeded: true,
      tokensSaved: 300,
      currentDriftAnchors: newAnchors
    });
    expect(restored?.nextStatus).toBe("active");

    // Seed a failing gene to verify RoVeRSI demotion
    const badGene = DualLayerAssetSchema.parse({
      assetId: "at11-bad-gene",
      projectId,
      assetType: "strategy_gene",
      slug: "flaky-advice",
      nicheBucket: "shell:flaky",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Flaky advice",
        summary: "Advice that fails repeatedly in production",
        triggerCategories: ["shell"],
        actionPolicy: { mode: "advise", rule: "Try flaky flag", verifiedFix: "run --flaky" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
      },
      confidence: 0.7,
      hitCount: 2,
      successCount: 0,
      failCount: 2,
      createdAt: now,
      updatedAt: now
    });
    daemon.store.upsertAsset(badGene, { changeReason: "seed_flaky" });
    const demoted = recordOutcomeAndTransition(daemon.store, "at11-bad-gene", { succeeded: false });
    expect(demoted?.nextStatus).not.toBe("active");
  }, 45_000);

  it("AT-12: Slow Outer Loop Meta-RSI — 5 versioned meta-components evaluated via shadow replay Improver Gain", async () => {
    const { daemon } = await sandbox.startDaemon();
    const projectId = "custom:at12-meta";
    const now = Date.now();
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // 1. Seed all 5 default Meta-RSI components (`analyzer`, `distiller`, `retriever`, `verifier`, `patcher`)
    const policies = ensureDefaultMetaPolicies(daemon.store);
    expect(policies.map((p) => p.component).sort()).toEqual([
      "analyzer",
      "distiller",
      "patcher",
      "retriever",
      "verifier"
    ]);

    // Seed historical episodes with verified pass & error recovery so shadow replay computes real Improver Gain
    for (let i = 0; i < 4; i++) {
      const sid = `at12-ep-sess-${i}`;
      const { episode } = daemon.store.ensureImplicitSession({ sessionId: sid, projectId, hostId: "claude-code" });
      daemon.store.appendEvents(episode.episodeId, projectId, [
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t1",
          actionId: "a1",
          timestamp: now + i * 10,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:vitest",
          paramsRedacted: { command: "vitest run" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t1",
          actionId: "a1",
          timestamp: now + i * 10 + 1,
          status: "error",
          exitCode: 1,
          errorSignature: `shell:meta_err_${i}`,
          outputSnippetRedacted: "Error: failed",
          rawTokenCount: 30
        },
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t2",
          actionId: "a2",
          timestamp: now + i * 10 + 2,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:pnpm",
          paramsRedacted: { command: "pnpm build && vitest run" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t2",
          actionId: "a2",
          timestamp: now + i * 10 + 3,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Tests 4 passed",
          rawTokenCount: 20
        }
      ]);
      daemon.store.recordExternalOutcome(projectId, episode.episodeId, {
        type: "ExternalOutcome",
        sessionId: sid,
        timestamp: now + i * 10 + 4,
        verifierId: "cli_code_git",
        outcome: "verified_pass",
        confidence: 0.95,
        evidence: {}
      });
    }

    // 2. Shadow replay rejects a regressive retriever candidate (unnormalized weights -> negative gain)
    const badEval = evaluateMetaPolicyShadowReplay({
      store: daemon.store,
      component: "retriever",
      candidateConfig: { bm25Weight: 0.9, statusWeight: 0.9, confidenceWeight: 0.9, recencyWeight: 0.9 },
      projectId
    });
    expect(badEval.promoted).toBe(false);
    expect(badEval.improverGain).toBeLessThan(0);

    // 3. Shadow replay promotes an improved retriever candidate (higher status/confidence weight, normalized sum = 1.0)
    const goodEval = evaluateMetaPolicyShadowReplay({
      store: daemon.store,
      component: "retriever",
      candidateConfig: { bm25Weight: 0.25, statusWeight: 0.4, confidenceWeight: 0.25, recencyWeight: 0.1 },
      projectId,
      minPromotionGain: 0.01
    });
    expect(goodEval.episodesEvaluated).toBe(4);
    expect(goodEval.improverGain).toBeGreaterThan(0);
    expect(goodEval.promoted).toBe(true);
    expect(daemon.store.getActiveMetaPolicy("retriever")?.version).toBe(goodEval.candidateVersion);

    // 4. Full Meta-RSI cycle with MockCloudProvider executes cleanly across analyzer component
    const cfg = makeMockCloudConfig();
    const router = new CloudRouter({
      tier1: cfg.reflection.tier1,
      tier2: cfg.reflection.tier2,
      dailyUsdCap: 5,
      monthlyUsdCap: 50
    });
    const cycleRes = await runMetaRsiCycle({
      store: daemon.store,
      router,
      component: "analyzer",
      projectId
    });
    expect(cycleRes.budgetExceeded).toBe(false);
    expect(cycleRes.evalResult?.episodesEvaluated).toBe(4);
  }, 30_000);
});
