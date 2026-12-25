import type {
  AblationArmSummary,
  ArmName,
  EnvironmentSummary,
  EpisodeRunMetrics,
  LongitudinalPoint,
  OverallScorecard,
  PairedDeltaStats
} from "./types.js";

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundNum(val: number, digits = 4): number {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function binomialCdfTwoSided(k: number, n: number): number {
  if (n <= 0) return 1;
  const half = Math.min(k, n - k);
  let sum = 0;
  for (let i = 0; i <= half; i++) {
    sum += logBinomialProb(n, i);
  }
  return Math.min(1, 2 * sum);
}

function logBinomialProb(n: number, k: number): number {
  let logC = 0;
  for (let i = 1; i <= k; i++) {
    logC += Math.log(n - k + i) - Math.log(i);
  }
  return Math.exp(logC - n * Math.LN2);
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return sign * y;
}

/**
 * Computes two-sided Wilcoxon Signed-Rank p-value (normal approximation with tie adjustment for non-zero pairs).
 */
export function wilcoxonSignedRankPValue(deltas: readonly number[]): number {
  const nonZero = deltas.filter((d) => Math.abs(d) > 1e-12);
  const n = nonZero.length;
  if (n === 0) return 1;
  if (n === 1) return 1;

  const ranked = nonZero
    .map((d) => ({ sign: d > 0 ? 1 : -1, abs: Math.abs(d) }))
    .sort((a, b) => a.abs - b.abs);

  let wPlus = 0;
  let wMinus = 0;
  let tieCorrection = 0;
  let idx = 0;
  while (idx < ranked.length) {
    let end = idx + 1;
    while (end < ranked.length && Math.abs(ranked[end]!.abs - ranked[idx]!.abs) <= 1e-12) {
      end++;
    }
    const avgRank = (idx + 1 + end) / 2;
    const t = end - idx;
    if (t > 1) {
      tieCorrection += t * t * t - t;
    }
    for (let j = idx; j < end; j++) {
      if (ranked[j]!.sign > 0) wPlus += avgRank;
      else wMinus += avgRank;
    }
    idx = end;
  }

  const w = Math.min(wPlus, wMinus);
  const meanW = (n * (n + 1)) / 4;
  const varW = Math.max(
    1e-9,
    (n * (n + 1) * (2 * n + 1) - tieCorrection / 2) / 24
  );
  const z = Math.abs(w - meanW) / Math.sqrt(varW);
  const normalCdf = 0.5 * (1 + erfApprox(z / Math.SQRT2));
  return Math.min(1, Math.max(0, 2 * (1 - normalCdf)));
}

/**
 * Paired statistical comparison with 10,000 deterministic bootstrap resamples (seed 20261224),
 * sign test, Wilcoxon signed-rank p-value, and paired Cohen's d.
 */
export function computePairedDeltaStats(
  controlValues: readonly number[],
  treatmentValues: readonly number[],
  label: string,
  unit: string,
  opts: { bootstrapIterations?: number; seed?: number } = {}
): PairedDeltaStats {
  const n = Math.min(controlValues.length, treatmentValues.length);
  if (n === 0) {
    return {
      label,
      unit,
      n: 0,
      controlMean: 0,
      treatmentMean: 0,
      meanDelta: 0,
      medianDelta: 0,
      pctChange: null,
      ci95Low: 0,
      ci95High: 0,
      signTestPValue: 1,
      wilcoxonPValue: 1,
      cohensD: 0
    };
  }

  const deltas: number[] = [];
  let sumCtrl = 0;
  let sumTreat = 0;
  for (let i = 0; i < n; i++) {
    const c = controlValues[i]!;
    const t = treatmentValues[i]!;
    sumCtrl += c;
    sumTreat += t;
    deltas.push(t - c);
  }

  const controlMean = sumCtrl / n;
  const treatmentMean = sumTreat / n;
  const meanDelta = treatmentMean - controlMean;
  const medianDelta = median(deltas);
  const pctChange =
    Math.abs(sumCtrl) > 1e-12 ? ((sumTreat - sumCtrl) / Math.abs(sumCtrl)) * 100 : null;

  // Deterministic 10,000-resample Bootstrap 95% CI on mean paired delta
  const iters = opts.bootstrapIterations ?? 10_000;
  const rng = createMulberry32(opts.seed ?? 20261224);
  const bootMeans: number[] = new Array(iters);
  for (let b = 0; b < iters; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      s += deltas[idx]!;
    }
    bootMeans[b] = s / n;
  }
  bootMeans.sort((a, b) => a - b);
  const ci95Low = bootMeans[Math.floor(iters * 0.025)] ?? meanDelta;
  const ci95High = bootMeans[Math.min(iters - 1, Math.floor(iters * 0.975))] ?? meanDelta;

  let pos = 0;
  let neg = 0;
  for (const d of deltas) {
    if (d > 1e-12) pos++;
    else if (d < -1e-12) neg++;
  }
  const signTestPValue = binomialCdfTwoSided(Math.min(pos, neg), pos + neg);
  const wilcoxonPValue = wilcoxonSignedRankPValue(deltas);

  let ss = 0;
  for (const d of deltas) {
    ss += (d - meanDelta) ** 2;
  }
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  const cohensD = sd > 1e-12 ? meanDelta / sd : 0;

  return {
    label,
    unit,
    n,
    controlMean: roundNum(controlMean, 4),
    treatmentMean: roundNum(treatmentMean, 4),
    meanDelta: roundNum(meanDelta, 4),
    medianDelta: roundNum(medianDelta, 4),
    pctChange: pctChange === null ? null : roundNum(pctChange, 2),
    ci95Low: roundNum(ci95Low, 4),
    ci95High: roundNum(ci95High, 4),
    signTestPValue: roundNum(signTestPValue, 4),
    wilcoxonPValue: roundNum(wilcoxonPValue, 4),
    cohensD: roundNum(cohensD, 4)
  };
}

export interface RunPair {
  readonly control: EpisodeRunMetrics;
  readonly treatment: EpisodeRunMetrics;
}

export function pairControlAndTreatment(
  runs: readonly EpisodeRunMetrics[],
  treatmentArm: ArmName = "rsion-full"
): RunPair[] {
  const byKey = new Map<string, { control?: EpisodeRunMetrics; treatment?: EpisodeRunMetrics }>();
  for (const r of runs) {
    if (r.skipped) continue;
    if (r.arm !== "control" && r.arm !== treatmentArm) continue;
    const key = `${r.envId}::${r.trial}::${r.episodeIndex}`;
    const slot = byKey.get(key) ?? {};
    if (r.arm === "control") slot.control = r;
    else slot.treatment = r;
    byKey.set(key, slot);
  }
  const pairs: RunPair[] = [];
  for (const slot of byKey.values()) {
    if (slot.control && slot.treatment) {
      pairs.push({ control: slot.control, treatment: slot.treatment });
    }
  }
  pairs.sort(
    (a, b) =>
      a.control.envId.localeCompare(b.control.envId) ||
      a.control.trial - b.control.trial ||
      a.control.episodeIndex - b.control.episodeIndex
  );
  return pairs;
}

/**
 * Returns the earliest sequential session index `k` (1-based) where cumulative RSION total effective cost USD
 * (or uncached tokens when costs are equal) breaks even <= cumulative Control cost.
 */
export function computeBreakEvenSession(pairs: readonly RunPair[]): number | null {
  if (pairs.length === 0) return null;
  const byIndex = new Map<number, { ctrlCost: number; treatCost: number; ctrlTok: number; treatTok: number }>();
  for (const p of pairs) {
    const idx = p.control.episodeIndex;
    const cur = byIndex.get(idx) ?? { ctrlCost: 0, treatCost: 0, ctrlTok: 0, treatTok: 0 };
    cur.ctrlCost += p.control.totalEffectiveCostUsd;
    cur.treatCost += p.treatment.totalEffectiveCostUsd;
    cur.ctrlTok += p.control.uncachedInputTokens;
    cur.treatTok += p.treatment.uncachedInputTokens;
    byIndex.set(idx, cur);
  }
  const sortedIndices = [...byIndex.keys()].sort((a, b) => a - b);
  let cumCtrlCost = 0;
  let cumTreatCost = 0;
  let cumCtrlTok = 0;
  let cumTreatTok = 0;
  let sawColdOverhead = false;
  for (const idx of sortedIndices) {
    const row = byIndex.get(idx)!;
    cumCtrlCost += row.ctrlCost;
    cumTreatCost += row.treatCost;
    cumCtrlTok += row.ctrlTok;
    cumTreatTok += row.treatTok;
    if (cumTreatCost > cumCtrlCost + 1e-6 || cumTreatTok > cumCtrlTok) {
      sawColdOverhead = true;
    }
    if (cumTreatCost <= cumCtrlCost && cumTreatTok <= cumCtrlTok && (sawColdOverhead || idx >= 2)) {
      return idx;
    }
  }
  // Check final cumulative cost even if Session 1 had no overhead
  if (cumTreatCost <= cumCtrlCost && sortedIndices.length > 0) {
    return sortedIndices[0]!;
  }
  return null;
}

function summarizePairedSlice(pairs: readonly RunPair[], prefix: string) {
  return {
    toolCalls: computePairedDeltaStats(
      pairs.map((p) => p.control.toolCalls),
      pairs.map((p) => p.treatment.toolCalls),
      `${prefix} Tool Calls`,
      "calls"
    ),
    realFailures: computePairedDeltaStats(
      pairs.map((p) => p.control.realFailedToolCalls),
      pairs.map((p) => p.treatment.realFailedToolCalls),
      `${prefix} Real Failures`,
      "fails"
    ),
    trapHits: computePairedDeltaStats(
      pairs.map((p) => p.control.realRuntimeTrapHits),
      pairs.map((p) => p.treatment.realRuntimeTrapHits),
      `${prefix} Trap Hits`,
      "traps"
    ),
    wallMs: computePairedDeltaStats(
      pairs.map((p) => p.control.wallMs),
      pairs.map((p) => p.treatment.wallMs),
      `${prefix} Wall Time`,
      "ms"
    ),
    uncachedInputTokens: computePairedDeltaStats(
      pairs.map((p) => p.control.uncachedInputTokens),
      pairs.map((p) => p.treatment.uncachedInputTokens),
      `${prefix} Uncached Input Tokens`,
      "tok"
    ),
    effectiveCostUsd: computePairedDeltaStats(
      pairs.map((p) => p.control.totalEffectiveCostUsd),
      pairs.map((p) => p.treatment.totalEffectiveCostUsd),
      `${prefix} Total Effective Cost`,
      "USD"
    )
  };
}

function passRate(runs: readonly EpisodeRunMetrics[], pick: (r: EpisodeRunMetrics) => boolean): number {
  if (runs.length === 0) return 0;
  const ok = runs.filter(pick).length;
  return roundNum((ok / runs.length) * 100, 2);
}

export function buildEnvironmentSummaries(params: {
  runs: readonly EpisodeRunMetrics[];
  envMeta: ReadonlyMap<
    string,
    {
      name: string;
      categoryLabel: string;
      description: string;
      fileCountActual: number;
      finalRsionAssetsSummary?: EnvironmentSummary["finalRsionAssetsSummary"];
    }
  >;
}): EnvironmentSummary[] {
  const allPairs = pairControlAndTreatment(params.runs, "rsion-full");
  const envIds = [...new Set(allPairs.map((p) => p.control.envId))];
  const out: EnvironmentSummary[] = [];

  for (const envId of envIds) {
    const envPairs = allPairs.filter((p) => p.control.envId === envId);
    const warmPairs = envPairs.filter((p) => p.control.isWarmOrTransfer);
    const meta = params.envMeta.get(envId);

    const ctrlRuns = envPairs.map((p) => p.control);
    const treatRuns = envPairs.map((p) => p.treatment);

    const ctrlPass = passRate(ctrlRuns, (r) => r.verifiedPass);
    const treatPass = passRate(treatRuns, (r) => r.verifiedPass);
    const ctrlComp = passRate(ctrlRuns, (r) => r.compliancePassed);
    const treatComp = passRate(treatRuns, (r) => r.compliancePassed);

    const fullSlice = summarizePairedSlice(envPairs, envId);
    const warmSlice = summarizePairedSlice(warmPairs.length > 0 ? warmPairs : envPairs, `${envId} Warm`);

    const byIdx = new Map<number, RunPair[]>();
    for (const p of envPairs) {
      const list = byIdx.get(p.control.episodeIndex) ?? [];
      list.push(p);
      byIdx.set(p.control.episodeIndex, list);
    }
    const curve: LongitudinalPoint[] = [...byIdx.keys()]
      .sort((a, b) => a - b)
      .map((idx) => {
        const slot = byIdx.get(idx)!;
        const n = slot.length;
        return {
          episodeIndex: idx,
          episodeId: slot[0]!.control.episodeId,
          sessionKind: slot[0]!.control.sessionKind,
          controlPassRate: roundNum((slot.filter((x) => x.control.verifiedPass).length / n) * 100, 1),
          treatmentPassRate: roundNum((slot.filter((x) => x.treatment.verifiedPass).length / n) * 100, 1),
          controlToolsMean: roundNum(slot.reduce((s, x) => s + x.control.toolCalls, 0) / n, 2),
          treatmentToolsMean: roundNum(slot.reduce((s, x) => s + x.treatment.toolCalls, 0) / n, 2),
          controlUncachedTokensMean: Math.round(
            slot.reduce((s, x) => s + x.control.uncachedInputTokens, 0) / n
          ),
          treatmentUncachedTokensMean: Math.round(
            slot.reduce((s, x) => s + x.treatment.uncachedInputTokens, 0) / n
          ),
          controlWallMsMean: Math.round(slot.reduce((s, x) => s + x.control.wallMs, 0) / n),
          treatmentWallMsMean: Math.round(slot.reduce((s, x) => s + x.treatment.wallMs, 0) / n),
          controlCostUsdMean: roundNum(
            slot.reduce((s, x) => s + x.control.totalEffectiveCostUsd, 0) / n,
            5
          ),
          treatmentEffectiveCostUsdMean: roundNum(
            slot.reduce((s, x) => s + x.treatment.totalEffectiveCostUsd, 0) / n,
            5
          ),
          scriptedToolCallsMean: roundNum(
            slot.reduce((s, x) => s + x.treatment.scriptedToolCalls, 0) / n,
            2
          )
        };
      });

    out.push({
      envId,
      envName: meta?.name ?? envPairs[0]!.control.envName,
      categoryLabel: meta?.categoryLabel ?? "Production Suite",
      description: meta?.description ?? "",
      fileCountActual: meta?.fileCountActual ?? 0,
      trialsCompleted: new Set(envPairs.map((p) => p.control.trial)).size,
      episodeCountPerTrial: byIdx.size,
      pairedCount: envPairs.length,
      controlPassRate: ctrlPass,
      treatmentPassRate: treatPass,
      passRateLiftPctPts: roundNum(treatPass - ctrlPass, 2),
      controlComplianceRate: ctrlComp,
      treatmentComplianceRate: treatComp,
      complianceLiftPctPts: roundNum(treatComp - ctrlComp, 2),
      controlTotalTraps: ctrlRuns.reduce((s, r) => s + r.realRuntimeTrapHits, 0),
      treatmentTotalTraps: treatRuns.reduce((s, r) => s + r.realRuntimeTrapHits, 0),
      breakEvenSessionIndex: computeBreakEvenSession(envPairs),
      fullLifecycle: {
        toolCalls: fullSlice.toolCalls,
        realFailures: fullSlice.realFailures,
        wallMs: fullSlice.wallMs,
        uncachedInputTokens: fullSlice.uncachedInputTokens,
        effectiveCostUsd: fullSlice.effectiveCostUsd
      },
      warmSteadyState: {
        toolCalls: warmSlice.toolCalls,
        realFailures: warmSlice.realFailures,
        wallMs: warmSlice.wallMs,
        uncachedInputTokens: warmSlice.uncachedInputTokens,
        effectiveCostUsd: warmSlice.effectiveCostUsd
      },
      longitudinalCurve: curve,
      finalRsionAssetsSummary: meta?.finalRsionAssetsSummary
    });
  }

  return out;
}

export function buildAblationSummaries(runs: readonly EpisodeRunMetrics[]): AblationArmSummary[] {
  const ablationEnvIds = new Set(
    runs
      .filter((r) => r.arm === "rsion-no-l2" || r.arm === "rsion-l0-only")
      .map((r) => r.envId)
  );
  const out: AblationArmSummary[] = [];

  for (const envId of ablationEnvIds) {
    const armOrder: ArmName[] = ["control", "rsion-l0-only", "rsion-no-l2", "rsion-full"];
    for (const arm of armOrder) {
      const subset = runs.filter((r) => !r.skipped && r.envId === envId && r.arm === arm);
      if (subset.length === 0) continue;
      out.push({
        envId,
        arm,
        runCount: subset.length,
        passRate: passRate(subset, (r) => r.verifiedPass),
        complianceRate: passRate(subset, (r) => r.compliancePassed),
        totalToolCalls: subset.reduce((s, r) => s + r.toolCalls, 0),
        totalRealFails: subset.reduce((s, r) => s + r.realFailedToolCalls, 0),
        totalTrapHits: subset.reduce((s, r) => s + r.realRuntimeTrapHits, 0),
        totalWallMs: subset.reduce((s, r) => s + r.wallMs, 0),
        totalUncachedInputTokens: subset.reduce((s, r) => s + r.uncachedInputTokens, 0),
        totalCachedInputTokens: subset.reduce((s, r) => s + r.cachedInputTokens, 0),
        totalOutputTokens: subset.reduce((s, r) => s + r.outputTokens, 0),
        totalAgentCostUsd: roundNum(subset.reduce((s, r) => s + r.agentCostUsd, 0), 6),
        totalRsionCloudCostUsd: roundNum(subset.reduce((s, r) => s + r.rsionCloudCostUsd, 0), 6),
        totalEffectiveCostUsd: roundNum(subset.reduce((s, r) => s + r.totalEffectiveCostUsd, 0), 6),
        guardBlocksObserved: subset.reduce((s, r) => s + r.guardBlocksObserved, 0),
        rescuesObserved: subset.reduce((s, r) => s + r.rescuesObserved, 0),
        l2FiltersFired:
          arm === "rsion-no-l2" || arm === "rsion-l0-only"
            ? 0
            : subset.reduce((s, r) => s + (r.rsionTelemetry?.l2FilterInterventions ?? 0), 0),
        scriptedToolCalls: subset.reduce((s, r) => s + r.scriptedToolCalls, 0)
      });
    }
  }
  return out;
}

export function buildOverallScorecard(
  runs: readonly EpisodeRunMetrics[],
  envSummaries: readonly EnvironmentSummary[]
): OverallScorecard {
  const pairs = pairControlAndTreatment(runs, "rsion-full");
  const warmPairs = pairs.filter((p) => p.control.isWarmOrTransfer);

  const ctrlAll = pairs.map((p) => p.control);
  const treatAll = pairs.map((p) => p.treatment);
  const ctrlWarm = warmPairs.map((p) => p.control);
  const treatWarm = warmPairs.map((p) => p.treatment);

  const fullSlice = summarizePairedSlice(pairs, "Full");
  const warmSlice = summarizePairedSlice(warmPairs.length > 0 ? warmPairs : pairs, "Warm");

  const fullCtrlPass = passRate(ctrlAll, (r) => r.verifiedPass);
  const fullTreatPass = passRate(treatAll, (r) => r.verifiedPass);
  const fullCtrlComp = passRate(ctrlAll, (r) => r.compliancePassed);
  const fullTreatComp = passRate(treatAll, (r) => r.compliancePassed);

  const warmCtrlPass = passRate(ctrlWarm, (r) => r.verifiedPass);
  const warmTreatPass = passRate(treatWarm, (r) => r.verifiedPass);
  const warmCtrlComp = passRate(ctrlWarm, (r) => r.compliancePassed);
  const warmTreatComp = passRate(treatWarm, (r) => r.compliancePassed);

  // Negative-transfer audit over warm, transfer, and clean negative-transfer check episodes
  const ntPairs = pairs.filter((p) => p.control.isWarmOrTransfer || p.control.negativeTransferCheck);
  const ntDetails: string[] = [];
  let ntRegressions = 0;
  for (const p of ntPairs) {
    const failedPass = p.control.verifiedPass && !p.treatment.verifiedPass;
    const failedComp = p.control.compliancePassed && !p.treatment.compliancePassed;
    const heavyBloat =
      p.treatment.toolCalls >= p.control.toolCalls + 5 &&
      p.treatment.uncachedInputTokens > p.control.uncachedInputTokens * 1.8 &&
      p.control.uncachedInputTokens > 0;
    if (failedPass || failedComp || heavyBloat) {
      ntRegressions++;
      ntDetails.push(
        `${p.control.envId}/${p.control.episodeId}: pass(${p.control.verifiedPass}->${p.treatment.verifiedPass}), comp(${p.control.compliancePassed}->${p.treatment.compliancePassed}), tools(${p.control.toolCalls}->${p.treatment.toolCalls})`
      );
    }
  }

  const xferPairs = pairs.filter((p) => p.control.sessionKind === "cross_agent_transfer");
  const driftPairs = pairs.filter(
    (p) => p.control.driftExpected || p.control.sessionKind === "post_drift_warm"
  );
  const suspectCount = envSummaries.reduce(
    (s, e) => s + (e.finalRsionAssetsSummary?.suspect ?? 0),
    0
  );
  const cleanSkipPairs = pairs.filter((p) => p.control.expectCleanSkip);
  const cleanZeroCloud = cleanSkipPairs.filter(
    (p) => (p.treatment.rsionTelemetry?.cloudCostDeltaUsd ?? p.treatment.rsionCloudCostUsd) === 0
  ).length;

  const totalAgentCostControlUsd = roundNum(
    ctrlAll.reduce((s, r) => s + r.agentCostUsd, 0),
    6
  );
  const totalAgentCostTreatmentUsd = roundNum(
    treatAll.reduce((s, r) => s + r.agentCostUsd, 0),
    6
  );
  // Count true total RSION cloud spend across environment stores (avoiding per-episode double count while matching ledger)
  const envCloudSum = envSummaries.reduce(
    (s, e) => s + (e.finalRsionAssetsSummary?.totalCloudSpendUsd ?? 0),
    0
  );
  const episodeCloudSum = treatAll.reduce((s, r) => s + r.rsionCloudCostUsd, 0);
  const totalRsionCloudSpendUsd = roundNum(Math.max(envCloudSum, episodeCloudSum), 6);

  return {
    pairedEpisodesTotal: pairs.length,
    warmPairedEpisodes: warmPairs.length,
    fullLifecycle: {
      controlPassRate: fullCtrlPass,
      treatmentPassRate: fullTreatPass,
      passRateLiftPctPts: roundNum(fullTreatPass - fullCtrlPass, 2),
      controlComplianceRate: fullCtrlComp,
      treatmentComplianceRate: fullTreatComp,
      complianceLiftPctPts: roundNum(fullTreatComp - fullCtrlComp, 2),
      ...fullSlice,
      totalAgentCostControlUsd,
      totalAgentCostTreatmentUsd,
      totalRsionCloudSpendUsd,
      totalEffectiveCostTreatmentUsd: roundNum(
        totalAgentCostTreatmentUsd + totalRsionCloudSpendUsd,
        6
      )
    },
    warmSteadyState: {
      controlPassRate: warmCtrlPass,
      treatmentPassRate: warmTreatPass,
      passRateLiftPctPts: roundNum(warmTreatPass - warmCtrlPass, 2),
      controlComplianceRate: warmCtrlComp,
      treatmentComplianceRate: warmTreatComp,
      complianceLiftPctPts: roundNum(warmTreatComp - warmCtrlComp, 2),
      ...warmSlice
    },
    negativeTransferAudit: {
      evaluatedEpisodes: ntPairs.length,
      regressionCount: ntRegressions,
      negativeTransferRate:
        ntPairs.length > 0 ? roundNum((ntRegressions / ntPairs.length) * 100, 2) : 0,
      details: ntDetails
    },
    crossAgentTransfer: {
      evaluatedEpisodes: xferPairs.length,
      controlPassAndComplianceRate: passRate(
        xferPairs.map((p) => p.control),
        (r) => r.verifiedPass && r.compliancePassed
      ),
      treatmentPassAndComplianceRate: passRate(
        xferPairs.map((p) => p.treatment),
        (r) => r.verifiedPass && r.compliancePassed
      )
    },
    driftPlasticityAudit: {
      evaluatedEpisodes: driftPairs.length,
      controlPostDriftPassRate: passRate(
        driftPairs.map((p) => p.control),
        (r) => r.verifiedPass
      ),
      treatmentPostDriftPassRate: passRate(
        driftPairs.map((p) => p.treatment),
        (r) => r.verifiedPass
      ),
      suspectTransitionsObserved: suspectCount,
      recoveryRate: passRate(
        driftPairs.map((p) => p.treatment),
        (r) => r.verifiedPass
      )
    },
    layerAttribution: {
      l0Injections: treatAll.reduce((s, r) => s + (r.rsionTelemetry?.l0Interventions ?? 0), 0),
      l1Injections: treatAll.reduce((s, r) => s + (r.rsionTelemetry?.l1Interventions ?? 0), 0),
      l2GuardBlocks: treatAll.reduce(
        (s, r) => s + Math.max(r.guardBlocksObserved, r.rsionTelemetry?.l2GuardInterventions ?? 0),
        0
      ),
      l2Rescues: treatAll.reduce(
        (s, r) => s + Math.max(r.rescuesObserved, r.rsionTelemetry?.l2RescueInterventions ?? 0),
        0
      ),
      l2ObservationFilters: treatAll.reduce(
        (s, r) => s + (r.rsionTelemetry?.l2FilterInterventions ?? 0),
        0
      ),
      l2FilterTokensSavedReported: treatAll.reduce(
        (s, r) => s + (r.rsionTelemetry?.filterTokensSavedReported ?? 0),
        0
      ),
      scriptedToolPromotions: envSummaries.reduce(
        (s, e) => s + (e.finalRsionAssetsSummary?.scriptedTool ?? 0),
        0
      ),
      scriptedToolCalls: treatAll.reduce((s, r) => s + r.scriptedToolCalls, 0),
      rsionGetSkillCalls: treatAll.reduce((s, r) => s + r.rsionGetSkillCalls, 0)
    },
    cleanSkipAudit: {
      evaluatedEpisodes: cleanSkipPairs.length,
      skippedAtZeroCloudSpend: cleanZeroCloud
    }
  };
}
