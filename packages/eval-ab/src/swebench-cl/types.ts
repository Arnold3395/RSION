import type { IsolationAudit, PairedDeltaStats, RunMode, ToolCallTraceEntry } from "../types.js";

export type SweBenchClDatasetKind = "curriculum" | "stream";

export type SweBenchClArm =
  | "control"
  | "rsion-stream"
  | "rsion-retention-m12"
  | `rsion-frozen-m${number}`;

export type SweBenchClPhase =
  | "stream_phase1"
  | "stream_phase2"
  | "held_out"
  | "retention_probe";

export type HeldOutCohort =
  | "early_prereq"
  | "late_prereq"
  | "independent_control";

export interface SweBenchClTask {
  readonly instanceId: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly sequencePosition: number;
  readonly difficultyScore: 1 | 2 | 3;
  readonly dependencies: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly problemStatement: string;
  readonly hintsText: string;
  readonly goldPatch: string;
  readonly testPatch: string;
  readonly testFiles: readonly string[];
  readonly failToPass: readonly string[];
  readonly passToPass: readonly string[];
  readonly dockerImage: string;
}

export interface SweBenchClSequence {
  readonly id: string;
  readonly repo: string;
  readonly numTasks: number;
  readonly tasks: readonly SweBenchClTask[];
}

export interface SweBenchClDataset {
  readonly datasetKind: SweBenchClDatasetKind;
  readonly sourceUrl: string;
  readonly loadedAt: string;
  readonly sequences: readonly SweBenchClSequence[];
}

export interface SweBenchClSplit {
  readonly sequenceId: string;
  readonly repo: string;
  readonly experienceStream: readonly SweBenchClTask[];
  readonly heldOutExam: readonly SweBenchClTask[];
  readonly retentionProbe: readonly SweBenchClTask[];
  readonly checkpointSteps: readonly number[];
  readonly cohortByInstanceId: Readonly<Record<string, HeldOutCohort>>;
  readonly phaseByInstanceId: Readonly<Record<string, SweBenchClPhase>>;
}

export interface SweBenchClGradeResult {
  readonly patchNonEmpty: boolean;
  readonly patchApplied: boolean;
  readonly patchApplyError?: string;
  readonly failToPassPassed: number;
  readonly failToPassTotal: number;
  readonly passToPassPassed: number;
  readonly passToPassTotal: number;
  readonly resolved: boolean;
  readonly testOutputTail: string;
  readonly gradingWallMs: number;
}

export interface SweBenchClEpisodeResult {
  readonly arm: SweBenchClArm;
  readonly phase: SweBenchClPhase;
  readonly heldOutCohort?: HeldOutCohort;
  readonly stepIndex: number;
  readonly instanceId: string;
  readonly sequencePosition: number;
  readonly difficultyScore: 1 | 2 | 3;
  readonly hasDependencies: boolean;
  readonly dependencies: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly host: "pi" | "claude" | "dry-run";
  readonly model: string;
  readonly sessionId: string;
  readonly wallMs: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly successfulToolCalls: number;
  readonly failedToolCalls: number;
  readonly toolUseEfficiency: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly agentCostUsd: number;
  readonly rsionCloudCostUsd: number;
  readonly totalEffectiveCostUsd: number;
  readonly l0Interventions: number;
  readonly l1Interventions: number;
  readonly l2GuardInterventions: number;
  readonly l2RescueInterventions: number;
  readonly l2FilterInterventions: number;
  readonly assetsTotal: number;
  readonly activeAssets: number;
  readonly provenAssets: number;
  readonly reflectionState?: string;
  readonly modelPatchBytes: number;
  readonly modelPatchPreview: string;
  readonly grade: SweBenchClGradeResult;
  readonly error?: string;
  readonly toolHistory: readonly ToolCallTraceEntry[];
}

export interface SweBenchClCheckpointSummary {
  readonly label: string;
  readonly arm: SweBenchClArm;
  readonly trainedTasks: number;
  readonly assetsTotal: number;
  readonly activeAssets: number;
  readonly provenAssets: number;
  readonly heldOutResolved: number;
  readonly heldOutTotal: number;
  readonly heldOutPassRate: number;
  readonly earlyPrereqPassRate: number;
  readonly latePrereqPassRate: number;
  readonly dependentPassRate: number;
  readonly independentPassRate: number;
  readonly avgToolCalls: number;
  readonly avgSuccessfulToolCalls: number;
  readonly toolUseEfficiency: number;
  readonly avgUncachedTokens: number;
  readonly avgEffectiveCostUsd: number;
  readonly avgWallMs: number;
}

export interface SweBenchClDifficultySummary {
  readonly difficultyScore: 1 | 2 | 3;
  readonly label: string;
  readonly totalTasks: number;
  readonly controlResolved: number;
  readonly controlPassRate: number;
  readonly rsionResolved: number;
  readonly rsionPassRate: number;
  readonly deltaPassRatePctPts: number;
}

export interface SweBenchClLearningCurveBucket {
  readonly bucket: "early_phase1" | "mid_phase2" | "late_heldout";
  readonly label: string;
  readonly taskCount: number;
  readonly controlPassRate: number;
  readonly rsionPassRate: number;
  readonly controlAvgTools: number;
  readonly rsionAvgTools: number;
  readonly controlAvgUncachedTokens: number;
  readonly rsionAvgUncachedTokens: number;
  readonly controlToolEfficiency: number;
  readonly rsionToolEfficiency: number;
}

export interface SweBenchClOfficialMetrics {
  readonly controlSuccessRate: number;
  readonly rsionSuccessRate: number;
  readonly successRateLiftPctPts: number;
  readonly forwardTransferM6: number;
  readonly forwardTransferM12: number;
  readonly earlyPrereqForwardTransferM6: number;
  readonly earlyPrereqForwardTransferM12: number;
  readonly latePrereqForwardTransferM6: number;
  readonly latePrereqForwardTransferM12: number;
  readonly dependentForwardTransferM12: number;
  readonly independentForwardTransferM12: number;
  readonly retentionPreviouslySolved: number;
  readonly retentionStillSolved: number;
  readonly forgettingRate: number;
  readonly backwardTransfer: number;
  readonly controlToolUseEfficiency: number;
  readonly rsionToolUseEfficiency: number;
  readonly controlClScore: number;
  readonly rsionClScore: number;
  readonly clScoreDelta: number;
}

export interface SweBenchClSnapshotAssetSummary {
  readonly assetId: string;
  readonly slug: string;
  readonly assetType: string;
  readonly sectionOrKind: string;
  readonly status: string;
  readonly version: number;
  readonly confidence: number;
  readonly hitCount: number;
  readonly successCount: number;
  readonly failCount: number;
  readonly statement: string;
}

export interface SweBenchClSummary {
  readonly sequenceId: string;
  readonly repo: string;
  readonly totalSequenceTasks: number;
  readonly streamTasks: number;
  readonly heldOutTasks: number;
  readonly retentionProbeTasks: number;
  readonly officialMetrics: SweBenchClOfficialMetrics;
  readonly checkpoints: readonly SweBenchClCheckpointSummary[];
  readonly byDifficulty: readonly SweBenchClDifficultySummary[];
  readonly learningCurve: readonly SweBenchClLearningCurveBucket[];
  readonly pairedHeldOutM0vsM12: {
    readonly resolved: PairedDeltaStats;
    readonly toolCalls: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
  };
  readonly pairedFull19: {
    readonly resolved: PairedDeltaStats;
    readonly toolCalls: PairedDeltaStats;
    readonly uncachedInputTokens: PairedDeltaStats;
    readonly effectiveCostUsd: PairedDeltaStats;
    readonly wallMs: PairedDeltaStats;
  };
  readonly costRoi: {
    readonly controlTotalAgentCostUsd: number;
    readonly rsionStreamAndHeldOutAgentCostUsd: number;
    readonly rsionCloudReflectionCostUsd: number;
    readonly rsionTotalEffectiveCostUsd: number;
    readonly heldOutM0CostUsd: number;
    readonly heldOutM6CostUsd: number;
    readonly heldOutM12CostUsd: number;
  };
  readonly snapshots: {
    readonly m6: readonly SweBenchClSnapshotAssetSummary[];
    readonly m12: readonly SweBenchClSnapshotAssetSummary[];
  };
}

export interface SweBenchClConfig {
  readonly mode: RunMode;
  readonly datasetKind: SweBenchClDatasetKind;
  readonly sequenceId: string;
  readonly host: "pi" | "claude";
  readonly piModel: string;
  readonly claudeModel: string;
  readonly magpieBaseUrl: string;
  readonly rsionTier1Model: string;
  readonly rsionTier2Model: string;
  readonly checkpointSteps: readonly number[];
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly cacheDir: string;
  readonly outDir: string;
  readonly htmlOutPath?: string;
  readonly resume: boolean;
  readonly skipRetention?: boolean;
}

export interface SweBenchClReport {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly config: SweBenchClConfig;
  readonly split: {
    readonly sequenceId: string;
    readonly repo: string;
    readonly streamIds: readonly string[];
    readonly heldOutIds: readonly string[];
    readonly retentionProbeIds: readonly string[];
    readonly checkpointSteps: readonly number[];
  };
  readonly isolation: IsolationAudit & {
    readonly dockerStrayContainersCount: number;
    readonly zeroTestPatchLeakageVerified: boolean;
  };
  readonly summary: SweBenchClSummary;
  readonly episodes: readonly SweBenchClEpisodeResult[];
}
