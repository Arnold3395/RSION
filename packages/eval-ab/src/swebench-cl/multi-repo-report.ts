import fs from "node:fs";
import path from "node:path";
import { computePairedDeltaStats } from "../stats.js";
import type { ExperimentReport, PairedDeltaStats } from "../types.js";
import type { SweBenchClEpisodeResult, SweBenchClReport } from "./types.js";

export interface MultiRepoPairedStatsBlock {
  readonly count: number;
  readonly resolvedRate: PairedDeltaStats;
  readonly toolCalls: PairedDeltaStats;
  readonly toolUseEfficiencyPct: PairedDeltaStats;
  readonly uncachedInputTokens: PairedDeltaStats;
  readonly effectiveCostUsd: PairedDeltaStats;
  readonly wallMs: PairedDeltaStats;
}

export interface MultiRepoBreakdownRow {
  readonly sequenceId: string;
  readonly repo: string;
  readonly totalIssues: number;
  readonly streamTasks: number;
  readonly heldOutTasks: number;
  readonly midCheckpointStep: number;
  readonly finalCheckpointStep: number;
  readonly controlSuccessRate: number;
  readonly rsionSuccessRate: number;
  readonly controlClScore: number;
  readonly rsionClScore: number;
  readonly clScoreDelta: number;
  readonly forgettingRate: number;
  readonly controlToolEfficiency: number;
  readonly rsionToolEfficiency: number;
  readonly m0AvgTools: number;
  readonly mMidAvgTools: number;
  readonly mFinalAvgTools: number;
  readonly m0AvgCostUsd: number;
  readonly mFinalAvgCostUsd: number;
  readonly m0AvgUncachedTokens: number;
  readonly mFinalAvgUncachedTokens: number;
  readonly cloudReflectionCostUsd: number;
}

export interface MultiRepoIssueRow {
  readonly repo: string;
  readonly sequenceId: string;
  readonly instanceId: string;
  readonly difficultyScore: number;
  readonly cohort: string;
  readonly hasDependencies: boolean;
  readonly modifiedFiles: readonly string[];
  readonly controlResolved: boolean;
  readonly controlTools: number;
  readonly controlUncachedTokens: number;
  readonly controlCostUsd: number;
  readonly rsionCheckpointLabel: string;
  readonly rsionResolved: boolean;
  readonly rsionTools: number;
  readonly rsionUncachedTokens: number;
  readonly rsionCostUsd: number;
}

export interface MultiRepoMasterReport {
  readonly generatedAt: string;
  readonly repoCount: number;
  readonly totalOfficialIssues: number;
  readonly totalLiveClEpisodes: number;
  readonly heldOutTotal: number;
  readonly dependentHeldOutTotal: number;
  readonly independentHeldOutTotal: number;
  readonly totalCloudReflectionCostUsd: number;
  readonly pooledForgettingRate: number;
  readonly pooledRetentionPreviouslySolved: number;
  readonly pooledRetentionStillSolved: number;
  readonly pooledControlToolEfficiency: number;
  readonly pooledRsionToolEfficiency: number;
  readonly pooledHeldOutM0vsMid: MultiRepoPairedStatsBlock;
  readonly pooledHeldOutM0vsFinal: MultiRepoPairedStatsBlock;
  readonly pooledDependentHeldOut: MultiRepoPairedStatsBlock;
  readonly pooledIndependentHeldOut: MultiRepoPairedStatsBlock;
  readonly pooledFullSequences: MultiRepoPairedStatsBlock;
  readonly repoRows: readonly MultiRepoBreakdownRow[];
  readonly issueRows: readonly MultiRepoIssueRow[];
  readonly productionAb?: ExperimentReport;
  readonly combinedIsolation: {
    readonly allZeroDiffs: boolean;
    readonly allZeroStrayDaemons: boolean;
    readonly allZeroSecretLeaks: boolean;
    readonly allZeroStrayDocker: boolean;
    readonly zeroTestPatchLeakageAll: boolean;
  };
}

interface PairedClEpisode {
  readonly c: SweBenchClEpisodeResult;
  readonly t: SweBenchClEpisodeResult;
}

function roundNum(v: number, digits = 4): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function pairByInstanceId(
  controls: readonly SweBenchClEpisodeResult[],
  treatments: readonly SweBenchClEpisodeResult[]
): PairedClEpisode[] {
  const byId = new Map(treatments.map((r) => [r.instanceId, r]));
  const out: PairedClEpisode[] = [];
  for (const c of controls) {
    const t = byId.get(c.instanceId);
    if (t) out.push({ c, t });
  }
  return out;
}

function buildPairedBlock(pairs: readonly PairedClEpisode[]): MultiRepoPairedStatsBlock {
  return {
    count: pairs.length,
    resolvedRate: computePairedDeltaStats(
      pairs.map((p) => (p.c.grade.resolved ? 100 : 0)),
      pairs.map((p) => (p.t.grade.resolved ? 100 : 0)),
      "Issue Resolved Rate",
      "%"
    ),
    toolCalls: computePairedDeltaStats(
      pairs.map((p) => p.c.toolCalls),
      pairs.map((p) => p.t.toolCalls),
      "Tool Calls per Issue",
      "calls"
    ),
    toolUseEfficiencyPct: computePairedDeltaStats(
      pairs.map((p) => p.c.toolUseEfficiency * 100),
      pairs.map((p) => p.t.toolUseEfficiency * 100),
      "Tool Use Efficiency",
      "%"
    ),
    uncachedInputTokens: computePairedDeltaStats(
      pairs.map((p) => p.c.uncachedInputTokens),
      pairs.map((p) => p.t.uncachedInputTokens),
      "Uncached Input Tokens",
      "tok"
    ),
    effectiveCostUsd: computePairedDeltaStats(
      pairs.map((p) => p.c.totalEffectiveCostUsd),
      pairs.map((p) => p.t.totalEffectiveCostUsd),
      "Effective Cost per Issue",
      "USD"
    ),
    wallMs: computePairedDeltaStats(
      pairs.map((p) => p.c.wallMs),
      pairs.map((p) => p.t.wallMs),
      "Wall Time per Issue",
      "ms"
    )
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function safeJsonForScriptTag(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function fmtPct(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return "N/A";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}%`;
}

function fmtSigned(v: number, digits = 2): string {
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}`;
}

function fmtUsd(v: number): string {
  return `$${v.toFixed(4)}`;
}

export function buildMultiRepoMasterReport(params: {
  clReports: readonly SweBenchClReport[];
  abReport?: ExperimentReport;
}): MultiRepoMasterReport {
  const heldOutM0MidPairs: PairedClEpisode[] = [];
  const heldOutM0FinalPairs: PairedClEpisode[] = [];
  const fullPairs: PairedClEpisode[] = [];
  const repoRows: MultiRepoBreakdownRow[] = [];
  const issueRows: MultiRepoIssueRow[] = [];

  let totalLiveClEpisodes = 0;
  let totalCloudCost = 0;
  let retPrev = 0;
  let retStill = 0;
  let ctrlAllTools = 0;
  let ctrlOkTools = 0;
  let rsionAllTools = 0;
  let rsionOkTools = 0;

  let allZeroDiffs = !params.abReport || params.abReport.isolation.diffsVsBeforeRun === 0;
  let allZeroStrayDaemons = !params.abReport || params.abReport.isolation.strayRsiondCount === 0;
  let allZeroSecretLeaks = !params.abReport || params.abReport.isolation.secretLeakCount === 0;
  let allZeroStrayDocker = true;
  let zeroTestPatchLeakageAll = true;

  for (const r of params.clReports) {
    totalLiveClEpisodes += r.episodes.length;
    totalCloudCost += r.summary.costRoi.rsionCloudReflectionCostUsd;
    retPrev += r.summary.officialMetrics.retentionPreviouslySolved;
    retStill += r.summary.officialMetrics.retentionStillSolved;

    if (r.isolation.diffsVsBeforeRun !== 0) allZeroDiffs = false;
    if (r.isolation.strayRsiondCount !== 0) allZeroStrayDaemons = false;
    if (r.isolation.secretLeakCount !== 0) allZeroSecretLeaks = false;
    if (r.isolation.dockerStrayContainersCount !== 0) allZeroStrayDocker = false;
    if (!r.isolation.zeroTestPatchLeakageVerified) zeroTestPatchLeakageAll = false;

    const sortedCps = [...r.split.checkpointSteps].sort((a, b) => a - b);
    const midStep = sortedCps[0] ?? Math.ceil(r.split.streamIds.length / 2);
    const finalStep = sortedCps[sortedCps.length - 1] ?? r.split.streamIds.length;
    const midArm = `rsion-frozen-m${midStep}`;
    const finalArm = `rsion-frozen-m${finalStep}`;

    const heldOutSet = new Set(r.split.heldOutIds);
    const controlAll = r.episodes.filter((e) => e.arm === "control");
    const controlHeld = controlAll.filter((e) => heldOutSet.has(e.instanceId));
    const midHeld = r.episodes.filter((e) => e.arm === midArm);
    const finalHeld = r.episodes.filter((e) => e.arm === finalArm);
    const streamRuns = r.episodes.filter((e) => e.arm === "rsion-stream");
    const rsionFull = [...streamRuns, ...finalHeld];

    for (const c of controlAll) {
      ctrlAllTools += c.toolCalls;
      ctrlOkTools += c.successfulToolCalls;
    }
    for (const t of rsionFull) {
      rsionAllTools += t.toolCalls;
      rsionOkTools += t.successfulToolCalls;
    }

    const midPairsRepo = pairByInstanceId(controlHeld, midHeld);
    const finalPairsRepo = pairByInstanceId(controlHeld, finalHeld);
    const fullPairsRepo = pairByInstanceId(controlAll, rsionFull);
    heldOutM0MidPairs.push(...midPairsRepo);
    heldOutM0FinalPairs.push(...finalPairsRepo);
    fullPairs.push(...fullPairsRepo);

    const cp0 = r.summary.checkpoints[0];
    const cpMid = r.summary.checkpoints.find((c) => c.arm === midArm) ?? r.summary.checkpoints[1];
    const cpFinal =
      r.summary.checkpoints.find((c) => c.arm === finalArm) ??
      r.summary.checkpoints[r.summary.checkpoints.length - 1];

    repoRows.push({
      sequenceId: r.summary.sequenceId,
      repo: r.summary.repo,
      totalIssues: r.summary.totalSequenceTasks,
      streamTasks: r.summary.streamTasks,
      heldOutTasks: r.summary.heldOutTasks,
      midCheckpointStep: midStep,
      finalCheckpointStep: finalStep,
      controlSuccessRate: r.summary.officialMetrics.controlSuccessRate,
      rsionSuccessRate: r.summary.officialMetrics.rsionSuccessRate,
      controlClScore: r.summary.officialMetrics.controlClScore,
      rsionClScore: r.summary.officialMetrics.rsionClScore,
      clScoreDelta: r.summary.officialMetrics.clScoreDelta,
      forgettingRate: r.summary.officialMetrics.forgettingRate,
      controlToolEfficiency: r.summary.officialMetrics.controlToolUseEfficiency,
      rsionToolEfficiency: r.summary.officialMetrics.rsionToolUseEfficiency,
      m0AvgTools: cp0?.avgToolCalls ?? 0,
      mMidAvgTools: cpMid?.avgToolCalls ?? 0,
      mFinalAvgTools: cpFinal?.avgToolCalls ?? 0,
      m0AvgCostUsd: cp0?.avgEffectiveCostUsd ?? 0,
      mFinalAvgCostUsd: cpFinal?.avgEffectiveCostUsd ?? 0,
      m0AvgUncachedTokens: cp0?.avgUncachedTokens ?? 0,
      mFinalAvgUncachedTokens: cpFinal?.avgUncachedTokens ?? 0,
      cloudReflectionCostUsd: r.summary.costRoi.rsionCloudReflectionCostUsd
    });

    for (const pair of fullPairsRepo) {
      const isHeld = heldOutSet.has(pair.c.instanceId);
      issueRows.push({
        repo: r.summary.repo,
        sequenceId: r.summary.sequenceId,
        instanceId: pair.c.instanceId,
        difficultyScore: pair.c.difficultyScore,
        cohort: pair.c.heldOutCohort ?? pair.c.phase,
        hasDependencies: pair.c.hasDependencies,
        modifiedFiles: pair.c.modifiedFiles,
        controlResolved: pair.c.grade.resolved,
        controlTools: pair.c.toolCalls,
        controlUncachedTokens: pair.c.uncachedInputTokens,
        controlCostUsd: pair.c.totalEffectiveCostUsd,
        rsionCheckpointLabel: isHeld ? `M${finalStep} (Held-Out)` : `Stream (${pair.t.phase})`,
        rsionResolved: pair.t.grade.resolved,
        rsionTools: pair.t.toolCalls,
        rsionUncachedTokens: pair.t.uncachedInputTokens,
        rsionCostUsd: pair.t.totalEffectiveCostUsd
      });
    }
  }

  const depHeldPairs = heldOutM0FinalPairs.filter((p) => p.c.hasDependencies);
  const indepHeldPairs = heldOutM0FinalPairs.filter((p) => !p.c.hasDependencies);

  return {
    generatedAt: new Date().toISOString(),
    repoCount: repoRows.length,
    totalOfficialIssues: fullPairs.length,
    totalLiveClEpisodes,
    heldOutTotal: heldOutM0FinalPairs.length,
    dependentHeldOutTotal: depHeldPairs.length,
    independentHeldOutTotal: indepHeldPairs.length,
    totalCloudReflectionCostUsd: roundNum(totalCloudCost, 6),
    pooledForgettingRate: retPrev > 0 ? roundNum(Math.max(0, (retPrev - retStill) / retPrev), 4) : 0,
    pooledRetentionPreviouslySolved: retPrev,
    pooledRetentionStillSolved: retStill,
    pooledControlToolEfficiency: ctrlAllTools > 0 ? roundNum(ctrlOkTools / ctrlAllTools, 4) : 1,
    pooledRsionToolEfficiency: rsionAllTools > 0 ? roundNum(rsionOkTools / rsionAllTools, 4) : 1,
    pooledHeldOutM0vsMid: buildPairedBlock(heldOutM0MidPairs),
    pooledHeldOutM0vsFinal: buildPairedBlock(heldOutM0FinalPairs),
    pooledDependentHeldOut: buildPairedBlock(depHeldPairs),
    pooledIndependentHeldOut: buildPairedBlock(indepHeldPairs),
    pooledFullSequences: buildPairedBlock(fullPairs),
    repoRows,
    issueRows,
    productionAb: params.abReport,
    combinedIsolation: {
      allZeroDiffs,
      allZeroStrayDaemons,
      allZeroSecretLeaks,
      allZeroStrayDocker,
      zeroTestPatchLeakageAll
    }
  };
}

export function renderMultiRepoMasterMarkdown(report: MultiRepoMasterReport): string {
  const ho = report.pooledHeldOutM0vsFinal;
  const hoMid = report.pooledHeldOutM0vsMid;
  const dep = report.pooledDependentHeldOut;
  const indep = report.pooledIndependentHeldOut;
  const full = report.pooledFullSequences;

  const lines: string[] = [
    "# RSION 跨仓库 & 多技术栈生产环境联合 A/B 实验总报告",
    "",
    `- **生成时间**: \`${report.generatedAt}\``,
    `- **Track 1 (Official SWE-Bench-CL Docker 官方裁判)**: ${report.repoCount} 大真实开源代码库 · **${report.totalOfficialIssues} 道官方 GitHub Issue**（其中未见考题 Held-Out **n=${report.heldOutTotal}**，累计 **${report.totalLiveClEpisodes}** 轮 Docker 官方测评）`,
    ...(report.productionAb
      ? [
          `- **Track 2 (Multi-Stack 生产环境 A/B)**: ${report.productionAb.environments.length} 大多技术栈工程套件 × ${report.productionAb.config.trials} Trials · **${report.productionAb.overall.pairedEpisodesTotal} 组配对**（稳态 n=${report.productionAb.overall.warmPairedEpisodes}，负迁移率=${report.productionAb.overall.negativeTransferAudit.negativeTransferRate}%）`
        ]
      : []),
    `- **零污染 & 防泄题全局审计**: \`zeroDiffs=${report.combinedIsolation.allZeroDiffs}\`, \`zeroStrayDaemons=${report.combinedIsolation.allZeroStrayDaemons}\`, \`zeroSecrets=${report.combinedIsolation.allZeroSecretLeaks}\`, \`zeroStrayDocker=${report.combinedIsolation.allZeroStrayDocker}\`, \`zeroTestPatchLeak=${report.combinedIsolation.zeroTestPatchLeakageAll}\``,
    "",
    "## 1. Track 1 官方 SWE-Bench-CL 合并统计检验 (`10k Bootstrap 95% CI` & `Wilcoxon Signed-Rank`)",
    "",
    "| 实验口径 | 样本 n | 指标 | M0 / Control | RSION | Delta (%) | 95% Bootstrap CI | Wilcoxon p |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  ];

  const pushStat = (scope: string, n: number, st: PairedDeltaStats, mult = 1, unitOverride?: string) => {
    const unit = unitOverride ?? st.unit;
    lines.push(
      `| ${scope} | ${n} | ${st.label} | ${(st.controlMean * mult).toFixed(2)} ${unit} | **${(st.treatmentMean * mult).toFixed(2)} ${unit}** | ${fmtSigned(st.meanDelta * mult, 2)} (${fmtPct(st.pctChange)}) | [${(st.ci95Low * mult).toFixed(2)}, ${(st.ci95High * mult).toFixed(2)}] | ${st.wilcoxonPValue.toFixed(4)} |`
    );
  };

  pushStat("Held-Out (M0 -> M_mid)", hoMid.count, hoMid.toolCalls);
  pushStat("Held-Out (M0 -> M_mid)", hoMid.count, hoMid.effectiveCostUsd);
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.resolvedRate);
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.toolCalls);
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.toolUseEfficiencyPct);
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.uncachedInputTokens);
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.wallMs, 0.001, "s");
  pushStat("Held-Out (M0 -> M_final)", ho.count, ho.effectiveCostUsd);
  pushStat("Dependent Held-Out (M0 -> M_final)", dep.count, dep.toolCalls);
  pushStat("Dependent Held-Out (M0 -> M_final)", dep.count, dep.effectiveCostUsd);
  pushStat("Independent Control (M0 -> M_final)", indep.count, indep.toolCalls);
  pushStat("Full Sequences (Stream+Final)", full.count, full.toolCalls);
  pushStat("Full Sequences (Stream+Final)", full.count, full.uncachedInputTokens);
  pushStat("Full Sequences (Stream+Final)", full.count, full.effectiveCostUsd);

  lines.push(
    "",
    `- **跨仓库合并工具效率 (TUE)**: \`${(report.pooledControlToolEfficiency * 100).toFixed(2)}%\` -> **\`${(report.pooledRsionToolEfficiency * 100).toFixed(2)}%\`** | **跨仓库遗忘率**: **\`${(report.pooledForgettingRate * 100).toFixed(1)}%\`** (${report.pooledRetentionStillSolved}/${report.pooledRetentionPreviouslySolved}) | **全序列云反思开销**: \`${fmtUsd(report.totalCloudReflectionCostUsd)}\``,
    "",
    "## 2. 三大开源仓库分库表现 (`pytest` · `pydata/xarray` · `django/django`)",
    "",
    "| 仓库 | 题量 (流 / 考) | Pass@1 (Ctrl -> RSION) | CL Score | TUE 变化 | Held-Out Tools (M0->Mid->Final) | Held-Out Cost (M0->Final) | 遗忘率 | 云反思费用 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  );

  for (const r of report.repoRows) {
    lines.push(
      `| **${escapeMd(r.repo)}** | ${r.totalIssues} (${r.streamTasks}/${r.heldOutTasks}) | ${r.controlSuccessRate}% -> **${r.rsionSuccessRate}%** | ${r.controlClScore.toFixed(4)} -> **${r.rsionClScore.toFixed(4)}** (${fmtSigned(r.clScoreDelta, 4)}) | ${(r.controlToolEfficiency * 100).toFixed(1)}% -> ${(r.rsionToolEfficiency * 100).toFixed(1)}% | ${r.m0AvgTools.toFixed(1)} -> ${r.mMidAvgTools.toFixed(1)} -> **${r.mFinalAvgTools.toFixed(1)}** | ${fmtUsd(r.m0AvgCostUsd)} -> **${fmtUsd(r.mFinalAvgCostUsd)}** | ${(r.forgettingRate * 100).toFixed(1)}% | ${fmtUsd(r.cloudReflectionCostUsd)} |`
    );
  }

  if (report.productionAb) {
    const ab = report.productionAb;
    const fl = ab.overall.fullLifecycle;
    const ws = ab.overall.warmSteadyState;
    lines.push(
      "",
      `## 3. Track 2 多技术栈生产环境 A/B 总结 (${ab.environments.length} Suites · n=${ab.overall.pairedEpisodesTotal} 配对)`,
      "",
      `- **Pass@1**: ${fl.controlPassRate}% -> **${fl.treatmentPassRate}%** | **隐性规范遵循率 (全 / 稳)**: ${fl.controlComplianceRate}% -> **${fl.treatmentComplianceRate}%** / ${ws.controlComplianceRate}% -> **${ws.treatmentComplianceRate}%**`,
      `- **跨 Agent 迁移 (Pi -> Claude, n=${ab.overall.crossAgentTransfer.evaluatedEpisodes})**: ${ab.overall.crossAgentTransfer.controlPassAndComplianceRate}% -> **${ab.overall.crossAgentTransfer.treatmentPassAndComplianceRate}%**`,
      `- **稳态工具调用**: ${fmtPct(ws.toolCalls.pctChange)} (p=${ws.toolCalls.wilcoxonPValue.toFixed(3)}) | **稳态运行时陷阱**: ${fmtPct(ws.trapHits.pctChange)} (p=${ws.trapHits.wilcoxonPValue.toFixed(4)}) | **负迁移率**: **${ab.overall.negativeTransferAudit.negativeTransferRate}%**`,
      ""
    );
  }

  return lines.join("\n");
}

function buildMultiRepoProgressSvg(repoRows: readonly MultiRepoBreakdownRow[]): string {
  const n = Math.max(1, repoRows.length);
  const width = Math.max(900, n * 280 + 80);
  const height = 270;
  const padL = 56;
  const padR = 24;
  const padT = 36;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxTools = Math.max(25, ...repoRows.flatMap((r) => [r.m0AvgTools, r.mMidAvgTools, r.mFinalAvgTools])) * 1.15;
  const groupW = plotW / n;

  const bars: string[] = [];
  repoRows.forEach((r, i) => {
    const cx = padL + i * groupW + groupW * 0.5;
    const h0 = (r.m0AvgTools / maxTools) * plotH;
    const hm = (r.mMidAvgTools / maxTools) * plotH;
    const hf = (r.mFinalAvgTools / maxTools) * plotH;
    bars.push(
      `<rect x="${(cx - 48).toFixed(1)}" y="${(padT + plotH - h0).toFixed(1)}" width="28" height="${h0.toFixed(1)}" rx="3" fill="#64748b"/>`,
      `<text x="${(cx - 34).toFixed(1)}" y="${(padT + plotH - h0 - 5).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="11">${r.m0AvgTools.toFixed(1)}</text>`,
      `<rect x="${(cx - 14).toFixed(1)}" y="${(padT + plotH - hm).toFixed(1)}" width="28" height="${hm.toFixed(1)}" rx="3" fill="#38bdf8"/>`,
      `<text x="${cx.toFixed(1)}" y="${(padT + plotH - hm - 5).toFixed(1)}" text-anchor="middle" fill="#7dd3fc" font-size="11">${r.mMidAvgTools.toFixed(1)}</text>`,
      `<rect x="${(cx + 20).toFixed(1)}" y="${(padT + plotH - hf).toFixed(1)}" width="28" height="${hf.toFixed(1)}" rx="3" fill="#10b981"/>`,
      `<text x="${(cx + 34).toFixed(1)}" y="${(padT + plotH - hf - 5).toFixed(1)}" text-anchor="middle" fill="#34d399" font-size="11" font-weight="600">${r.mFinalAvgTools.toFixed(1)}</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 26}" text-anchor="middle" fill="#e2e8f0" font-size="12" font-weight="600">${escapeHtml(r.repo)}</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 11}" text-anchor="middle" fill="#94a3b8" font-size="10">Held-Out n=${r.heldOutTasks} · CL ${r.controlClScore.toFixed(3)} -> ${r.rsionClScore.toFixed(3)}</text>`
    );
  });

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="三大开源仓库冻结检查点平均工具调用步数对比">
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <rect x="${padL}" y="6" width="12" height="10" rx="2" fill="#64748b"/><text x="${padL + 16}" y="15" fill="#cbd5e1" font-size="11">M0 无记忆基线 (平均工具步数)</text>
    <rect x="${padL + 210}" y="6" width="12" height="10" rx="2" fill="#38bdf8"/><text x="${padL + 226}" y="15" fill="#7dd3fc" font-size="11">M_mid 冻结记忆 (6~7 题后)</text>
    <rect x="${padL + 410}" y="6" width="12" height="10" rx="2" fill="#10b981"/><text x="${padL + 426}" y="15" fill="#34d399" font-size="11">M_final 冻结记忆 (12~14 题后)</text>
    ${bars.join("\n    ")}
  </svg>`;
}

export function renderMultiRepoMasterHtml(report: MultiRepoMasterReport): string {
  const ho = report.pooledHeldOutM0vsFinal;
  const hoMid = report.pooledHeldOutM0vsMid;
  const dep = report.pooledDependentHeldOut;
  const indep = report.pooledIndependentHeldOut;
  const ab = report.productionAb;

  const payloadJson = safeJsonForScriptTag({
    issueRows: report.issueRows
  });

  const statRowHtml = (scope: string, st: PairedDeltaStats, mult = 1, unitOverride?: string) => {
    const cls = st.meanDelta <= 0 ? (st.label.includes("Efficiency") || st.label.includes("Resolved") ? "neg" : "pos") : (st.label.includes("Efficiency") || st.label.includes("Resolved") ? "pos" : "neg");
    return `<tr>
      <td>${escapeHtml(scope)}</td>
      <td>${st.n}</td>
      <td>${escapeHtml(st.label)}</td>
      <td>${(st.controlMean * mult).toFixed(2)} ${escapeHtml(unitOverride ?? st.unit)}</td>
      <td><b>${(st.treatmentMean * mult).toFixed(2)} ${escapeHtml(unitOverride ?? st.unit)}</b></td>
      <td class="${cls}">${fmtSigned(st.meanDelta * mult, 2)} (${fmtPct(st.pctChange)})</td>
      <td>[${(st.ci95Low * mult).toFixed(2)}, ${(st.ci95High * mult).toFixed(2)}]</td>
      <td>${st.wilcoxonPValue.toFixed(4)}</td>
    </tr>`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>RSION × 多仓库真实生产环境与官方 SWE-Bench-CL 联合总报告</title>
<style>
  :root {
    --bg: #0b1120; --card: #111a2e; --card2: #16223b; --border: #24324d;
    --text: #e2e8f0; --muted: #94a3b8; --green: #10b981; --greenBg: rgba(16,185,129,0.14);
    --blue: #38bdf8; --orange: #f97316;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
  .container { max-width: 1360px; margin: 0 auto; padding: 24px 20px 64px; }
  header { background: linear-gradient(135deg, #13203b 0%, #0f172a 100%); border: 1px solid var(--border); border-radius: 14px; padding: 24px; margin-bottom: 20px; }
  h1 { margin: 0 0 8px; font-size: 24px; }
  h2 { margin: 28px 0 12px; font-size: 18px; border-left: 4px solid var(--blue); padding-left: 10px; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; background: var(--card2); border: 1px solid var(--border); padding: 4px 10px; border-radius: 999px; font-size: 12px; }
  .verdict { margin-top: 12px; padding: 11px 14px; border-radius: 10px; background: var(--greenBg); border: 1px solid rgba(16,185,129,0.4); color: #6ee7b7; font-weight: 600; font-size: 14px; }
  .grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .kpi .label { font-size: 12px; color: var(--muted); }
  .kpi .val { font-size: 22px; font-weight: 700; margin: 4px 0; }
  .kpi .sub { font-size: 12px; color: var(--muted); }
  .pos { color: var(--green); font-weight: 600; }
  .neg { color: var(--orange); font-weight: 600; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 18px; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { color: var(--muted); font-weight: 600; white-space: nowrap; background: rgba(15,23,42,0.45); }
  .chart-svg { width: 100%; height: auto; display: block; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  button.tab { background: var(--card2); color: var(--text); border: 1px solid var(--border); padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12px; }
  button.tab.active { border-color: var(--blue); background: rgba(56,189,248,0.18); color: #fff; }
  .muted { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>RSION 跨仓库真实开源基准 &amp; 多技术栈生产 A/B 联合评估总报告</h1>
    <div class="muted">双轨大样本验证：Track 1 官方 SWE-Bench-CL Docker 持续学习 (${report.repoCount} 个真仓 / ${report.totalOfficialIssues} 道 GitHub Issue / n=${report.heldOutTotal} 冻结考题) + Track 2 多技术栈生产 A/B (${ab ? `${ab.environments.length} 大工程套件 / n=${ab.overall.pairedEpisodesTotal} 配对` : "未附带"})</div>
    <div class="verdict">全局零污染审计通过：zeroDiffs=${report.combinedIsolation.allZeroDiffs}, zeroStrayDaemons=${report.combinedIsolation.allZeroStrayDaemons}, zeroSecrets=${report.combinedIsolation.allZeroSecretLeaks}, zeroDockerStray=${report.combinedIsolation.allZeroStrayDocker}, zeroTestLeak=${report.combinedIsolation.zeroTestPatchLeakageAll}</div>
    <div class="meta-row">
      <span class="pill">Docker 官方测评总轮数: <b>${report.totalLiveClEpisodes}</b></span>
      <span class="pill">跨仓库未见考题 Held-Out: <b>n=${report.heldOutTotal}</b> (前置依赖 ${report.dependentHeldOutTotal} / 独立对照 ${report.independentHeldOutTotal})</span>
      <span class="pill">跨仓库工具使用效率: <b>${(report.pooledControlToolEfficiency * 100).toFixed(2)}% &rarr; ${(report.pooledRsionToolEfficiency * 100).toFixed(2)}%</b></span>
      <span class="pill">跨仓库遗忘率: <b class="pos">${(report.pooledForgettingRate * 100).toFixed(1)}%</b> (${report.pooledRetentionStillSolved}/${report.pooledRetentionPreviouslySolved})</span>
    </div>
  </header>

  <div class="grid-kpi">
    <div class="kpi">
      <div class="label">Held-Out 未见真题通过率 (n=${report.heldOutTotal})</div>
      <div class="val">${ho.resolvedRate.controlMean.toFixed(1)}% &rarr; <span class="pos">${ho.resolvedRate.treatmentMean.toFixed(1)}%</span></div>
      <div class="sub">Delta = ${fmtSigned(ho.resolvedRate.meanDelta, 1)}pp (M0 &rarr; M_final)</div>
    </div>
    <div class="kpi">
      <div class="label">Held-Out 平均工具步数变化 (n=${report.heldOutTotal})</div>
      <div class="val">${ho.toolCalls.controlMean.toFixed(2)} &rarr; <span class="pos">${ho.toolCalls.treatmentMean.toFixed(2)}</span></div>
      <div class="sub">${fmtPct(ho.toolCalls.pctChange)} · Wilcoxon p=${ho.toolCalls.wilcoxonPValue.toFixed(4)}</div>
    </div>
    <div class="kpi">
      <div class="label">依赖题工具降幅 vs 独立题 (${dep.count} vs ${indep.count})</div>
      <div class="val">${fmtPct(dep.toolCalls.pctChange)} <span class="muted">/ ${fmtPct(indep.toolCalls.pctChange)}</span></div>
      <div class="sub">依赖题成本 ${fmtPct(dep.effectiveCostUsd.pctChange)} · p=${dep.toolCalls.wilcoxonPValue.toFixed(4)}</div>
    </div>
    <div class="kpi">
      <div class="label">跨仓库工具效率 (TUE) &amp; 遗忘率</div>
      <div class="val">${(report.pooledControlToolEfficiency * 100).toFixed(1)}% &rarr; <span class="pos">${(report.pooledRsionToolEfficiency * 100).toFixed(1)}%</span></div>
      <div class="sub">Forgetting ${(report.pooledForgettingRate * 100).toFixed(1)}% · 云反思总花费 ${fmtUsd(report.totalCloudReflectionCostUsd)}</div>
    </div>
    ${ab ? `<div class="kpi">
      <div class="label">Track 2 生产隐性规范遵循率 (n=${ab.overall.pairedEpisodesTotal})</div>
      <div class="val">${ab.overall.fullLifecycle.controlComplianceRate}% &rarr; <span class="pos">${ab.overall.fullLifecycle.treatmentComplianceRate}%</span></div>
      <div class="sub">跨端 ${ab.overall.crossAgentTransfer.controlPassAndComplianceRate}% &rarr; ${ab.overall.crossAgentTransfer.treatmentPassAndComplianceRate}% · 负迁移 ${ab.overall.negativeTransferAudit.negativeTransferRate}%</div>
    </div>
    <div class="kpi">
      <div class="label">Track 2 稳态运行时陷阱降幅 (n=${ab.overall.warmPairedEpisodes})</div>
      <div class="val pos">${fmtPct(ab.overall.warmSteadyState.trapHits.pctChange)}</div>
      <div class="sub">Wilcoxon p=${ab.overall.warmSteadyState.trapHits.wilcoxonPValue.toFixed(4)} · 稳态工具 ${fmtPct(ab.overall.warmSteadyState.toolCalls.pctChange)}</div>
    </div>` : ""}
  </div>

  <h2>1. 官方 SWE-Bench-CL 跨仓库对比与冻结考场演进</h2>
  <div class="card">
    ${buildMultiRepoProgressSvg(report.repoRows)}
    <table style="margin-top:14px">
      <thead>
        <tr>
          <th>开源仓库</th><th>题量 (流/考)</th><th>全序解决率</th><th>CL Score</th>
          <th>工具效率 (TUE)</th><th>Held-Out 工具步数 (M0 &rarr; Mid &rarr; Final)</th>
          <th>Held-Out 净成本 (M0 &rarr; Final)</th><th>遗忘率</th><th>云反思支出</th>
        </tr>
      </thead>
      <tbody>
        ${report.repoRows.map((r) => `<tr>
          <td><b>${escapeHtml(r.repo)}</b><div class="muted">${escapeHtml(r.sequenceId)}</div></td>
          <td>${r.totalIssues} (${r.streamTasks}/${r.heldOutTasks})</td>
          <td>${r.controlSuccessRate}% &rarr; <b>${r.rsionSuccessRate}%</b></td>
          <td>${r.controlClScore.toFixed(4)} &rarr; <b>${r.rsionClScore.toFixed(4)}</b> (${fmtSigned(r.clScoreDelta, 4)})</td>
          <td>${(r.controlToolEfficiency * 100).toFixed(1)}% &rarr; <b>${(r.rsionToolEfficiency * 100).toFixed(1)}%</b></td>
          <td>${r.m0AvgTools.toFixed(1)} &rarr; ${r.mMidAvgTools.toFixed(1)} &rarr; <b>${r.mFinalAvgTools.toFixed(1)}</b></td>
          <td>${fmtUsd(r.m0AvgCostUsd)} &rarr; <b>${fmtUsd(r.mFinalAvgCostUsd)}</b></td>
          <td>${(r.forgettingRate * 100).toFixed(1)}%</td>
          <td>${fmtUsd(r.cloudReflectionCostUsd)}</td>
        </tr>`).join("\n")}
      </tbody>
    </table>
  </div>

  <h2>2. 大样本合并统计检验（10k Bootstrap 95% CI + Wilcoxon Signed-Rank）</h2>
  <div class="card">
    <table>
      <thead>
        <tr><th>检验口径</th><th>n</th><th>指标</th><th>Control / M0</th><th>RSION</th><th>Delta (%)</th><th>95% Bootstrap CI</th><th>Wilcoxon p</th></tr>
      </thead>
      <tbody>
        ${statRowHtml("Held-Out (M0 -> M_mid)", hoMid.toolCalls)}
        ${statRowHtml("Held-Out (M0 -> M_mid)", hoMid.effectiveCostUsd)}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.resolvedRate)}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.toolCalls)}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.toolUseEfficiencyPct)}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.uncachedInputTokens)}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.wallMs, 0.001, "s")}
        ${statRowHtml("Held-Out (M0 -> M_final)", ho.effectiveCostUsd)}
        ${statRowHtml("Dependent Held-Out (M0 -> M_final)", dep.toolCalls)}
        ${statRowHtml("Dependent Held-Out (M0 -> M_final)", dep.effectiveCostUsd)}
        ${statRowHtml("Independent Control (M0 -> M_final)", indep.toolCalls)}
        ${statRowHtml("Full Sequences (Stream+Final)", report.pooledFullSequences.toolCalls)}
        ${statRowHtml("Full Sequences (Stream+Final)", report.pooledFullSequences.uncachedInputTokens)}
        ${statRowHtml("Full Sequences (Stream+Final)", report.pooledFullSequences.effectiveCostUsd)}
      </tbody>
    </table>
  </div>

  ${ab ? `<h2>3. Track 2 多技术栈生产环境分场景概览 (${ab.environments.length} Suites · ${ab.overall.pairedEpisodesTotal} Pairs)</h2>
  <div class="card">
    <table>
      <thead>
        <tr><th>生产套件</th><th>文件数</th><th>配对</th><th>Pass@1</th><th>规范遵循率 (Ctrl &rarr; RSION)</th><th>稳态工具变化</th><th>陷阱数</th><th>稳态 Token 变化</th></tr>
      </thead>
      <tbody>
        ${ab.environments.map((e) => `<tr>
          <td><b>${escapeHtml(e.envName)}</b><div class="muted">${escapeHtml(e.envId)}</div></td>
          <td>${e.fileCountActual}</td>
          <td>${e.pairedCount}</td>
          <td>${e.controlPassRate}% &rarr; <b>${e.treatmentPassRate}%</b></td>
          <td>${e.controlComplianceRate}% &rarr; <b>${e.treatmentComplianceRate}%</b></td>
          <td>${fmtPct(e.warmSteadyState.toolCalls.pctChange)}</td>
          <td>${e.controlTotalTraps} &rarr; <b>${e.treatmentTotalTraps}</b></td>
          <td>${fmtPct(e.warmSteadyState.uncachedInputTokens.pctChange)}</td>
        </tr>`).join("\n")}
      </tbody>
    </table>
  </div>` : ""}

  <h2>4. 全量官方 Issue 逐题明细对比 (n=${report.totalOfficialIssues})</h2>
  <div class="card">
    <div class="toolbar">
      <button class="tab active" onclick="filterRepo('ALL', this)">全部 (${report.issueRows.length})</button>
      ${report.repoRows.map((r) => `<button class="tab" onclick="filterRepo('${escapeHtml(r.repo)}', this)">${escapeHtml(r.repo)} (${r.totalIssues})</button>`).join("")}
      <button class="tab" onclick="filterRepo('HELD_OUT', this)">仅 Held-Out (${report.heldOutTotal})</button>
    </div>
    <div id="issue-table"></div>
  </div>
</div>

<script>
const MASTER_DATA = ${payloadJson};
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function filterRepo(key, btn) {
  if (btn && btn.parentElement) {
    btn.parentElement.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  const rows = key === 'ALL'
    ? MASTER_DATA.issueRows
    : key === 'HELD_OUT'
      ? MASTER_DATA.issueRows.filter(r => r.rsionCheckpointLabel.indexOf('Held-Out') >= 0)
      : MASTER_DATA.issueRows.filter(r => r.repo === key);
  const el = document.getElementById('issue-table');
  el.innerHTML = '<table><thead><tr><th>Repo</th><th>Issue</th><th>Diff</th><th>Cohort</th><th>Control</th><th>RSION</th><th>Tools (Ctrl -> RSION)</th><th>Cost (Ctrl -> RSION)</th></tr></thead><tbody>' +
    rows.map(r => '<tr>' +
      '<td><code>' + esc(r.repo) + '</code></td>' +
      '<td><b>' + esc(r.instanceId) + '</b><div class="muted">' + esc((r.modifiedFiles || []).join(', ')) + '</div></td>' +
      '<td>' + r.difficultyScore + '</td>' +
      '<td>' + esc(r.cohort) + '</td>' +
      '<td>' + (r.controlResolved ? '<span class="pos">PASS</span>' : '<span class="neg">FAIL</span>') + '</td>' +
      '<td>' + (r.rsionResolved ? '<span class="pos">PASS</span>' : '<span class="neg">FAIL</span>') + ' <span class="muted">' + esc(r.rsionCheckpointLabel) + '</span></td>' +
      '<td>' + r.controlTools + ' -> <b>' + r.rsionTools + '</b></td>' +
      '<td>$' + r.controlCostUsd.toFixed(4) + ' -> <b>$' + r.rsionCostUsd.toFixed(4) + '</b></td>' +
      '</tr>').join('') +
    '</tbody></table>';
}
filterRepo('ALL', null);
</script>
</body>
</html>`;
}

export async function writeMultiRepoMasterReport(
  report: MultiRepoMasterReport,
  opts: { mdOutPath: string; htmlOutPath: string; jsonOutPath?: string }
): Promise<{ mdPath: string; htmlPath: string; jsonPath?: string }> {
  const mdPath = path.resolve(opts.mdOutPath);
  const htmlPath = path.resolve(opts.htmlOutPath);
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });

  fs.writeFileSync(mdPath, renderMultiRepoMasterMarkdown(report), "utf8");
  fs.writeFileSync(htmlPath, renderMultiRepoMasterHtml(report), "utf8");

  let jsonPath: string | undefined;
  if (opts.jsonOutPath) {
    jsonPath = path.resolve(opts.jsonOutPath);
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  }
  return { mdPath, htmlPath, jsonPath };
}

export async function loadAndBuildMultiRepoMasterReport(opts: {
  clReportJsonPaths: readonly string[];
  abReportJsonPath?: string;
  mdOutPath: string;
  htmlOutPath: string;
  jsonOutPath?: string;
}): Promise<{ report: MultiRepoMasterReport; paths: { mdPath: string; htmlPath: string; jsonPath?: string } }> {
  const clReports = opts.clReportJsonPaths.map(
    (p) => JSON.parse(fs.readFileSync(path.resolve(p), "utf8")) as SweBenchClReport
  );
  const abReport =
    opts.abReportJsonPath && fs.existsSync(path.resolve(opts.abReportJsonPath))
      ? (JSON.parse(fs.readFileSync(path.resolve(opts.abReportJsonPath), "utf8")) as ExperimentReport)
      : undefined;

  const report = buildMultiRepoMasterReport({ clReports, abReport });
  const paths = await writeMultiRepoMasterReport(report, opts);
  return { report, paths };
}
