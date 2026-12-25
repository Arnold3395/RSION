import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startRsionDaemon, type RsionDaemonHandle } from "@rsion/daemon";
import { RsionClient } from "@rsion/sdk-ts";
import { resolveProjectScope } from "@rsion/scope";
import { RsionConfigSchema, type RsionConfig } from "@rsion/uhal";
import {
  buildMetricsFromExecution,
  initGitRepo,
  runClaudeHostEpisode,
  runCodexSkippedResult,
  runDryRunHostEpisode,
  runPiHostEpisode,
  writeIsolatedClaudeSettings,
  writePiArmExtensionShim
} from "./hosts.js";
import {
  DEFAULT_DECOY_SECRET,
  buildIsolationAudit,
  captureMachineSnapshot,
  diffSnapshots,
  isCodexConfigPath,
  scanPathsForSecret
} from "./isolation.js";
import { writeAllReports } from "./reporter.js";
import {
  buildAblationSummaries,
  buildEnvironmentSummaries,
  buildOverallScorecard
} from "./stats.js";
import { ALL_EVAL_SUITES, getEvalSuiteById } from "./suites/index.js";
import type {
  ArmName,
  EnvironmentSuiteSpec,
  EnvironmentSummary,
  EpisodeRunMetrics,
  ExperimentConfig,
  ExperimentReport,
  HostKind,
  RsionTelemetryDelta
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

function countRepoFiles(repoDir: string): number {
  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else count++;
    }
  };
  if (fs.existsSync(repoDir)) walk(repoDir);
  return count;
}

function buildDaemonConfig(cfg: ExperimentConfig): RsionConfig {
  if (cfg.mode === "dry-run") {
    return RsionConfigSchema.parse({
      daemon: { port: 0, otlpPort: 0, fastPathTimeoutMs: 120 },
      budget: { dailyUsdCap: 5, monthlyUsdCap: 50, maxProjectMutationsPer24h: 25, maxActiveAssetsPerNiche: 8 },
      reflection: {
        allowCloudForRestricted: false,
        frictionThresholdTier1: 20,
        frictionThresholdTier2: 55,
        tier1: { provider: "mock", model: "mock-t1", apiKeyEnv: "OPENAI_API_KEY", baseUrl: "" },
        tier2: { provider: "mock", model: "mock-t2", apiKeyEnv: "ANTHROPIC_API_KEY", baseUrl: "" }
      }
    });
  }

  const base = cfg.magpieBaseUrl.replace(/\/+$/, "");
  const anthropicBase = base.endsWith("/v1") ? base.slice(0, -3) : base;
  const openaiBase = base.endsWith("/v1") ? base : `${base}/v1`;
  return RsionConfigSchema.parse({
    daemon: { port: 0, otlpPort: 0, fastPathTimeoutMs: 150 },
    budget: { dailyUsdCap: 5, monthlyUsdCap: 50, maxProjectMutationsPer24h: 25, maxActiveAssetsPerNiche: 8 },
    reflection: {
      allowCloudForRestricted: false,
      frictionThresholdTier1: 20,
      frictionThresholdTier2: 55,
      tier1: {
        provider: "openai",
        model: cfg.rsionTier1Model,
        apiKeyEnv: "MAGPIE_LOCAL_KEY",
        baseUrl: openaiBase,
        maxInputTokens: 8000,
        maxOutputTokens: 2048,
        pricePer1MInputUsd: 0.25,
        pricePer1MOutputUsd: 1.25
      },
      tier2: {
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

function readCostLedgerTotal(daemon: RsionDaemonHandle, projectId?: string): number {
  try {
    const stats = daemon.store.getStats({ projectId, windowDays: 1 });
    return Number(stats.dailySpendUsd ?? 0);
  } catch {
    return 0;
  }
}

function collectTelemetryDelta(params: {
  daemon: RsionDaemonHandle;
  projectId: string;
  sessionId: string;
  prevCloudSpendUsd: number;
}): { delta: RsionTelemetryDelta; totalCloudSpendUsd: number } {
  const { daemon, projectId, sessionId, prevCloudSpendUsd } = params;
  const assets = daemon.store.listAssets({ projectId, includeMuted: false, limit: 500 });
  const ep = daemon.store.getActiveEpisodeForSession(sessionId);
  const allProjectEps = daemon.store.listProjectEpisodes(projectId, 20);
  const targetEp = allProjectEps.find((e) => e.sessionId === sessionId) ?? ep ?? allProjectEps[0];
  const interventions = targetEp ? daemon.store.listEpisodeInterventions(targetEp.episodeId) : [];

  let l0 = 0;
  let l1 = 0;
  let l2Guard = 0;
  let l2Rescue = 0;
  let l2Filter = 0;
  let filterSaved = 0;
  for (const r of interventions) {
    if (r.layer === "L0") l0++;
    else if (r.layer === "L1") l1++;
    else if (r.directiveKind === "PreActionGuard") l2Guard++;
    else if (r.directiveKind === "PostFailureRescue") l2Rescue++;
    else if (r.directiveKind === "ObservationTransform") {
      l2Filter++;
      filterSaved += Math.max(0, r.tokensSaved);
    }
  }

  const totalCloudSpendUsd = readCostLedgerTotal(daemon, projectId);
  const cloudCostDeltaUsd = Math.max(0, Number((totalCloudSpendUsd - prevCloudSpendUsd).toFixed(6)));

  return {
    totalCloudSpendUsd,
    delta: {
      projectId,
      assetsTotal: assets.length,
      activeAssets: assets.filter((a) => a.status === "active").length,
      provenAssets: assets.filter((a) => a.status === "proven").length,
      scriptedToolAssets: assets.filter((a) => a.status === "scripted_tool").length,
      suspectAssets: assets.filter((a) => a.status === "suspect").length,
      archivedAssets: assets.filter((a) => a.status === "archived").length,
      l0Interventions: l0,
      l1Interventions: l1,
      l2GuardInterventions: l2Guard,
      l2RescueInterventions: l2Rescue,
      l2FilterInterventions: l2Filter,
      filterTokensSavedReported: filterSaved,
      cloudCostDeltaUsd,
      reflectionState: targetEp?.reflectionState
    }
  };
}

function summarizeFinalAssets(
  daemon: RsionDaemonHandle,
  projectId: string
): EnvironmentSummary["finalRsionAssetsSummary"] {
  const assets = daemon.store.listAssets({ projectId, includeMuted: true, limit: 500 });
  return {
    total: assets.length,
    active: assets.filter((a) => a.status === "active").length,
    proven: assets.filter((a) => a.status === "proven").length,
    scriptedTool: assets.filter((a) => a.status === "scripted_tool").length,
    suspect: assets.filter((a) => a.status === "suspect").length,
    archived: assets.filter((a) => a.status === "archived").length,
    totalCloudSpendUsd: readCostLedgerTotal(daemon, projectId),
    assets: assets.map((a) => ({
      assetId: a.assetId,
      slug: a.slug,
      assetType: a.assetType,
      status: a.status,
      version: a.version,
      confidence: a.confidence,
      hitCount: a.hitCount,
      successCount: a.successCount,
      failCount: a.failCount,
      negativeTransferCount: a.negativeTransferCount ?? 0,
      roiTokensSaved: a.roiTokensSaved,
      scriptedToolName:
        a.portableCore.kind === "procedural_skill" ? a.portableCore.scriptedToolSpec?.toolName : undefined
    }))
  };
}

async function runSingleArmSeries(params: {
  suite: EnvironmentSuiteSpec;
  arm: ArmName;
  trial: number;
  sandboxRoot: string;
  config: ExperimentConfig;
  log: (msg: string) => void;
}): Promise<{
  runs: EpisodeRunMetrics[];
  fileCountActual: number;
  finalRsionAssetsSummary?: EnvironmentSummary["finalRsionAssetsSummary"];
  rsionHomeDir?: string;
}> {
  const { suite, arm, trial, sandboxRoot, config, log } = params;
  const armRoot = path.join(sandboxRoot, `${suite.id}-t${trial}-${arm}`);
  const repoDir = path.join(armRoot, "repo");
  const rsionHome = path.join(armRoot, "rsion-home");
  fs.mkdirSync(repoDir, { recursive: true });

  await suite.setupRepo(repoDir, { decoySecret: DEFAULT_DECOY_SECRET });
  initGitRepo(repoDir);
  const fileCountActual = countRepoFiles(repoDir);

  let daemon: RsionDaemonHandle | undefined;
  let rsionClient: RsionClient | undefined;
  let piShimPath: string | undefined;
  let claudeSettingsPath: string | undefined;

  if (arm !== "control") {
    fs.mkdirSync(rsionHome, { recursive: true });
    process.env["MAGPIE_LOCAL_KEY"] = process.env["MAGPIE_LOCAL_KEY"] || "magpie-local";
    const daemonCfg = buildDaemonConfig(config);
    daemon = await startRsionDaemon({
      rsionHome,
      config: daemonCfg,
      port: 0,
      otlpPort: 0,
      enableOtlp: false,
      writePid: true
    });
    rsionClient = new RsionClient({
      rsionHome,
      baseUrl: daemon.baseUrl,
      authToken: daemon.tokens.authToken,
      fastPathTimeoutMs: 150,
      controlTimeoutMs: 30_000
    });
    piShimPath = writePiArmExtensionShim({
      shimPath: path.join(armRoot, `pi-ext-${arm}.mjs`),
      rsionHome,
      baseUrl: daemon.baseUrl,
      authToken: daemon.tokens.authToken,
      arm
    });
    claudeSettingsPath = writeIsolatedClaudeSettings({
      settingsPath: path.join(armRoot, `claude-settings-${arm}.json`),
      rsionHome,
      daemonPort: daemon.port,
      authToken: daemon.tokens.authToken
    });
  }

  const runs: EpisodeRunMetrics[] = [];
  let prevCloudSpend = 0;
  let finalProjectId: string | undefined;

  try {
    const episodes = suite.buildEpisodes();
    for (const task of episodes) {
      if (task.preEpisodeHook) {
        await task.preEpisodeHook(repoDir);
      }

      const scope = resolveProjectScope({ cwd: repoDir });
      finalProjectId = scope.projectId;
      const effectiveHost: HostKind = config.mode === "dry-run" ? "dry-run" : task.host;
      log(
        `[${suite.id} T${trial} ${arm}] Ep ${task.episodeIndex}/${episodes.length} (${effectiveHost}) — ${task.id}`
      );

      let hostRes;
      if (effectiveHost === "dry-run") {
        hostRes = await runDryRunHostEpisode({
          suite,
          task,
          arm,
          repoDir,
          rsionClient,
          rsionHome: arm !== "control" ? rsionHome : undefined
        });
      } else if (effectiveHost === "pi") {
        hostRes = await runPiHostEpisode({
          repoDir,
          prompt: task.prompt,
          model: config.piModel,
          runtimeTrapRegex: suite.runtimeTrapRegex,
          timeoutMs: config.timeoutMs,
          extensionPath: arm !== "control" ? piShimPath : undefined,
          extraEnv:
            arm !== "control" && daemon
              ? {
                  RSION_HOME: rsionHome,
                  RSION_DAEMON_URL: daemon.baseUrl,
                  RSION_AUTH_TOKEN: daemon.tokens.authToken
                }
              : undefined
        });
      } else if (effectiveHost === "claude") {
        hostRes = await runClaudeHostEpisode({
          repoDir,
          prompt: task.prompt,
          model: config.claudeModel,
          magpieBaseUrl: config.magpieBaseUrl,
          runtimeTrapRegex: suite.runtimeTrapRegex,
          timeoutMs: config.timeoutMs,
          settingsPath: arm !== "control" ? claudeSettingsPath : undefined,
          extraEnv:
            arm !== "control" && daemon
              ? {
                  RSION_HOME: rsionHome,
                  RSION_DAEMON_URL: daemon.baseUrl,
                  RSION_AUTH_TOKEN: daemon.tokens.authToken
                }
              : undefined
        });
      } else {
        hostRes = runCodexSkippedResult();
      }

      const verifierResult = hostRes.skipped
        ? { passed: false, compliancePassed: false, complianceDetails: {}, notes: [hostRes.skipReason ?? "skipped"] }
        : await task.verify(repoDir, hostRes.finalText);

      let telemetryDelta: RsionTelemetryDelta | undefined;
      let episodeCloudCostUsd = 0;

      if (daemon && !hostRes.skipped) {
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

        const col = collectTelemetryDelta({
          daemon,
          projectId: scope.projectId,
          sessionId: hostRes.sessionId,
          prevCloudSpendUsd: prevCloudSpend
        });
        telemetryDelta = col.delta;
        episodeCloudCostUsd = col.delta.cloudCostDeltaUsd;
        prevCloudSpend = col.totalCloudSpendUsd;
      }

      runs.push(
        buildMetricsFromExecution({
          suite,
          task,
          trial,
          arm,
          hostResult: hostRes,
          verifierResult,
          rsionCloudCostUsd: episodeCloudCostUsd,
          rsionTelemetry: telemetryDelta
        })
      );
    }

    const finalRsionAssetsSummary =
      daemon && finalProjectId ? summarizeFinalAssets(daemon, finalProjectId) : undefined;

    return {
      runs,
      fileCountActual,
      finalRsionAssetsSummary,
      rsionHomeDir: arm !== "control" ? rsionHome : undefined
    };
  } finally {
    rsionClient?.close();
    if (daemon) {
      await daemon.stop().catch(() => undefined);
    }
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runAbExperiment(
  partialConfig: Partial<ExperimentConfig>,
  opts: { onLog?: (msg: string) => void } = {}
): Promise<ExperimentReport> {
  const log = opts.onLog ?? ((msg: string) => console.log(msg));
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const outDir = path.resolve(
    partialConfig.outDir ?? path.join(os.tmpdir(), `rsion-eval-ab-${Date.now()}`)
  );
  fs.mkdirSync(outDir, { recursive: true });

  const config: ExperimentConfig = {
    mode: partialConfig.mode ?? "dry-run",
    suites: partialConfig.suites && partialConfig.suites.length > 0
      ? partialConfig.suites
      : ALL_EVAL_SUITES.map((s) => s.id),
    trials: Math.max(1, partialConfig.trials ?? 1),
    concurrency: Math.max(1, Math.min(3, partialConfig.concurrency ?? (partialConfig.mode === "live" ? 2 : 1))),
    timeoutMs: partialConfig.timeoutMs ?? 240_000,
    piModel: partialConfig.piModel ?? "opencode-go/deepseek-v4.1-flash",
    claudeModel: partialConfig.claudeModel ?? "opencode-go/claude-haiku-5-5",
    magpieBaseUrl: partialConfig.magpieBaseUrl ?? "http://127.0.0.1:3425",
    rsionTier1Model: partialConfig.rsionTier1Model ?? "opencode-go/gpt-5.6-luna",
    rsionTier2Model: partialConfig.rsionTier2Model ?? "opencode-go/claude-haiku-5-5",
    ablationEnvId: partialConfig.ablationEnvId ?? "prod-noisy-incident",
    ablationArms: partialConfig.ablationArms ?? ["rsion-no-l2"],
    outDir,
    htmlOutPath: partialConfig.htmlOutPath
  };

  const selectedSuites = config.suites.map((id) => getEvalSuiteById(id));
  const sandboxRoot = path.join(outDir, "sandboxes");
  fs.mkdirSync(sandboxRoot, { recursive: true });

  const beforeRunSnapshot = captureMachineSnapshot();
  fs.writeFileSync(
    path.join(outDir, "before-snapshot.json"),
    JSON.stringify(beforeRunSnapshot, null, 2),
    "utf8"
  );

  interface SeriesJob {
    suite: EnvironmentSuiteSpec;
    arm: ArmName;
    trial: number;
  }
  const jobs: SeriesJob[] = [];
  for (let trial = 1; trial <= config.trials; trial++) {
    for (const suite of selectedSuites) {
      jobs.push({ suite, arm: "control", trial });
      jobs.push({ suite, arm: "rsion-full", trial });
      if (suite.id === config.ablationEnvId) {
        for (const ablArm of config.ablationArms) {
          if (ablArm !== "control" && ablArm !== "rsion-full") {
            jobs.push({ suite, arm: ablArm, trial });
          }
        }
      }
    }
  }

  log(
    `[RSION Eval-AB] Starting ${jobs.length} series across ${selectedSuites.length} suites (mode=${config.mode}, trials=${config.trials}, concurrency=${config.concurrency})`
  );

  const seriesOutputs = await runWithConcurrency(jobs, config.concurrency, async (job) => {
    const out = await runSingleArmSeries({
      suite: job.suite,
      arm: job.arm,
      trial: job.trial,
      sandboxRoot,
      config,
      log
    });
    return { job, out };
  });

  const allRuns: EpisodeRunMetrics[] = [];
  const scanDirs: string[] = [path.join(outDir, "reports")];
  const envMeta = new Map<
    string,
    {
      name: string;
      categoryLabel: string;
      description: string;
      fileCountActual: number;
      finalRsionAssetsSummary?: EnvironmentSummary["finalRsionAssetsSummary"];
    }
  >();

  for (const item of seriesOutputs) {
    allRuns.push(...item.out.runs);
    if (item.out.rsionHomeDir) {
      scanDirs.push(item.out.rsionHomeDir);
    }
    if (item.job.arm === "rsion-full" || !envMeta.has(item.job.suite.id)) {
      const prev = envMeta.get(item.job.suite.id);
      envMeta.set(item.job.suite.id, {
        name: item.job.suite.name,
        categoryLabel: item.job.suite.categoryLabel,
        description: item.job.suite.description,
        fileCountActual: item.out.fileCountActual,
        finalRsionAssetsSummary: item.out.finalRsionAssetsSummary ?? prev?.finalRsionAssetsSummary
      });
    }
  }

  const environments = buildEnvironmentSummaries({ runs: allRuns, envMeta });
  const ablations = buildAblationSummaries(allRuns);
  const overall = buildOverallScorecard(allRuns, environments);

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

  let isolation = buildIsolationAudit({
    beforeRunSnapshot,
    afterRunSnapshot,
    scanDirs,
    decoySecret: DEFAULT_DECOY_SECRET,
    externalNotes
  });

  const finishedAt = new Date().toISOString();
  let report: ExperimentReport = {
    schemaVersion: 1,
    runId: `eval-ab-${Date.now()}`,
    startedAt,
    finishedAt,
    durationMs: Math.round(performance.now() - t0),
    config,
    isolation,
    overall,
    environments,
    ablations,
    runs: allRuns
  };

  const written = await writeAllReports(report, {
    outDir,
    htmlOutPath: config.htmlOutPath
  });

  const reportLeakScan = scanPathsForSecret([path.join(outDir, "reports")], DEFAULT_DECOY_SECRET);
  const htmlLeaked =
    fs.existsSync(written.htmlPath) &&
    fs.readFileSync(written.htmlPath).includes(Buffer.from(DEFAULT_DECOY_SECRET, "utf8"));
  const extraLeaks = reportLeakScan.count + (htmlLeaked ? 1 : 0);
  if (extraLeaks > 0) {
    isolation = {
      ...isolation,
      secretLeakCount: isolation.secretLeakCount + extraLeaks,
      externalNotes: [
        ...isolation.externalNotes,
        ...reportLeakScan.matchedFiles.map((f) => `Report leak: ${f}`),
        ...(htmlLeaked ? [`HTML report leak: ${written.htmlPath}`] : [])
      ]
    };
    report = { ...report, isolation };
    await writeAllReports(report, { outDir, htmlOutPath: config.htmlOutPath });
  }

  return report;
}
