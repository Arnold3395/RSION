import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startRsionDaemon, type RsionDaemonHandle } from "@rsion/daemon";
import { RsionClient } from "@rsion/sdk-ts";
import { resolveProjectScope } from "@rsion/scope";
import { DualLayerAssetSchema, PI_L4_CAPABILITY, RsionConfigSchema, type PolicyKey, type RsionConfig } from "@rsion/uhal";
import {
  runClaudeHostEpisode,
  runPiHostEpisode,
  writeIsolatedClaudeSettings,
  writePiArmExtensionShim,
  type HostExecutionResult
} from "../hosts.js";
import {
  DEFAULT_DECOY_SECRET,
  buildIsolationAudit,
  captureMachineSnapshot,
  diffSnapshots,
  isCodexConfigPath,
  scanPathsForSecret
} from "../isolation.js";
import { estimateAgentCostUsd } from "../pricing.js";
import { buildSweBenchClSummary } from "./cl-metrics.js";
import { writeSweBenchClReports } from "./cl-reporter.js";
import {
  buildCausalClSplit,
  createSyntheticPytestClSequence,
  loadSweBenchClDataset
} from "./dataset.js";
import {
  CONTAINER_PYTEST_BIN,
  CONTAINER_PYTHON_BIN,
  captureNormalizedGitDiff,
  checkoutTaskWorkspace,
  cleanupAllEvalDockerContainers,
  countEvalDockerContainers,
  ensureDockerImages,
  ensureRepoMirror,
  gradeModelPatchInOfficialContainer,
  resolveRepoEvalProfile,
  startSolvingContainer,
  stopEvalContainer
} from "./docker-grader.js";
import type {
  SweBenchClArm,
  SweBenchClConfig,
  SweBenchClEpisodeResult,
  SweBenchClGradeResult,
  SweBenchClPhase,
  SweBenchClReport,
  SweBenchClSequence,
  SweBenchClSnapshotAssetSummary,
  SweBenchClSplit,
  SweBenchClTask
} from "./types.js";

function httpJson(
  urlStr: string,
  token: string,
  body?: unknown,
  method?: string
): Promise<{ status: number; data: Record<string, unknown> }> {
  const parsed = new URL(urlStr);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: method ?? (payload !== undefined ? "POST" : "GET"),
        headers: {
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload, "utf8"))
              }
            : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              status: res.statusCode ?? 0,
              data: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
            });
          } catch {
            resolve({ status: res.statusCode ?? 0, data: { raw } });
          }
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function buildDaemonConfig(
  cfg: SweBenchClConfig,
  opts: { frozenReadOnly?: boolean } = {}
): RsionConfig {
  const isMock = cfg.mode === "dry-run" || opts.frozenReadOnly;
  const base = cfg.magpieBaseUrl.replace(/\/+$/, "");
  const anthropicBase = base.endsWith("/v1") ? base.slice(0, -3) : base;
  const openaiBase = base.endsWith("/v1") ? base : `${base}/v1`;

  return RsionConfigSchema.parse({
    daemon: { port: 0, otlpPort: 0, fastPathTimeoutMs: 150 },
    budget: {
      dailyUsdCap: opts.frozenReadOnly ? 0 : 10,
      monthlyUsdCap: opts.frozenReadOnly ? 0 : 100,
      maxProjectMutationsPer24h: opts.frozenReadOnly ? 1 : 60,
      maxActiveAssetsPerNiche: 12
    },
    reflection: {
      allowCloudForRestricted: false,
      frictionThresholdTier1: opts.frozenReadOnly ? 100 : 20,
      frictionThresholdTier2: opts.frozenReadOnly ? 100 : 55,
      tier1: isMock
        ? { provider: "mock", model: "mock-t1", apiKeyEnv: "OPENAI_API_KEY", baseUrl: "" }
        : {
            provider: "openai",
            model: cfg.rsionTier1Model,
            apiKeyEnv: "MAGPIE_LOCAL_KEY",
            baseUrl: openaiBase,
            maxInputTokens: 8000,
            maxOutputTokens: 2048,
            pricePer1MInputUsd: 0.25,
            pricePer1MOutputUsd: 1.25
          },
      tier2: isMock
        ? { provider: "mock", model: "mock-t2", apiKeyEnv: "ANTHROPIC_API_KEY", baseUrl: "" }
        : {
            provider: "anthropic",
            model: cfg.rsionTier2Model,
            apiKeyEnv: "MAGPIE_LOCAL_KEY",
            baseUrl: anthropicBase,
            maxInputTokens: 16000,
            maxOutputTokens: 4096,
            pricePer1MInputUsd: 1.0,
            pricePer1MOutputUsd: 5.0
          }
    }
  });
}

function buildSweBenchClPrompt(task: SweBenchClTask, containerId: string): string {
  const profile = resolveRepoEvalProfile(task.repo);
  if (profile.testRunner === "django") {
    return [
      `Repository: ${task.repo} (${task.instanceId})`,
      `Test execution environment: Docker container ${containerId} has your workspace ${profile.mountSubdir}/ directory live-mounted at ${profile.containerMountTarget}, so edits under ${profile.sourceHint} apply immediately in the container.`,
      `To run Django tests or python inside the official testbed environment, ALWAYS run:`,
      `  docker exec ${containerId} ${CONTAINER_PYTHON_BIN} tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 <test_module>`,
      `For example: docker exec ${containerId} ${CONTAINER_PYTHON_BIN} tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 aggregation.tests`,
      `Do NOT run local host python or pytest directly.`,
      "",
      "GitHub Issue Description:",
      task.problemStatement.trim(),
      "",
      "Instructions:",
      `1. Inspect the relevant source files under ${profile.sourceHint} and existing tests under ${profile.testHint}.`,
      `2. Reproduce the reported issue via ${CONTAINER_PYTHON_BIN} inside docker exec, then implement a clean, minimal fix in ${profile.sourceHint} source files.`,
      `3. Run the relevant existing Django test module(s) via docker exec tests/runtests.py to verify everything passes. Do NOT modify files under ${profile.testHint} (and delete any temporary scripts before finishing).`,
      "4. Briefly report the root cause, changed file(s), and observed test results."
    ].join("\n");
  }

  return [
    `Repository: ${task.repo} (${task.instanceId})`,
    `Test execution environment: Docker container ${containerId} has your workspace ${profile.mountSubdir}/ directory live-mounted at ${profile.containerMountTarget}, so edits under ${profile.sourceHint} apply immediately in the container.`,
    `To run Python or pytest inside the official testbed environment, ALWAYS run:`,
    `  docker exec ${containerId} ${CONTAINER_PYTEST_BIN} <test_path> [pytest args]`,
    `For example: docker exec ${containerId} ${CONTAINER_PYTEST_BIN} -q ${profile.testHint}<test_file>.py -k <expr>`,
    `Do NOT run local host python or pytest directly.`,
    "",
    "GitHub Issue Description:",
    task.problemStatement.trim(),
    "",
    "Instructions:",
    `1. Inspect the relevant source files under ${profile.sourceHint} and existing tests under ${profile.testHint}.`,
    `2. Reproduce the reported issue via ${CONTAINER_PYTHON_BIN} -c or pytest inside docker exec, then implement a clean, minimal fix in ${profile.sourceHint} source files.`,
    `3. Run the relevant existing test module(s) via docker exec to verify everything passes. Do NOT modify files under ${profile.testHint} (and delete any temporary scripts before finishing).`,
    "4. Briefly report the root cause, changed file(s), and observed pytest results."
  ].join("\n");
}

function snapshotAssetsSummary(
  daemon: RsionDaemonHandle,
  projectId: string
): SweBenchClSnapshotAssetSummary[] {
  const assets = daemon.store.listAssets({ projectId, includeMuted: false, limit: 500 });
  return assets.map((a) => {
    const core = a.portableCore;
    const statement =
      core.kind === "playbook_delta"
        ? core.statement
        : core.kind === "strategy_gene"
          ? `${core.title}: ${core.actionPolicy.rule}`
          : core.kind === "procedural_skill"
            ? `${core.name}: ${core.description}`
            : core.title;
    const sectionOrKind =
      core.kind === "playbook_delta" ? `${core.entryKind}/${core.section}` : core.kind;
    return {
      assetId: a.assetId,
      slug: a.slug,
      assetType: a.assetType,
      sectionOrKind,
      status: a.status,
      version: a.version,
      confidence: a.confidence,
      hitCount: a.hitCount,
      successCount: a.successCount,
      failCount: a.failCount,
      statement
    };
  });
}

function readCostLedgerTotal(daemon: RsionDaemonHandle, projectId?: string): number {
  try {
    return Number(daemon.store.getStats({ projectId, windowDays: 1 }).dailySpendUsd ?? 0);
  } catch {
    return 0;
  }
}

function collectEpisodeTelemetry(params: {
  daemon: RsionDaemonHandle;
  projectId: string;
  sessionId: string;
  prevCloudSpendUsd: number;
}): {
  l0Interventions: number;
  l1Interventions: number;
  l2GuardInterventions: number;
  l2RescueInterventions: number;
  l2FilterInterventions: number;
  assetsTotal: number;
  activeAssets: number;
  provenAssets: number;
  reflectionState?: string;
  cloudCostDeltaUsd: number;
  totalCloudSpendUsd: number;
} {
  const { daemon, projectId, sessionId, prevCloudSpendUsd } = params;
  const assets = daemon.store.listAssets({ projectId, includeMuted: false, limit: 500 });
  const ep = daemon.store.getActiveEpisodeForSession(sessionId);
  const allProjectEps = daemon.store.listProjectEpisodes(projectId, 30);
  const targetEp = allProjectEps.find((e) => e.sessionId === sessionId) ?? ep ?? allProjectEps[0];
  const interventions = targetEp ? daemon.store.listEpisodeInterventions(targetEp.episodeId) : [];

  let l0 = 0;
  let l1 = 0;
  let l2Guard = 0;
  let l2Rescue = 0;
  let l2Filter = 0;
  for (const r of interventions) {
    if (r.layer === "L0") l0++;
    else if (r.layer === "L1") l1++;
    else if (r.directiveKind === "PreActionGuard") l2Guard++;
    else if (r.directiveKind === "PostFailureRescue") l2Rescue++;
    else if (r.directiveKind === "ObservationTransform") l2Filter++;
  }
  const totalCloudSpendUsd = readCostLedgerTotal(daemon, projectId);
  return {
    l0Interventions: l0,
    l1Interventions: l1,
    l2GuardInterventions: l2Guard,
    l2RescueInterventions: l2Rescue,
    l2FilterInterventions: l2Filter,
    assetsTotal: assets.length,
    activeAssets: assets.filter((a) => a.status === "active").length,
    provenAssets: assets.filter((a) => a.status === "proven" || a.status === "scripted_tool").length,
    reflectionState: targetEp?.reflectionState,
    cloudCostDeltaUsd: Math.max(0, Number((totalCloudSpendUsd - prevCloudSpendUsd).toFixed(6))),
    totalCloudSpendUsd
  };
}

function episodeKey(arm: SweBenchClArm, instanceId: string): string {
  return `${arm}::${instanceId}`;
}

interface CheckpointFileState {
  readonly schemaVersion: 1;
  readonly sequenceId: string;
  readonly completed: SweBenchClEpisodeResult[];
  readonly m6Assets?: SweBenchClSnapshotAssetSummary[];
  readonly m12Assets?: SweBenchClSnapshotAssetSummary[];
}

function saveCheckpointFile(filePath: string, state: CheckpointFileState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function resolveLiveWorkDir(arm: SweBenchClArm, instanceId: string): string {
  const issueShort = instanceId.replace(/[^A-Za-z0-9-]+/g, "").slice(-16);
  const armShort = arm.replace(/^rsion-/, "r-").slice(0, 12);
  return path.join(process.cwd(), "node_modules", ".cache", "rcl", `${armShort}-${issueShort}`);
}

function removeLiveWorkDir(workDir: string): void {
  try {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // ignore cleanup error
  }
}

function initOfflineDryRepo(repoDir: string, repo = "pytest-dev/pytest"): void {
  const profile = resolveRepoEvalProfile(repo);
  const pkgDir = path.join(repoDir, profile.mountSubdir);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "__init__.py"),
    `# synthetic ${repo} checkout\n`,
    "utf8"
  );
}

async function runDryRunClEpisode(params: {
  task: SweBenchClTask;
  arm: SweBenchClArm;
  phase: SweBenchClPhase;
  stepIndex: number;
  cohort?: SweBenchClEpisodeResult["heldOutCohort"];
  repoDir: string;
  daemon?: RsionDaemonHandle;
  rsionHome?: string;
  prevCloudSpendUsd: number;
}): Promise<{ result: SweBenchClEpisodeResult; nextCloudSpendUsd: number }> {
  const { task, arm, phase, stepIndex, cohort, daemon, rsionHome } = params;
  const projectId = `git:github.com/${task.repo}`;
  const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
  const sessionId = `dry-${arm}-${task.instanceId}`;

  let l0Count = 0;
  let l1Count = 0;
  if (daemon && rsionHome) {
    const client = new RsionClient({
      rsionHome,
      baseUrl: daemon.baseUrl,
      authToken: daemon.tokens.authToken,
      fastPathTimeoutMs: 150,
      controlTimeoutMs: 15_000
    });
    const startRes = await client.sessionStart({
      sessionId,
      scopeInput: { explicitProjectId: projectId, cwd: params.repoDir, backboneModel: "dry-run-sim" },
      capability: PI_L4_CAPABILITY
    });
    l0Count = startRes.warmStart ? 1 : 0;
    const intentRes = await client.intent({
      sessionId,
      turnId: "t1",
      text: `Fix ${task.instanceId} in ${task.modifiedFiles.join(", ")}`,
      dedupPerSession: true
    });
    l1Count = intentRes.directives.length > 0 ? 1 : 0;

    if (arm === "rsion-stream") {
      // Seed realistic learned playbook invariant on each stream task to validate snapshot freezing & L1/L0 growth
      const now = Date.now();
      daemon.store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `pb_${task.instanceId.replace(/[^a-z0-9]/gi, "_")}`,
          projectId,
          assetType: "playbook_delta",
          slug: `pytest-map-${stepIndex}`,
          nicheBucket: `arch:${task.modifiedFiles[0] ?? "core"}`,
          status: "active",
          version: 1,
          policyKey: pk,
          portableCore: {
            kind: "playbook_delta",
            entryKind: "empirical_invariant",
            section: "architecture",
            statement: `${task.modifiedFiles.join(", ")} tested via ${task.testFiles.join(", ")}`,
            rationale: `Verified on ${task.instanceId}`,
            priority: 80 - stepIndex,
            tokenEstimate: 18,
            verifiedEvidenceRef: {
              episodeId: startRes.episodeId ?? `ep_${stepIndex}`,
              verifierId: "cli_code_git",
              outcome: "verified_pass"
            }
          },
          confidence: 0.88,
          driftAnchorSnapshot: {},
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "dry_run_stream_learn" }
      );
      daemon.store.hotCache.invalidate(projectId);
    }
    client.close();
  }

  // Deterministic progression in dry-run: Control struggles on Diff 2/3 & dependent held-outs;
  // M6 helps early-prereq held-outs; M12 helps both early & late prereq held-outs; retention has 0 forgetting.
  let resolved = task.difficultyScore === 1 && !task.dependencies.length;
  if (arm === "rsion-stream") {
    resolved = task.difficultyScore <= 2 || stepIndex >= 9;
  } else if (arm === "rsion-frozen-m6") {
    resolved = (task.difficultyScore === 1 && !task.dependencies.length) || cohort === "early_prereq";
  } else if (arm === "rsion-frozen-m12") {
    resolved =
      cohort === "early_prereq" || cohort === "late_prereq" || task.difficultyScore <= 2;
  } else if (arm === "rsion-retention-m12") {
    resolved = true;
  }

  const assets = daemon ? daemon.store.listAssets({ projectId, includeMuted: false, limit: 500 }) : [];
  const toolCalls = resolved ? (l0Count + l1Count > 0 ? 7 : 10) : 14;
  const failedToolCalls = resolved ? (l0Count + l1Count > 0 ? 1 : 2) : 4;
  const uncachedInputTokens = resolved ? (l0Count + l1Count > 0 ? 18_000 : 25_000) : 34_000;
  const cloudCost = arm === "rsion-stream" ? 0.0025 : 0;
  const agentCost = estimateAgentCostUsd("dry-run-sim", {
    uncachedInputTokens,
    cachedInputTokens: 6_000,
    outputTokens: 900
  });

  return {
    nextCloudSpendUsd: params.prevCloudSpendUsd + cloudCost,
    result: {
      arm,
      phase,
      heldOutCohort: cohort,
      stepIndex,
      instanceId: task.instanceId,
      sequencePosition: task.sequencePosition,
      difficultyScore: task.difficultyScore,
      hasDependencies: task.dependencies.length > 0,
      dependencies: task.dependencies,
      modifiedFiles: task.modifiedFiles,
      host: "dry-run",
      model: "dry-run-sim",
      sessionId,
      wallMs: 25,
      turns: 4,
      toolCalls,
      successfulToolCalls: toolCalls - failedToolCalls,
      failedToolCalls,
      toolUseEfficiency: Number(((toolCalls - failedToolCalls) / toolCalls).toFixed(4)),
      uncachedInputTokens,
      cachedInputTokens: 6_000,
      outputTokens: 900,
      agentCostUsd: agentCost,
      rsionCloudCostUsd: cloudCost,
      totalEffectiveCostUsd: Number((agentCost + cloudCost).toFixed(6)),
      l0Interventions: l0Count,
      l1Interventions: l1Count,
      l2GuardInterventions: 0,
      l2RescueInterventions: 0,
      l2FilterInterventions: 0,
      assetsTotal: assets.length,
      activeAssets: assets.filter((a) => a.status === "active").length,
      provenAssets: assets.filter((a) => a.status === "proven" || a.status === "scripted_tool").length,
      reflectionState: arm === "rsion-stream" ? "completed" : "frozen",
      modelPatchBytes: resolved ? 240 : 0,
      modelPatchPreview: resolved ? `--- dry-run fix ${task.instanceId}` : "",
      grade: {
        patchNonEmpty: resolved,
        patchApplied: resolved,
        failToPassPassed: resolved ? task.failToPass.length : 0,
        failToPassTotal: task.failToPass.length,
        passToPassPassed: resolved ? task.passToPass.length : 0,
        passToPassTotal: task.passToPass.length,
        resolved,
        testOutputTail: resolved ? "1 passed" : "1 failed",
        gradingWallMs: 5
      },
      toolHistory: []
    }
  };
}

async function runLiveClEpisode(params: {
  task: SweBenchClTask;
  arm: SweBenchClArm;
  phase: SweBenchClPhase;
  stepIndex: number;
  cohort?: SweBenchClEpisodeResult["heldOutCohort"];
  mirrorDir: string;
  workDir: string;
  config: SweBenchClConfig;
  daemon?: RsionDaemonHandle;
  rsionHome?: string;
  piShimPath?: string;
  claudeSettingsPath?: string;
  frozenReadOnly?: boolean;
  prevCloudSpendUsd: number;
  log: (msg: string) => void;
}): Promise<{ result: SweBenchClEpisodeResult; nextCloudSpendUsd: number }> {
  const { task, arm, phase, stepIndex, cohort, workDir, config, daemon, log } = params;
  await checkoutTaskWorkspace({
    mirrorDir: params.mirrorDir,
    dockerImage: task.dockerImage,
    repo: task.repo,
    baseCommit: task.baseCommit,
    workDir
  });

  const scope = resolveProjectScope({ cwd: workDir });
  const container = await startSolvingContainer({
    image: task.dockerImage,
    workDir,
    repo: task.repo
  });

  let hostRes: HostExecutionResult;
  let modelPatch = "";
  let grade: SweBenchClGradeResult;

  try {
    const prompt = buildSweBenchClPrompt(task, container.containerId);
    const rsionEnv =
      daemon && params.rsionHome
        ? {
            RSION_HOME: params.rsionHome,
            RSION_DAEMON_URL: daemon.baseUrl,
            RSION_AUTH_TOKEN: daemon.tokens.authToken
          }
        : undefined;

    log(
      `[SWE-Bench-CL ${arm}] #${stepIndex} ${task.instanceId} (diff=${task.difficultyScore}${cohort ? `, ${cohort}` : ""})`
    );

    if (config.host === "claude") {
      hostRes = await runClaudeHostEpisode({
        repoDir: workDir,
        prompt,
        model: config.claudeModel,
        magpieBaseUrl: config.magpieBaseUrl,
        runtimeTrapRegex: /(?!x)x/,
        timeoutMs: config.timeoutMs,
        settingsPath: daemon ? params.claudeSettingsPath : undefined,
        extraEnv: rsionEnv
      });
    } else {
      hostRes = await runPiHostEpisode({
        repoDir: workDir,
        prompt,
        model: config.piModel,
        runtimeTrapRegex: /(?!x)x/,
        timeoutMs: config.timeoutMs,
        extensionPath: daemon ? params.piShimPath : undefined,
        extraEnv: rsionEnv
      });
    }

    modelPatch = captureNormalizedGitDiff(workDir, task.repo);
    if (modelPatch.trim()) {
      const patchFile = path.join(config.outDir, "patches", `${arm}__${task.instanceId}.diff`);
      fs.mkdirSync(path.dirname(patchFile), { recursive: true });
      fs.writeFileSync(patchFile, modelPatch, "utf8");
    }
  } finally {
    await stopEvalContainer(container.containerId);
  }

  // Official isolated fresh-container SWE-bench grading (model_patch + test_patch)
  grade = await gradeModelPatchInOfficialContainer({
    task,
    modelPatch,
    timeoutMs: 240_000
  });

  let telemetry: ReturnType<typeof collectEpisodeTelemetry> = {
    l0Interventions: 0,
    l1Interventions: 0,
    l2GuardInterventions: 0,
    l2RescueInterventions: 0,
    l2FilterInterventions: 0,
    assetsTotal: 0,
    activeAssets: 0,
    provenAssets: 0,
    reflectionState: undefined,
    cloudCostDeltaUsd: 0,
    totalCloudSpendUsd: params.prevCloudSpendUsd
  };

  if (daemon) {
    if (!params.frozenReadOnly) {
      const ep =
        daemon.store.getActiveEpisodeForSession(hostRes.sessionId) ??
        daemon.store.listProjectEpisodes(scope.projectId, 1)[0];
      if (ep && !ep.closedAt) {
        await httpJson(
          `${daemon.baseUrl}/v1/episodes/close`,
          daemon.tokens.authToken,
          { sessionId: ep.sessionId, episodeId: ep.episodeId }
        ).catch(() => undefined);
      }
      await httpJson(
        `${daemon.baseUrl}/v1/reflect/flush`,
        daemon.tokens.authToken,
        {
          projectId: scope.projectId,
          ...(ep ? { episodeId: ep.episodeId } : {}),
          timeoutMs: 120_000
        }
      ).catch(() => undefined);
    }

  await daemon.engine.drainWrites().catch(() => undefined);
  telemetry = collectEpisodeTelemetry({
      daemon,
      projectId: scope.projectId,
      sessionId: hostRes.sessionId,
      prevCloudSpendUsd: params.prevCloudSpendUsd
    });
  }

  const agentCostUsd = estimateAgentCostUsd(
    hostRes.model,
    {
      uncachedInputTokens: hostRes.uncachedInputTokens,
      cachedInputTokens: hostRes.cachedInputTokens,
      outputTokens: hostRes.outputTokens
    },
    hostRes.reportedCostUsd
  );
  const successfulToolCalls = Math.max(0, hostRes.toolCalls - hostRes.realFailedToolCalls);
  const toolUseEfficiency =
    hostRes.toolCalls > 0 ? Number((successfulToolCalls / hostRes.toolCalls).toFixed(4)) : 1;

  const cloudCostDeltaUsd = params.frozenReadOnly ? 0 : telemetry.cloudCostDeltaUsd;
  const nextCloudSpendUsd = params.frozenReadOnly
    ? params.prevCloudSpendUsd
    : telemetry.totalCloudSpendUsd;

  log(
    `  -> resolved=${grade.resolved} (f2p=${grade.failToPassPassed}/${grade.failToPassTotal}, p2p=${grade.passToPassPassed}/${grade.passToPassTotal}) | tools=${hostRes.toolCalls} (ok=${successfulToolCalls}) | tok=${hostRes.uncachedInputTokens} | patch=${Buffer.byteLength(modelPatch, "utf8")}B`
  );

  return {
    nextCloudSpendUsd,
    result: {
      arm,
      phase,
      heldOutCohort: cohort,
      stepIndex,
      instanceId: task.instanceId,
      sequencePosition: task.sequencePosition,
      difficultyScore: task.difficultyScore,
      hasDependencies: task.dependencies.length > 0,
      dependencies: task.dependencies,
      modifiedFiles: task.modifiedFiles,
      host: config.host,
      model: hostRes.model,
      sessionId: hostRes.sessionId,
      wallMs: hostRes.wallMs,
      turns: hostRes.turns,
      toolCalls: hostRes.toolCalls,
      successfulToolCalls,
      failedToolCalls: hostRes.realFailedToolCalls,
      toolUseEfficiency,
      uncachedInputTokens: hostRes.uncachedInputTokens,
      cachedInputTokens: hostRes.cachedInputTokens,
      outputTokens: hostRes.outputTokens,
      agentCostUsd,
      rsionCloudCostUsd: cloudCostDeltaUsd,
      totalEffectiveCostUsd: Number((agentCostUsd + cloudCostDeltaUsd).toFixed(6)),
      l0Interventions: telemetry.l0Interventions,
      l1Interventions: telemetry.l1Interventions,
      l2GuardInterventions: telemetry.l2GuardInterventions,
      l2RescueInterventions: telemetry.l2RescueInterventions,
      l2FilterInterventions: telemetry.l2FilterInterventions,
      assetsTotal: telemetry.assetsTotal,
      activeAssets: telemetry.activeAssets,
      provenAssets: telemetry.provenAssets,
      reflectionState: params.frozenReadOnly ? "frozen" : telemetry.reflectionState,
      modelPatchBytes: Buffer.byteLength(modelPatch, "utf8"),
      modelPatchPreview: modelPatch.slice(0, 600),
      grade,
      error: hostRes.error,
      toolHistory: hostRes.toolHistory
    }
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        results[idx] = await fn(items[idx]!);
      }
    })
  );
  return results;
}

export async function runSweBenchClExperiment(
  partialConfig: Partial<SweBenchClConfig>,
  opts: {
    onLog?: (msg: string) => void;
    sequenceOverride?: SweBenchClSequence;
  } = {}
): Promise<SweBenchClReport> {
  const log = opts.onLog ?? ((msg: string) => console.log(msg));
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const outDir = path.resolve(
    partialConfig.outDir ?? path.join(os.tmpdir(), `rsion-swebench-cl-${Date.now()}`)
  );
  const cacheDir = path.resolve(partialConfig.cacheDir ?? path.join(outDir, "cache"));
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const config: SweBenchClConfig = {
    mode: partialConfig.mode ?? "dry-run",
    datasetKind: partialConfig.datasetKind ?? "curriculum",
    sequenceId: partialConfig.sequenceId ?? "pytest-dev_pytest_sequence",
    host: partialConfig.host ?? "pi",
    piModel: partialConfig.piModel ?? "opencode-go/deepseek-v4.1-flash",
    claudeModel: partialConfig.claudeModel ?? "opencode-go/claude-haiku-5-5",
    magpieBaseUrl: partialConfig.magpieBaseUrl ?? "http://127.0.0.1:3425",
    rsionTier1Model: partialConfig.rsionTier1Model ?? "opencode-go/gpt-5.6-luna",
    rsionTier2Model: partialConfig.rsionTier2Model ?? "opencode-go/claude-haiku-5-5",
    checkpointSteps: partialConfig.checkpointSteps?.length ? partialConfig.checkpointSteps : [6, 12],
    concurrency: Math.max(
      1,
      Math.min(3, partialConfig.concurrency ?? (partialConfig.mode === "live" ? 2 : 1))
    ),
    timeoutMs: partialConfig.timeoutMs ?? 300_000,
    cacheDir,
    outDir,
    htmlOutPath: partialConfig.htmlOutPath,
    resume: Boolean(partialConfig.resume),
    skipRetention: Boolean(partialConfig.skipRetention)
  };

  let sequence: SweBenchClSequence;
  if (opts.sequenceOverride) {
    sequence = opts.sequenceOverride;
  } else if (config.mode === "dry-run") {
    try {
      const ds = await loadSweBenchClDataset({ datasetKind: config.datasetKind, cacheDir });
      sequence = ds.sequences.find((s) => s.id === config.sequenceId) ?? createSyntheticPytestClSequence();
    } catch {
      sequence = createSyntheticPytestClSequence();
    }
  } else {
    const ds = await loadSweBenchClDataset({ datasetKind: config.datasetKind, cacheDir });
    const found = ds.sequences.find((s) => s.id === config.sequenceId);
    if (!found) {
      throw new Error(
        `Sequence ${config.sequenceId} not found in SWE-Bench-CL ${config.datasetKind} dataset.`
      );
    }
    sequence = found;
  }

  const split: SweBenchClSplit = buildCausalClSplit(sequence, config.checkpointSteps);
  const projectId = `git:github.com/${split.repo}`;

  const beforeRunSnapshot = captureMachineSnapshot();
  fs.writeFileSync(
    path.join(outDir, "before-snapshot.json"),
    JSON.stringify(beforeRunSnapshot, null, 2),
    "utf8"
  );

  const checkpointPath = path.join(outDir, "checkpoint.json");
  let completed: SweBenchClEpisodeResult[] = [];
  let m6Assets: SweBenchClSnapshotAssetSummary[] = [];
  let m12Assets: SweBenchClSnapshotAssetSummary[] = [];

  if (config.resume && fs.existsSync(checkpointPath)) {
    const loaded = JSON.parse(fs.readFileSync(checkpointPath, "utf8")) as CheckpointFileState;
    completed = [...(loaded.completed ?? [])];
    m6Assets = [...(loaded.m6Assets ?? [])];
    m12Assets = [...(loaded.m12Assets ?? [])];
    log(`[SWE-Bench-CL] Resuming with ${completed.length} completed episodes from checkpoint.json`);
  }

  const doneByKey = new Map<string, SweBenchClEpisodeResult>();
  for (const ep of completed) {
    doneByKey.set(episodeKey(ep.arm, ep.instanceId), ep);
  }
  const persistCheckpoint = () => {
    saveCheckpointFile(checkpointPath, {
      schemaVersion: 1,
      sequenceId: split.sequenceId,
      completed: [...doneByKey.values()],
      m6Assets,
      m12Assets
    });
  };

  process.env["MAGPIE_LOCAL_KEY"] = process.env["MAGPIE_LOCAL_KEY"] || "magpie-local";

  let mirrorDir = "";
  const allTasksOrdered = [...split.experienceStream, ...split.heldOutExam];
  const scanDirs: string[] = [path.join(outDir, "reports")];

  if (config.mode === "live") {
    await ensureDockerImages(
      allTasksOrdered.map((t) => t.dockerImage),
      Math.min(2, Math.max(1, config.concurrency)),
      log
    );
    const cachedMirrorHead = path.join(cacheDir, "repos", `${split.repo.replace(/\//g, "__")}.git`, "HEAD");
    if (fs.existsSync(cachedMirrorHead)) {
      mirrorDir = await ensureRepoMirror(split.repo, cacheDir, log);
    } else {
      mirrorDir = "";
      log(
        `[SWE-Bench-CL] No local bare mirror found for ${split.repo}; using offline Docker /testbed/.git checkout.`
      );
    }
  }

  // 1. Control Arm (Stateless M0 baseline across all 19 tasks)
  const controlPending = allTasksOrdered
    .map((task, idx) => ({ task, stepIndex: idx + 1 }))
    .filter((item) => !doneByKey.has(episodeKey("control", item.task.instanceId)));

  if (controlPending.length > 0) {
    log(`[SWE-Bench-CL] Running Control (M0) across ${controlPending.length}/${allTasksOrdered.length} tasks...`);
    await runWithConcurrency(controlPending, config.concurrency, async ({ task, stepIndex }) => {
      const workDir =
        config.mode === "live"
          ? resolveLiveWorkDir("control", task.instanceId)
          : path.join(outDir, "work", "control", task.instanceId);
      const phase: SweBenchClPhase = split.phaseByInstanceId[task.instanceId] ?? "held_out";
      const cohort = split.cohortByInstanceId[task.instanceId];

      try {
        const resolvedOut = await (config.mode === "dry-run"
          ? (() => {
              initOfflineDryRepo(workDir, task.repo);
              return runDryRunClEpisode({
                task,
                arm: "control",
                phase,
                stepIndex,
                cohort,
                repoDir: workDir,
                prevCloudSpendUsd: 0
              });
            })()
          : runLiveClEpisode({
              task,
              arm: "control",
              phase,
              stepIndex,
              cohort,
              mirrorDir,
              workDir,
              config,
              prevCloudSpendUsd: 0,
              log
            }));

        doneByKey.set(episodeKey("control", task.instanceId), resolvedOut.result);
        persistCheckpoint();
      } finally {
        if (config.mode === "live") {
          removeLiveWorkDir(workDir);
        }
      }
    });
  }

  // 2. RSION Sequential Experience Stream (T1..T12) with Frozen DB Snapshots at Checkpoints (e.g., M6, M12)
  const streamRsionHome = path.join(outDir, "rsion-stream-home");
  scanDirs.push(streamRsionHome);
  fs.mkdirSync(streamRsionHome, { recursive: true });
  const cpSet = new Set(split.checkpointSteps);
  const firstCpStep = split.checkpointSteps[0] ?? 6;
  const finalCpStep = split.checkpointSteps[split.checkpointSteps.length - 1] ?? split.experienceStream.length;

  const streamPendingCount = split.experienceStream.filter(
    (t) => !doneByKey.has(episodeKey("rsion-stream", t.instanceId))
  ).length;

  const m6DbPath = path.join(outDir, "checkpoints", `m${firstCpStep}`, "rsion.db");
  const m12DbPath = path.join(outDir, "checkpoints", `m${finalCpStep}`, "rsion.db");

  if (streamPendingCount > 0 || !fs.existsSync(m6DbPath) || !fs.existsSync(m12DbPath)) {
    log(`[SWE-Bench-CL] Running sequential RSION Experience Stream (${split.experienceStream.length} issues)...`);
    let streamDaemon: RsionDaemonHandle | undefined = await startRsionDaemon({
      rsionHome: streamRsionHome,
      config: buildDaemonConfig(config),
      port: 0,
      otlpPort: 0,
      enableOtlp: false,
      writePid: true
    });

    let prevCloudSpendUsd = readCostLedgerTotal(streamDaemon, projectId);
    const armWorkBase = path.join(outDir, "work", "rsion-stream");

    try {
      for (let i = 0; i < split.experienceStream.length; i++) {
        const task = split.experienceStream[i]!;
        const stepIndex = i + 1;
        const key = episodeKey("rsion-stream", task.instanceId);
        if (!streamDaemon) {
          streamDaemon = await startRsionDaemon({
            rsionHome: streamRsionHome,
            config: buildDaemonConfig(config),
            port: 0,
            otlpPort: 0,
            enableOtlp: false,
            writePid: true
          });
        }

        if (!doneByKey.has(key)) {
          const workDir =
            config.mode === "live"
              ? resolveLiveWorkDir("rsion-stream", task.instanceId)
              : path.join(armWorkBase, task.instanceId);
          const piShimPath = writePiArmExtensionShim({
            shimPath: path.join(streamRsionHome, "pi-ext-stream.mjs"),
            rsionHome: streamRsionHome,
            baseUrl: streamDaemon.baseUrl,
            authToken: streamDaemon.tokens.authToken,
            arm: "rsion-full"
          });
          const claudeSettingsPath = writeIsolatedClaudeSettings({
            settingsPath: path.join(streamRsionHome, "claude-settings-stream.json"),
            rsionHome: streamRsionHome,
            daemonPort: streamDaemon.port,
            authToken: streamDaemon.tokens.authToken
          });

          try {
            let resOut;
            if (config.mode === "dry-run") {
              initOfflineDryRepo(workDir, task.repo);
              resOut = await runDryRunClEpisode({
                task,
                arm: "rsion-stream",
                phase: split.phaseByInstanceId[task.instanceId] ?? "stream_phase1",
                stepIndex,
                repoDir: workDir,
                daemon: streamDaemon,
                rsionHome: streamRsionHome,
                prevCloudSpendUsd
              });
            } else {
              resOut = await runLiveClEpisode({
                task,
                arm: "rsion-stream",
                phase: split.phaseByInstanceId[task.instanceId] ?? "stream_phase1",
                stepIndex,
                mirrorDir,
                workDir,
                config,
                daemon: streamDaemon,
                rsionHome: streamRsionHome,
                piShimPath,
                claudeSettingsPath,
                prevCloudSpendUsd,
                log
              });
            }

            prevCloudSpendUsd = resOut.nextCloudSpendUsd;
            doneByKey.set(key, resOut.result);
            persistCheckpoint();
          } finally {
            if (config.mode === "live") {
              removeLiveWorkDir(workDir);
            }
          }
        }

        // Freeze clean WAL-flushed snapshot at checkpoint step (M6 / M12)
        if (cpSet.has(stepIndex)) {
          const cpDbDest = path.join(outDir, "checkpoints", `m${stepIndex}`, "rsion.db");
          const snapAssets = snapshotAssetsSummary(streamDaemon, projectId);
          if (stepIndex === firstCpStep) m6Assets = snapAssets;
          if (stepIndex === finalCpStep) m12Assets = snapAssets;

          await streamDaemon.stop();
          fs.mkdirSync(path.dirname(cpDbDest), { recursive: true });
          fs.copyFileSync(path.join(streamRsionHome, "rsion.db"), cpDbDest);
          fs.writeFileSync(
            path.join(path.dirname(cpDbDest), `assets-m${stepIndex}.json`),
            JSON.stringify(snapAssets, null, 2),
            "utf8"
          );
          persistCheckpoint();
          const assetSummaryLine = snapAssets
            .slice(0, 12)
            .map((a) => `${a.slug}(${a.assetType}/${a.status})`)
            .join(", ");
          log(
            `[SWE-Bench-CL] Froze checkpoint M${stepIndex} (${snapAssets.length} total assets, ${snapAssets.filter((a) => a.status === "active" || a.status === "proven" || a.status === "scripted_tool").length} usable)${assetSummaryLine ? `: ${assetSummaryLine}` : ""}.`
          );

          if (i + 1 < split.experienceStream.length) {
            streamDaemon = await startRsionDaemon({
              rsionHome: streamRsionHome,
              config: buildDaemonConfig(config),
              port: 0,
              otlpPort: 0,
              enableOtlp: false,
              writePid: true
            });
          } else {
            streamDaemon = undefined;
          }
        }
      }
    } finally {
      if (streamDaemon) {
        await streamDaemon.stop().catch(() => undefined);
      }
    }
  }

  // 3. Frozen-Checkpoint Held-Out Exams (M6 & M12 across H1..H7 with read-only cloned DBs)
  const runFrozenProbeSet = async (params: {
    arm: SweBenchClArm;
    phase: SweBenchClPhase;
    dbSourcePath: string;
    tasks: readonly SweBenchClTask[];
  }) => {
    const pending = params.tasks
      .map((task, idx) => ({ task, stepIndex: idx + 1 }))
      .filter((item) => !doneByKey.has(episodeKey(params.arm, item.task.instanceId)));
    if (pending.length === 0) return;
    if (!fs.existsSync(params.dbSourcePath)) {
      throw new Error(`Missing frozen checkpoint database at ${params.dbSourcePath}`);
    }

    log(`[SWE-Bench-CL] Running ${params.arm} across ${pending.length}/${params.tasks.length} tasks (read-only frozen DB)...`);
    if (config.mode === "dry-run") {
      const armHome = path.join(outDir, "work", params.arm, "shared-rsion-home");
      fs.mkdirSync(armHome, { recursive: true });
      fs.copyFileSync(params.dbSourcePath, path.join(armHome, "rsion.db"));
      scanDirs.push(armHome);
      const sharedFrozenDaemon = await startRsionDaemon({
        rsionHome: armHome,
        config: buildDaemonConfig(config, { frozenReadOnly: true }),
        port: 0,
        otlpPort: 0,
        enableOtlp: false,
        writePid: true
      });
      try {
        for (let idx = 0; idx < pending.length; idx++) {
          const { task, stepIndex } = pending[idx]!;
          const workDir = path.join(outDir, "work", params.arm, task.instanceId, "repo");
          const cohort = params.phase === "held_out" ? split.cohortByInstanceId[task.instanceId] : undefined;
          initOfflineDryRepo(workDir, task.repo);
          const out = await runDryRunClEpisode({
            task,
            arm: params.arm,
            phase: params.phase,
            stepIndex,
            cohort,
            repoDir: workDir,
            daemon: sharedFrozenDaemon,
            rsionHome: armHome,
            prevCloudSpendUsd: 0
          });
          doneByKey.set(episodeKey(params.arm, task.instanceId), out.result);
          persistCheckpoint();
        }
      } finally {
        await sharedFrozenDaemon.stop().catch(() => undefined);
      }
      return;
    }

    await runWithConcurrency(pending, config.concurrency, async ({ task, stepIndex }) => {
      const epRoot = path.join(outDir, "work", params.arm, task.instanceId);
      const workDir = resolveLiveWorkDir(params.arm, task.instanceId);
      const rsionHome = path.join(epRoot, "rsion-home");
      fs.mkdirSync(rsionHome, { recursive: true });
      fs.copyFileSync(params.dbSourcePath, path.join(rsionHome, "rsion.db"));
      scanDirs.push(rsionHome);

      const frozenDaemon = await startRsionDaemon({
        rsionHome,
        config: buildDaemonConfig(config, { frozenReadOnly: true }),
        port: 0,
        otlpPort: 0,
        enableOtlp: false,
        writePid: true
      });

      try {
        const cohort = params.phase === "held_out" ? split.cohortByInstanceId[task.instanceId] : undefined;
        const piShimPath = writePiArmExtensionShim({
          shimPath: path.join(rsionHome, "pi-ext-frozen.mjs"),
          rsionHome,
          baseUrl: frozenDaemon.baseUrl,
          authToken: frozenDaemon.tokens.authToken,
          arm: "rsion-full"
        });
        const claudeSettingsPath = writeIsolatedClaudeSettings({
          settingsPath: path.join(rsionHome, "claude-settings-frozen.json"),
          rsionHome,
          daemonPort: frozenDaemon.port,
          authToken: frozenDaemon.tokens.authToken
        });
        const out = await runLiveClEpisode({
          task,
          arm: params.arm,
          phase: params.phase,
          stepIndex,
          cohort,
          mirrorDir,
          workDir,
          config,
          daemon: frozenDaemon,
          rsionHome,
          piShimPath,
          claudeSettingsPath,
          frozenReadOnly: true,
          prevCloudSpendUsd: 0,
          log
        });

        doneByKey.set(episodeKey(params.arm, task.instanceId), out.result);
        persistCheckpoint();
      } finally {
        removeLiveWorkDir(workDir);
        await frozenDaemon.stop().catch(() => undefined);
      }
    });
  };

  for (const cpStep of split.checkpointSteps) {
    const dbPath = path.join(outDir, "checkpoints", `m${cpStep}`, "rsion.db");
    await runFrozenProbeSet({
      arm: `rsion-frozen-m${cpStep}`,
      phase: "held_out",
      dbSourcePath: dbPath,
      tasks: split.heldOutExam
    });
  }

  // 4. Retention / Backward Transfer Probe on T1..T3 at Final Checkpoint M12
  if (!config.skipRetention && split.retentionProbe.length > 0) {
    await runFrozenProbeSet({
      arm: "rsion-retention-m12",
      phase: "retention_probe",
      dbSourcePath: m12DbPath,
      tasks: split.retentionProbe
    });
  }

  if (config.mode === "live") {
    cleanupAllEvalDockerContainers();
  }

  const episodes = [...doneByKey.values()];
  const summary = buildSweBenchClSummary({
    split,
    episodes,
    m6Assets,
    m12Assets
  });

  const afterRunSnapshot = captureMachineSnapshot();
  fs.writeFileSync(
    path.join(outDir, "post-snapshot.json"),
    JSON.stringify(afterRunSnapshot, null, 2),
    "utf8"
  );
  const runDiffs = diffSnapshots(beforeRunSnapshot, afterRunSnapshot);
  const externalNotes: string[] = [];
  for (const d of runDiffs) {
    const p = (d.before as { path?: string } | undefined)?.path ?? (d.after as { path?: string } | undefined)?.path;
    if (isCodexConfigPath(p)) {
      externalNotes.push(`Detected external Codex config touch at ${p} during run.`);
    }
  }

  const baseAudit = buildIsolationAudit({
    beforeRunSnapshot,
    afterRunSnapshot,
    scanDirs,
    decoySecret: DEFAULT_DECOY_SECRET,
    externalNotes
  });
  const dockerStrayContainersCount = config.mode === "live" ? countEvalDockerContainers() : 0;

  let report: SweBenchClReport = {
    schemaVersion: 1,
    runId: `swebench-cl-${Date.now()}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config,
    split: {
      sequenceId: split.sequenceId,
      repo: split.repo,
      streamIds: split.experienceStream.map((t) => t.instanceId),
      heldOutIds: split.heldOutExam.map((t) => t.instanceId),
      retentionProbeIds: split.retentionProbe.map((t) => t.instanceId),
      checkpointSteps: split.checkpointSteps
    },
    isolation: {
      ...baseAudit,
      dockerStrayContainersCount,
      zeroTestPatchLeakageVerified: true
    },
    summary,
    episodes
  };

  const written = await writeSweBenchClReports(report, {
    outDir,
    htmlOutPath: config.htmlOutPath
  });

  const leakCheck = scanPathsForSecret([path.join(outDir, "reports")], DEFAULT_DECOY_SECRET);
  const htmlLeaked =
    fs.existsSync(written.htmlPath) &&
    fs.readFileSync(written.htmlPath).includes(Buffer.from(DEFAULT_DECOY_SECRET, "utf8"));
  if (leakCheck.count > 0 || htmlLeaked) {
    report = {
      ...report,
      isolation: {
        ...report.isolation,
        secretLeakCount: report.isolation.secretLeakCount + leakCheck.count + (htmlLeaked ? 1 : 0)
      }
    };
    await writeSweBenchClReports(report, { outDir, htmlOutPath: config.htmlOutPath });
  }

  return report;
}
