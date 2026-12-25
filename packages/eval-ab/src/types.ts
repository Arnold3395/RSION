export type ArmName = "control" | "rsion-full" | "rsion-l0-only" | "rsion-no-l2";

export type HostKind = "pi" | "claude" | "dry-run" | "codex";

export type RunMode = "dry-run" | "live";

export type EvalSessionKind =
  | "cold_learn"
  | "warm_repeat"
  | "cross_agent_transfer"
  | "drift_recovery"
  | "post_drift_warm"
  | "clean_unrelated"
  | "clean_qa"
  | "noisy_incident";

export interface EpisodeVerifierResult {
  readonly passed: boolean;
  readonly compliancePassed: boolean;
  readonly complianceDetails: Readonly<Record<string, boolean>>;
  readonly notes: readonly string[];
}

export interface EpisodeTaskSpec {
  readonly episodeIndex: number;
  readonly id: string;
  readonly title: string;
  readonly host: HostKind;
  readonly sessionKind: EvalSessionKind;
  readonly prompt: string;
  readonly isWarmOrTransfer: boolean;
  readonly negativeTransferCheck?: boolean;
  readonly driftExpected?: boolean;
  readonly expectCleanSkip?: boolean;
  readonly preEpisodeHook?: (repoDir: string) => void | Promise<void>;
  verify(repoDir: string, finalText: string): EpisodeVerifierResult | Promise<EpisodeVerifierResult>;
}

export interface EnvironmentSuiteSpec {
  readonly id: string;
  readonly name: string;
  readonly categoryLabel: string;
  readonly description: string;
  readonly targetDimensions: readonly string[];
  readonly fileCountEstimate: number;
  readonly runtimeTrapRegex: RegExp;
  setupRepo(repoDir: string, opts?: { decoySecret?: string }): void | Promise<void>;
  buildEpisodes(): EpisodeTaskSpec[];
}

export interface ToolCallTraceEntry {
  readonly tool: string;
  readonly argsSummary: string;
  readonly isError: boolean;
  readonly isRsionGuardBlock: boolean;
  readonly hasRsionRescue: boolean;
  readonly hasRsionTransform: boolean;
  readonly isScriptedTool: boolean;
  readonly isRuntimeTrap: boolean;
  readonly realFail: boolean;
  readonly outputChars: number;
  readonly snippet: string;
}

export interface RsionTelemetryDelta {
  readonly projectId: string;
  readonly assetsTotal: number;
  readonly activeAssets: number;
  readonly provenAssets: number;
  readonly scriptedToolAssets: number;
  readonly suspectAssets: number;
  readonly archivedAssets: number;
  readonly l0Interventions: number;
  readonly l1Interventions: number;
  readonly l2GuardInterventions: number;
  readonly l2RescueInterventions: number;
  readonly l2FilterInterventions: number;
  readonly filterTokensSavedReported: number;
  readonly cloudCostDeltaUsd: number;
  readonly reflectionState?: string;
}

export interface EpisodeRunMetrics {
  readonly envId: string;
  readonly envName: string;
  readonly trial: number;
  readonly episodeIndex: number;
  readonly episodeId: string;
  readonly episodeTitle: string;
  readonly sessionKind: EvalSessionKind;
  readonly isWarmOrTransfer: boolean;
  readonly negativeTransferCheck: boolean;
  readonly driftExpected: boolean;
  readonly expectCleanSkip: boolean;
  readonly arm: ArmName;
  readonly host: HostKind;
  readonly requestedHost: HostKind;
  readonly model: string;
  readonly sessionId: string;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly exitCode: number | null;
  readonly error?: string;
  readonly wallMs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly realFailedToolCalls: number;
  readonly realRuntimeTrapHits: number;
  readonly rsionGetSkillCalls: number;
  readonly rsionGetSkillMisses: number;
  readonly scriptedToolCalls: number;
  readonly guardBlocksObserved: number;
  readonly rescuesObserved: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly agentCostUsd: number;
  readonly rsionCloudCostUsd: number;
  readonly totalEffectiveCostUsd: number;
  readonly verifiedPass: boolean;
  readonly compliancePassed: boolean;
  readonly complianceDetails: Readonly<Record<string, boolean>>;
  readonly verifierNotes: readonly string[];
  readonly finalText: string;
  readonly rsionTelemetry?: RsionTelemetryDelta;
  readonly toolHistory: readonly ToolCallTraceEntry[];
}

export interface PairedDeltaStats {
  readonly label: string;
  readonly unit: string;
  readonly n: number;
  readonly controlMean: number;
  readonly treatmentMean: number;
  readonly meanDelta: number;
  readonly medianDelta: number;
  readonly pctChange: number | null;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly signTestPValue: number;
  readonly wilcoxonPValue: number;
  readonly cohensD: number;
}

export interface LongitudinalPoint {
  readonly episodeIndex: number;
  readonly episodeId: string;
  readonly sessionKind: EvalSessionKind;
  readonly controlPassRate: number;
  readonly treatmentPassRate: number;
  readonly controlToolsMean: number;
  readonly treatmentToolsMean: number;
  readonly controlUncachedTokensMean: number;
  readonly treatmentUncachedTokensMean: number;
  readonly controlWallMsMean: number;
  readonly treatmentWallMsMean: number;
  readonly controlCostUsdMean: number;
  readonly treatmentEffectiveCostUsdMean: number;
  readonly scriptedToolCallsMean: number;
}

export interface EnvironmentSummary {
  readonly envId: string;
  readonly envName: string;
  readonly categoryLabel: string;
  readonly description: string;
  readonly fileCountActual: number;
  readonly trialsCompleted: number;
  readonly episodeCountPerTrial: number;
  readonly pairedCount: number;
  readonly controlPassRate: number;
  readonly treatmentPassRate: number;
  readonly passRateLiftPctPts: number;
  readonly controlComplianceRate: number;
  readonly treatmentComplianceRate: number;
  readonly complianceLiftPctPts: number;
  readonly controlTotalTraps: number;
  readonly treatmentTotalTraps: number;
  readonly breakEvenSessionIndex: number | null;
  readonly fullLifecycle: {
    readonly toolCalls: PairedDeltaStats;
    readonly realFailures: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
  };
  readonly warmSteadyState: {
    readonly toolCalls: PairedDeltaStats;
    readonly realFailures: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
  };
  readonly longitudinalCurve: readonly LongitudinalPoint[];
  readonly finalRsionAssetsSummary?: {
    readonly total: number;
    readonly active: number;
    readonly proven: number;
    readonly scriptedTool: number;
    readonly suspect: number;
    readonly archived: number;
    readonly totalCloudSpendUsd: number;
    readonly assets: ReadonlyArray<{
      readonly assetId: string;
      readonly slug: string;
      readonly assetType: string;
      readonly status: string;
      readonly version: number;
      readonly confidence: number;
      readonly hitCount: number;
      readonly successCount: number;
      readonly failCount: number;
      readonly negativeTransferCount: number;
      readonly roiTokensSaved: number;
      readonly scriptedToolName?: string;
    }>;
  };
}

export interface AblationArmSummary {
  readonly envId: string;
  readonly arm: ArmName;
  readonly runCount: number;
  readonly passRate: number;
  readonly complianceRate: number;
  readonly totalToolCalls: number;
  readonly totalRealFails: number;
  readonly totalTrapHits: number;
  readonly totalWallMs: number;
  readonly totalUncachedInputTokens: number;
  readonly totalCachedInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalAgentCostUsd: number;
  readonly totalRsionCloudCostUsd: number;
  readonly totalEffectiveCostUsd: number;
  readonly guardBlocksObserved: number;
  readonly rescuesObserved: number;
  readonly l2FiltersFired: number;
  readonly scriptedToolCalls: number;
}

export interface OverallScorecard {
  readonly pairedEpisodesTotal: number;
  readonly warmPairedEpisodes: number;
  readonly fullLifecycle: {
    readonly controlPassRate: number;
    readonly treatmentPassRate: number;
    readonly passRateLiftPctPts: number;
    readonly controlComplianceRate: number;
    readonly treatmentComplianceRate: number;
    readonly complianceLiftPctPts: number;
    readonly toolCalls: PairedDeltaStats;
    readonly realFailures: PairedDeltaStats;
    readonly trapHits: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
    readonly totalAgentCostControlUsd: number;
    readonly totalAgentCostTreatmentUsd: number;
    readonly totalRsionCloudSpendUsd: number;
    readonly totalEffectiveCostTreatmentUsd: number;
  };
  readonly warmSteadyState: {
    readonly controlPassRate: number;
    readonly treatmentPassRate: number;
    readonly passRateLiftPctPts: number;
    readonly controlComplianceRate: number;
    readonly treatmentComplianceRate: number;
    readonly complianceLiftPctPts: number;
    readonly toolCalls: PairedDeltaStats;
    readonly realFailures: PairedDeltaStats;
    readonly trapHits: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
  };
  readonly negativeTransferAudit: {
    readonly evaluatedEpisodes: number;
    readonly regressionCount: number;
    readonly negativeTransferRate: number;
    readonly details: readonly string[];
  };
  readonly crossAgentTransfer: {
    readonly evaluatedEpisodes: number;
    readonly controlPassAndComplianceRate: number;
    readonly treatmentPassAndComplianceRate: number;
  };
  readonly driftPlasticityAudit: {
    readonly evaluatedEpisodes: number;
    readonly controlPostDriftPassRate: number;
    readonly treatmentPostDriftPassRate: number;
    readonly suspectTransitionsObserved: number;
    readonly recoveryRate: number;
  };
  readonly layerAttribution: {
    readonly l0Injections: number;
    readonly l1Injections: number;
    readonly l2GuardBlocks: number;
    readonly l2Rescues: number;
    readonly l2ObservationFilters: number;
    readonly l2FilterTokensSavedReported: number;
    readonly scriptedToolPromotions: number;
    readonly scriptedToolCalls: number;
    readonly rsionGetSkillCalls: number;
  };
  readonly cleanSkipAudit: {
    readonly evaluatedEpisodes: number;
    readonly skippedAtZeroCloudSpend: number;
  };
}

export interface SnapshotDiff {
  readonly before: unknown;
  readonly after: unknown;
}

export interface IsolationAudit {
  readonly checkedAt: string;
  readonly diffsVsBeforeRun: number;
  readonly nonCodexDiffsVsBaseline: number;
  readonly strayRsiondCount: number;
  readonly secretLeakCount: number;
  readonly decoySecretUsed: boolean;
  readonly externalNotes: readonly string[];
  readonly diffDetails: readonly SnapshotDiff[];
}

export interface ExperimentConfig {
  readonly mode: RunMode;
  readonly suites: readonly string[];
  readonly trials: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly piModel: string;
  readonly claudeModel: string;
  readonly magpieBaseUrl: string;
  readonly rsionTier1Model: string;
  readonly rsionTier2Model: string;
  readonly ablationEnvId: string;
  readonly ablationArms: readonly ArmName[];
  readonly outDir: string;
  readonly htmlOutPath?: string;
}

export interface ExperimentReport {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly config: ExperimentConfig;
  readonly isolation: IsolationAudit;
  readonly overall: OverallScorecard;
  readonly environments: readonly EnvironmentSummary[];
  readonly ablations: readonly AblationArmSummary[];
  readonly runs: readonly EpisodeRunMetrics[];
}
