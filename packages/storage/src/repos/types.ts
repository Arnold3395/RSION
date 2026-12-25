import type {
  AdmissionReport,
  AssetRevision,
  DualLayerAsset,
  OutcomeStatus,
  PolicyKey,
  SubstrateCapabilityProfile
} from "@rsion/uhal";

export interface SessionRecord {
  sessionId: string;
  projectId: string;
  hostId: string;
  backboneModel?: string;
  adaptationLevel: string;
  policyKey: PolicyKey;
  capability: SubstrateCapabilityProfile;
  l0SnapshotText?: string;
  l0SnapshotHash?: string;
  l0AssetIds: string[];
  l0Tokens: number;
  startedAt: number;
  endedAt?: number;
}

export interface EpisodeRecord {
  episodeId: string;
  projectId: string;
  sessionId: string;
  hostId: string;
  backboneModel?: string;
  policyKey: PolicyKey;
  frictionScore: number;
  outcomeStatus: OutcomeStatus;
  outcomeConfidence: number;
  rawTokens: number;
  savedTokens: number;
  cachedTokens: number;
  reflectionState: string;
  createdAt: number;
  closedAt?: number;
}

export interface InterventionRecord {
  interventionId: string;
  episodeId: string;
  sessionId: string;
  projectId: string;
  hostId: string;
  assetId: string;
  assetVersion: number;
  layer: "L0" | "L1" | "L2";
  directiveKind: string;
  injectedTokens: number;
  tokensSaved: number;
  followedRatio?: number;
  coverageJson?: string;
  outcomeDelta?: number;
  ts: number;
}

export interface CostLedgerEntry {
  ledgerId?: string;
  projectId: string;
  episodeId?: string;
  tier: "tier0" | "tier1" | "tier2";
  provider: string;
  model: string;
  operation: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  ts: number;
}

export interface ReflectionJobRecord {
  jobId: string;
  episodeId: string;
  projectId: string;
  jobType: "consolidate_episode" | "drift_recheck" | "meta_eval";
  state: "pending" | "running" | "done" | "failed" | "dead";
  attempts: number;
  maxAttempts: number;
  nextRunAt: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertAssetOptions {
  changeReason: string;
  diff?: Record<string, unknown>;
  predecessorEval?: Record<string, unknown>;
  admissionReport?: AdmissionReport;
  maxActiveAssetsPerNiche?: number;
}

export interface UpsertAssetResult {
  asset: DualLayerAsset;
  revision: AssetRevision;
  evictedAssetIds: string[];
}

export interface ProjectBaselineRecord {
  projectId: string;
  nicheBucket: string;
  sampleCount: number;
  avgToolCalls: number;
  avgRawTokens: number;
  failRate: number;
  updatedAt: number;
}

export interface AssetInterventionMetrics {
  totalInterventions: number;
  negativeOutcomeCount: number;
  avgOutcomeDelta: number;
  totalInjectedTokens: number;
  totalTokensSaved: number;
}
