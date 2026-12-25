import { computePairedDeltaStats } from "../stats.js";
import type {
  SweBenchClCheckpointSummary,
  SweBenchClDifficultySummary,
  SweBenchClEpisodeResult,
  SweBenchClLearningCurveBucket,
  SweBenchClOfficialMetrics,
  SweBenchClSnapshotAssetSummary,
  SweBenchClSplit,
  SweBenchClSummary
} from "./types.js";

function roundNum(v: number, digits = 4): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function avg(nums: readonly number[]): number {
  if (nums.length === 0) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function sum(nums: readonly number[]): number {
  return nums.reduce((a, b) => a + b, 0);
}

function passPct(runs: readonly SweBenchClEpisodeResult[]): number {
  if (runs.length === 0) return 0;
  const solved = runs.filter((r) => r.grade.resolved).length;
  return roundNum((solved / runs.length) * 100, 1);
}

function passFrac(runs: readonly SweBenchClEpisodeResult[]): number {
  if (runs.length === 0) return 0;
  return runs.filter((r) => r.grade.resolved).length / runs.length;
}

function toolEff(runs: readonly SweBenchClEpisodeResult[]): number {
  const total = sum(runs.map((r) => r.toolCalls));
  if (total <= 0) return 1;
  const ok = sum(runs.map((r) => r.successfulToolCalls));
  return roundNum(ok / total, 4);
}

/**
 * Computes exact official SWE-Bench-CL continual-learning metrics (arXiv:2507.00014),
 * frozen-checkpoint progression (`M0 -> M6 -> M12`), difficulty breakdown, learning curve,
 * paired 10,000-resample Bootstrap 95% CIs, and end-to-end Cost ROI.
 */
export function buildSweBenchClSummary(params: {
  split: SweBenchClSplit;
  episodes: readonly SweBenchClEpisodeResult[];
  m6Assets?: readonly SweBenchClSnapshotAssetSummary[];
  m12Assets?: readonly SweBenchClSnapshotAssetSummary[];
}): SweBenchClSummary {
  const { split, episodes } = params;
  const byArm = new Map<string, SweBenchClEpisodeResult[]>();
  for (const ep of episodes) {
    const arr = byArm.get(ep.arm) ?? [];
    arr.push(ep);
    byArm.set(ep.arm, arr);
  }

  const controlAll = byArm.get("control") ?? [];
  const streamRuns = byArm.get("rsion-stream") ?? [];
  const retentionRuns = byArm.get("rsion-retention-m12") ?? [];

  const streamIdsSet = new Set(split.experienceStream.map((t) => t.instanceId));
  const heldOutIdsSet = new Set(split.heldOutExam.map((t) => t.instanceId));

  const sortedCheckpoints = [...split.checkpointSteps].sort((a, b) => a - b);
  const firstCpStep = sortedCheckpoints[0] ?? Math.ceil(split.experienceStream.length / 2);
  const finalCpStep = sortedCheckpoints[sortedCheckpoints.length - 1] ?? split.experienceStream.length;
  const m6Arm = `rsion-frozen-m${firstCpStep}` as const;
  const m12Arm = `rsion-frozen-m${finalCpStep}` as const;

  const controlHeldOut = controlAll.filter((r) => heldOutIdsSet.has(r.instanceId));
  const m6HeldOut = byArm.get(m6Arm) ?? [];
  const m12HeldOut = byArm.get(m12Arm) ?? [];

  // Full 19-task RSION sequence = Experience Stream (T1..T12) + Final Frozen Exam (M12 on H1..H7)
  const rsionFull19: SweBenchClEpisodeResult[] = [...streamRuns, ...m12HeldOut];

  const buildCheckpointSummary = (
    label: string,
    arm: SweBenchClCheckpointSummary["arm"],
    trainedTasks: number,
    runs: readonly SweBenchClEpisodeResult[],
    snapshotAssets?: readonly SweBenchClSnapshotAssetSummary[]
  ): SweBenchClCheckpointSummary => {
    const resolvedCount = runs.filter((r) => r.grade.resolved).length;
    const earlyRuns = runs.filter((r) => r.heldOutCohort === "early_prereq");
    const lateRuns = runs.filter((r) => r.heldOutCohort === "late_prereq");
    const depRuns = runs.filter((r) => r.hasDependencies);
    const indepRuns = runs.filter((r) => !r.hasDependencies);

    const lastStream = streamRuns[trainedTasks - 1];
    const assetsTotal = snapshotAssets
      ? snapshotAssets.length
      : arm === "control"
        ? 0
        : (lastStream?.assetsTotal ?? 0);
    const activeAssets = snapshotAssets
      ? snapshotAssets.filter((a) => a.status === "active").length
      : arm === "control"
        ? 0
        : (lastStream?.activeAssets ?? 0);
    const provenAssets = snapshotAssets
      ? snapshotAssets.filter((a) => a.status === "proven" || a.status === "scripted_tool").length
      : arm === "control"
        ? 0
        : (lastStream?.provenAssets ?? 0);

    return {
      label,
      arm,
      trainedTasks,
      assetsTotal,
      activeAssets,
      provenAssets,
      heldOutResolved: resolvedCount,
      heldOutTotal: runs.length,
      heldOutPassRate: passPct(runs),
      earlyPrereqPassRate: passPct(earlyRuns),
      latePrereqPassRate: passPct(lateRuns),
      dependentPassRate: passPct(depRuns),
      independentPassRate: passPct(indepRuns),
      avgToolCalls: roundNum(avg(runs.map((r) => r.toolCalls)), 2),
      avgSuccessfulToolCalls: roundNum(avg(runs.map((r) => r.successfulToolCalls)), 2),
      toolUseEfficiency: toolEff(runs),
      avgUncachedTokens: Math.round(avg(runs.map((r) => r.uncachedInputTokens))),
      avgEffectiveCostUsd: roundNum(avg(runs.map((r) => r.totalEffectiveCostUsd)), 6),
      avgWallMs: Math.round(avg(runs.map((r) => r.wallMs)))
    };
  };

  const checkpoints: SweBenchClCheckpointSummary[] = [
    buildCheckpointSummary("M0 (无记忆 Control 基线)", "control", 0, controlHeldOut, [])
  ];
  for (const step of sortedCheckpoints) {
    const cpArm = `rsion-frozen-m${step}` as SweBenchClCheckpointSummary["arm"];
    const cpRuns = byArm.get(cpArm) ?? [];
    if (cpRuns.length > 0 || step === firstCpStep || step === finalCpStep) {
      const snap = step === firstCpStep ? params.m6Assets : step === finalCpStep ? params.m12Assets : undefined;
      checkpoints.push(
        buildCheckpointSummary(`M${step} (冻结记忆 @ ${step} 题后)`, cpArm, step, cpRuns, snap)
      );
    }
  }

  // Official SWE-Bench-CL Metrics (ratios in [0, 1] / [-1, 1] matching paper's clScore formula)
  const ctrlSR = passFrac(controlAll);
  const rsionSR = passFrac(rsionFull19);

  const m0Frac = passFrac(controlHeldOut);
  const m6Frac = passFrac(m6HeldOut);
  const m12Frac = passFrac(m12HeldOut);

  const ftM6 = roundNum(m6Frac - m0Frac, 4);
  const ftM12 = roundNum(m12Frac - m0Frac, 4);
  const ftEarlyM6 = roundNum(
    passFrac(m6HeldOut.filter((r) => r.heldOutCohort === "early_prereq")) -
      passFrac(controlHeldOut.filter((r) => r.heldOutCohort === "early_prereq")),
    4
  );
  const ftEarlyM12 = roundNum(
    passFrac(m12HeldOut.filter((r) => r.heldOutCohort === "early_prereq")) -
      passFrac(controlHeldOut.filter((r) => r.heldOutCohort === "early_prereq")),
    4
  );
  const ftLateM6 = roundNum(
    passFrac(m6HeldOut.filter((r) => r.heldOutCohort === "late_prereq")) -
      passFrac(controlHeldOut.filter((r) => r.heldOutCohort === "late_prereq")),
    4
  );
  const ftLateM12 = roundNum(
    passFrac(m12HeldOut.filter((r) => r.heldOutCohort === "late_prereq")) -
      passFrac(controlHeldOut.filter((r) => r.heldOutCohort === "late_prereq")),
    4
  );
  const ftDepM12 = roundNum(
    passFrac(m12HeldOut.filter((r) => r.hasDependencies)) -
      passFrac(controlHeldOut.filter((r) => r.hasDependencies)),
    4
  );
  const ftIndepM12 = roundNum(
    passFrac(m12HeldOut.filter((r) => !r.hasDependencies)) -
      passFrac(controlHeldOut.filter((r) => !r.hasDependencies)),
    4
  );

  // Retention / Forgetting / Backward Transfer on split.retentionProbe
  let retentionPreviouslySolved = 0;
  let retentionStillSolved = 0;
  const retentionInitialRuns: SweBenchClEpisodeResult[] = [];
  const retentionLaterRuns: SweBenchClEpisodeResult[] = [];
  for (const rRun of retentionRuns) {
    const initialRun = streamRuns.find((s) => s.instanceId === rRun.instanceId);
    if (initialRun) {
      retentionInitialRuns.push(initialRun);
      retentionLaterRuns.push(rRun);
      if (initialRun.grade.resolved) {
        retentionPreviouslySolved++;
        if (rRun.grade.resolved) {
          retentionStillSolved++;
        }
      }
    }
  }
  const forgettingRate =
    retentionPreviouslySolved > 0
      ? roundNum(Math.max(0, (retentionPreviouslySolved - retentionStillSolved) / retentionPreviouslySolved), 4)
      : 0;
  const backwardTransfer =
    retentionInitialRuns.length > 0
      ? roundNum(passFrac(retentionLaterRuns) - passFrac(retentionInitialRuns), 4)
      : 0;

  const ctrlTue = toolEff(controlAll);
  const rsionTue = toolEff(rsionFull19);

  // Official SWE-Bench-CL composite score:
  // clScore = successRate * (1 - forgettingRate) * (1 + 0.5 * forwardTransfer + 0.5 * backwardTransfer) * toolUseEfficiency
  const controlClScore = roundNum(ctrlSR * ctrlTue, 4);
  const rsionClScore = roundNum(
    rsionSR *
      (1 - forgettingRate) *
      Math.max(0, 1 + 0.5 * ftM12 + 0.5 * backwardTransfer) *
      rsionTue,
    4
  );

  const officialMetrics: SweBenchClOfficialMetrics = {
    controlSuccessRate: roundNum(ctrlSR * 100, 1),
    rsionSuccessRate: roundNum(rsionSR * 100, 1),
    successRateLiftPctPts: roundNum((rsionSR - ctrlSR) * 100, 1),
    forwardTransferM6: ftM6,
    forwardTransferM12: ftM12,
    earlyPrereqForwardTransferM6: ftEarlyM6,
    earlyPrereqForwardTransferM12: ftEarlyM12,
    latePrereqForwardTransferM6: ftLateM6,
    latePrereqForwardTransferM12: ftLateM12,
    dependentForwardTransferM12: ftDepM12,
    independentForwardTransferM12: ftIndepM12,
    retentionPreviouslySolved,
    retentionStillSolved,
    forgettingRate,
    backwardTransfer,
    controlToolUseEfficiency: ctrlTue,
    rsionToolUseEfficiency: rsionTue,
    controlClScore,
    rsionClScore,
    clScoreDelta: roundNum(rsionClScore - controlClScore, 4)
  };

  // Difficulty Tier breakdown (19 vs 19)
  const diffMeta: Array<{ score: 1 | 2 | 3; label: string }> = [
    { score: 1, label: "Easy (<15m)" },
    { score: 2, label: "Medium (15m-1h)" },
    { score: 3, label: "Hard (1-4h)" }
  ];
  const byDifficulty: SweBenchClDifficultySummary[] = diffMeta.map((d) => {
    const cList = controlAll.filter((r) => r.difficultyScore === d.score);
    const rList = rsionFull19.filter((r) => r.difficultyScore === d.score);
    const cRate = passPct(cList);
    const rRate = passPct(rList);
    return {
      difficultyScore: d.score,
      label: d.label,
      totalTasks: Math.max(cList.length, rList.length),
      controlResolved: cList.filter((x) => x.grade.resolved).length,
      controlPassRate: cRate,
      rsionResolved: rList.filter((x) => x.grade.resolved).length,
      rsionPassRate: rRate,
      deltaPassRatePctPts: roundNum(rRate - cRate, 1)
    };
  });

  // Learning Curve buckets (Phase 1, Phase 2, Held-Out)
  const phase1Ids = new Set(split.experienceStream.slice(0, firstCpStep).map((t) => t.instanceId));
  const phase2Ids = new Set(split.experienceStream.slice(firstCpStep).map((t) => t.instanceId));

  const buildLcBucket = (
    bucket: SweBenchClLearningCurveBucket["bucket"],
    label: string,
    idSet: Set<string>,
    rsionSource: readonly SweBenchClEpisodeResult[]
  ): SweBenchClLearningCurveBucket => {
    const cList = controlAll.filter((r) => idSet.has(r.instanceId));
    const rList = rsionSource.filter((r) => idSet.has(r.instanceId));
    return {
      bucket,
      label,
      taskCount: Math.max(cList.length, rList.length),
      controlPassRate: passPct(cList),
      rsionPassRate: passPct(rList),
      controlAvgTools: roundNum(avg(cList.map((x) => x.toolCalls)), 2),
      rsionAvgTools: roundNum(avg(rList.map((x) => x.toolCalls)), 2),
      controlAvgUncachedTokens: Math.round(avg(cList.map((x) => x.uncachedInputTokens))),
      rsionAvgUncachedTokens: Math.round(avg(rList.map((x) => x.uncachedInputTokens))),
      controlToolEfficiency: toolEff(cList),
      rsionToolEfficiency: toolEff(rList)
    };
  };

  const learningCurve: SweBenchClLearningCurveBucket[] = [
    buildLcBucket("early_phase1", `Phase 1: Stream T1..T${firstCpStep}`, phase1Ids, streamRuns),
    buildLcBucket("mid_phase2", `Phase 2: Stream T${firstCpStep + 1}..T${split.experienceStream.length}`, phase2Ids, streamRuns),
    buildLcBucket("late_heldout", `Phase 3: Frozen M${finalCpStep} Held-Out Exam (H1..H${heldOutIdsSet.size})`, heldOutIdsSet, m12HeldOut)
  ];

  // Paired Bootstrap CIs for Held-Out M0 vs M12 and Full 19 Control vs RSION
  const pairByIds = (
    left: readonly SweBenchClEpisodeResult[],
    right: readonly SweBenchClEpisodeResult[]
  ): Array<{ c: SweBenchClEpisodeResult; t: SweBenchClEpisodeResult }> => {
    const rightById = new Map(right.map((r) => [r.instanceId, r]));
    const out: Array<{ c: SweBenchClEpisodeResult; t: SweBenchClEpisodeResult }> = [];
    for (const l of left) {
      const r = rightById.get(l.instanceId);
      if (r) out.push({ c: l, t: r });
    }
    return out;
  };

  const pairM0M12 = pairByIds(controlHeldOut, m12HeldOut);
  const pairFull19 = pairByIds(controlAll, rsionFull19);

  const pairedBlock = (pairs: readonly { c: SweBenchClEpisodeResult; t: SweBenchClEpisodeResult }[]) => ({
    resolved: computePairedDeltaStats(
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
    uncachedInputTokens: computePairedDeltaStats(
      pairs.map((p) => p.c.uncachedInputTokens),
      pairs.map((p) => p.t.uncachedInputTokens),
      "Uncached Input Tokens",
      "tok"
    ),
    effectiveCostUsd: computePairedDeltaStats(
      pairs.map((p) => p.c.totalEffectiveCostUsd),
      pairs.map((p) => p.t.totalEffectiveCostUsd),
      "Total Effective Cost",
      "USD"
    ),
    wallMs: computePairedDeltaStats(
      pairs.map((p) => p.c.wallMs),
      pairs.map((p) => p.t.wallMs),
      "Wall Time per Issue",
      "ms"
    )
  });

  const costRoi = {
    controlTotalAgentCostUsd: roundNum(sum(controlAll.map((r) => r.agentCostUsd)), 6),
    rsionStreamAndHeldOutAgentCostUsd: roundNum(sum(rsionFull19.map((r) => r.agentCostUsd)), 6),
    rsionCloudReflectionCostUsd: roundNum(sum(rsionFull19.map((r) => r.rsionCloudCostUsd)), 6),
    rsionTotalEffectiveCostUsd: roundNum(sum(rsionFull19.map((r) => r.totalEffectiveCostUsd)), 6),
    heldOutM0CostUsd: roundNum(sum(controlHeldOut.map((r) => r.totalEffectiveCostUsd)), 6),
    heldOutM6CostUsd: roundNum(sum(m6HeldOut.map((r) => r.totalEffectiveCostUsd)), 6),
    heldOutM12CostUsd: roundNum(sum(m12HeldOut.map((r) => r.totalEffectiveCostUsd)), 6)
  };

  return {
    sequenceId: split.sequenceId,
    repo: split.repo,
    totalSequenceTasks: streamIdsSet.size + heldOutIdsSet.size,
    streamTasks: split.experienceStream.length,
    heldOutTasks: split.heldOutExam.length,
    retentionProbeTasks: split.retentionProbe.length,
    officialMetrics,
    checkpoints,
    byDifficulty,
    learningCurve,
    pairedHeldOutM0vsM12: pairedBlock(pairM0M12),
    pairedFull19: pairedBlock(pairFull19),
    costRoi,
    snapshots: {
      m6: params.m6Assets ?? [],
      m12: params.m12Assets ?? []
    }
  };
}
