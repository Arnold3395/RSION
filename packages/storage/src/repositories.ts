import type { DatabaseSync } from "node:sqlite";
import type {
  AssetRevision,
  AssetStatus,
  AssetType,
  CanonicalEvent,
  CoverageStepRecord,
  DualLayerAsset,
  ExternalOutcomeEvent,
  MetaPolicy,
  MetaPolicyComponent,
  OutcomeStatus,
  PolicyKey,
  ProjectScope,
  StatsResponse,
  SubstrateCapabilityProfile
} from "@rsion/uhal";
import { openDatabase, type OpenDatabaseOptions } from "./db.js";
import type { HybridSearchHit, HybridSearchParams } from "./fts.js";
import { ProjectHotIndexCache } from "./hot-cache.js";
import type { ProjectMirrorRecord } from "./mirror.js";
import { AssetRepo } from "./repos/asset-repo.js";
import { EpisodeRepo } from "./repos/episode-repo.js";
import { JobQueueRepo } from "./repos/job-queue-repo.js";
import { ProjectRepo } from "./repos/project-repo.js";
import { TelemetryRepo } from "./repos/telemetry-repo.js";
import type {
  AssetInterventionMetrics,
  CostLedgerEntry,
  EpisodeRecord,
  InterventionRecord,
  ProjectBaselineRecord,
  ReflectionJobRecord,
  SessionRecord,
  UpsertAssetOptions,
  UpsertAssetResult
} from "./repos/types.js";

export type {
  AssetInterventionMetrics,
  CostLedgerEntry,
  EpisodeRecord,
  InterventionRecord,
  ProjectBaselineRecord,
  ReflectionJobRecord,
  SessionRecord,
  UpsertAssetOptions,
  UpsertAssetResult
} from "./repos/types.js";

/**
 * Thin facade over domain-specific SQLite repositories (`repos/*`), preserving
 * 100% of existing public method signatures while keeping hot-cache revision
 * coherence and domain boundaries clean.
 */
export class RsionStore {
  readonly db: DatabaseSync;
  readonly hotCache: ProjectHotIndexCache;
  readonly rsionHome?: string;

  readonly projects: ProjectRepo;
  readonly episodes: EpisodeRepo;
  readonly assets: AssetRepo;
  readonly telemetry: TelemetryRepo;
  readonly jobs: JobQueueRepo;

  constructor(db: DatabaseSync, rsionHome?: string) {
    this.db = db;
    this.rsionHome = rsionHome;
    this.hotCache = new ProjectHotIndexCache(db);
    this.projects = new ProjectRepo(db, this.hotCache, rsionHome);
    this.episodes = new EpisodeRepo(db);
    this.assets = new AssetRepo(db, this.hotCache, this.projects, rsionHome);
    this.telemetry = new TelemetryRepo(db);
    this.jobs = new JobQueueRepo(db);
  }

  static open(
    dbPath: string,
    options?: OpenDatabaseOptions & { rsionHome?: string }
  ): RsionStore {
    const db = openDatabase(dbPath, options);
    return new RsionStore(db, options?.rsionHome);
  }

  close(): void {
    this.db.close();
  }

  // ==================== PROJECTS ====================

  upsertProject(
    scope: ProjectScope,
    opts: { projectionEnabled?: boolean; paused?: boolean } = {}
  ): ProjectMirrorRecord {
    return this.projects.upsertProject(scope, opts);
  }

  getProject(projectId: string): ProjectMirrorRecord | undefined {
    return this.projects.getProject(projectId);
  }

  listProjects(limit = 100): ProjectMirrorRecord[] {
    return this.projects.listProjects(limit);
  }

  setProjectPaused(projectId: string, paused: boolean): void {
    this.projects.setProjectPaused(projectId, paused);
  }

  purgeProject(projectId: string): { purgedAssets: number } {
    return this.projects.purgeProject(projectId);
  }

  getProjectRevision(projectId: string): number {
    return this.projects.getProjectRevision(projectId);
  }

  bumpProjectRevision(projectId: string): number {
    return this.projects.bumpProjectRevision(projectId);
  }

  getProjectBaseline(projectId: string, nicheBucket: string): ProjectBaselineRecord | undefined {
    return this.projects.getProjectBaseline(projectId, nicheBucket);
  }

  updateProjectBaseline(params: {
    projectId: string;
    nicheBucket: string;
    toolCalls: number;
    rawTokens: number;
    failed: boolean;
  }): ProjectBaselineRecord {
    return this.projects.updateProjectBaseline(params);
  }

  // ==================== SESSIONS & EPISODES ====================

  upsertSession(params: {
    sessionId: string;
    scope: ProjectScope;
    policyKey: PolicyKey;
    capability: SubstrateCapabilityProfile;
  }): SessionRecord {
    return this.episodes.upsertSession(params);
  }

  ensureImplicitSession(params: {
    sessionId: string;
    projectId?: string;
    hostId?: string;
    backboneModel?: string;
    policyKey?: PolicyKey;
    scope?: ProjectScope;
  }): { session: SessionRecord; episode: EpisodeRecord } {
    return this.episodes.ensureImplicitSession(params);
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.episodes.getSession(sessionId);
  }

  saveSessionL0Snapshot(params: {
    sessionId: string;
    text: string;
    hash: string;
    assetIds: string[];
    tokens: number;
  }): void {
    this.episodes.saveSessionL0Snapshot(params);
  }

  endSession(sessionId: string): void {
    this.episodes.endSession(sessionId);
  }

  createEpisode(params: {
    episodeId?: string;
    sessionId: string;
    projectId: string;
    hostId: string;
    backboneModel?: string;
    policyKey: PolicyKey;
  }): EpisodeRecord {
    return this.episodes.createEpisode(params);
  }

  updateSessionBackboneModel(sessionId: string, episodeId: string, backboneModel: string): void {
    this.episodes.updateSessionBackboneModel(sessionId, episodeId, backboneModel);
  }

  getEpisode(episodeId: string): EpisodeRecord | undefined {
    return this.episodes.getEpisode(episodeId);
  }

  getActiveEpisodeForSession(sessionId: string): EpisodeRecord | undefined {
    return this.episodes.getActiveEpisodeForSession(sessionId);
  }

  listProjectEpisodes(projectId: string, limit = 20): EpisodeRecord[] {
    return this.episodes.listProjectEpisodes(projectId, limit);
  }

  appendEvents(
    episodeId: string,
    projectId: string,
    events: readonly CanonicalEvent[],
    workspaceRoot?: string
  ): number {
    return this.episodes.appendEvents(episodeId, projectId, events, workspaceRoot);
  }

  getEpisodeEvents(episodeId: string): CanonicalEvent[] {
    return this.episodes.getEpisodeEvents(episodeId);
  }

  recordExternalOutcome(
    projectId: string,
    episodeId: string,
    outcome: ExternalOutcomeEvent,
    opts: { updateEpisode?: boolean } = {}
  ): string {
    return this.episodes.recordExternalOutcome(projectId, episodeId, outcome, opts);
  }

  setEpisodeOutcome(episodeId: string, outcome: OutcomeStatus, confidence: number): void {
    this.episodes.setEpisodeOutcome(episodeId, outcome, confidence);
  }

  getExternalOutcomes(episodeId: string): Array<ExternalOutcomeEvent & { outcomeId: string }> {
    return this.episodes.getExternalOutcomes(episodeId);
  }

  updateEpisodeTokenMetrics(
    episodeId: string,
    delta: { rawTokens?: number; savedTokens?: number; cachedTokens?: number }
  ): void {
    this.episodes.updateEpisodeTokenMetrics(episodeId, delta);
  }

  closeEpisode(
    episodeId: string,
    params: { frictionScore: number; reflectionState: string }
  ): void {
    this.episodes.closeEpisode(episodeId, params);
  }

  setEpisodeReflectionState(episodeId: string, state: string): void {
    this.episodes.setEpisodeReflectionState(episodeId, state);
  }

  recordWorkflowFingerprint(projectId: string, fingerprint: string, episodeId: string): number {
    return this.episodes.recordWorkflowFingerprint(projectId, fingerprint, episodeId);
  }

  getWorkflowFingerprintCount(projectId: string, fingerprint: string): number {
    return this.episodes.getWorkflowFingerprintCount(projectId, fingerprint);
  }

  recordFileCochanges(projectId: string, files: readonly string[], weightDelta = 1): void {
    this.episodes.recordFileCochanges(projectId, files, weightDelta);
  }

  getCochangeNeighbors(
    projectId: string,
    files: readonly string[],
    limit = 15
  ): Array<{ file: string; weight: number }> {
    return this.episodes.getCochangeNeighbors(projectId, files, limit);
  }

  countCompletedEpisodes(projectId: string): number {
    return this.episodes.countCompletedEpisodes(projectId);
  }

  // ==================== ASSETS, FTS5, REVISIONS & LINEAGE ====================

  upsertAsset(rawAsset: DualLayerAsset, opts: UpsertAssetOptions): UpsertAssetResult {
    return this.assets.upsertAsset(rawAsset, opts);
  }

  getAsset(assetId: string): DualLayerAsset | undefined {
    return this.assets.getAsset(assetId);
  }

  getAssetBySlug(projectId: string, slug: string, assetType?: AssetType): DualLayerAsset | undefined {
    return this.assets.getAssetBySlug(projectId, slug, assetType);
  }

  listAssets(filters: {
    projectId?: string;
    assetType?: AssetType;
    status?: AssetStatus;
    policyKey?: PolicyKey;
    includeMuted?: boolean;
    limit?: number;
  } = {}): DualLayerAsset[] {
    return this.assets.listAssets(filters);
  }

  searchAssets(params: HybridSearchParams): HybridSearchHit[] {
    return this.assets.searchAssets(params);
  }

  getRevisions(assetId: string): AssetRevision[] {
    return this.assets.getRevisions(assetId);
  }

  rollbackAsset(assetId: string, targetVersion: number): UpsertAssetResult {
    return this.assets.rollbackAsset(assetId, targetVersion);
  }

  setAssetPinned(assetId: string, pinned: boolean): DualLayerAsset | undefined {
    return this.assets.setAssetPinned(assetId, pinned);
  }

  setAssetMuted(assetId: string, muted: boolean): DualLayerAsset | undefined {
    return this.assets.setAssetMuted(assetId, muted);
  }

  updateAssetStatus(
    assetId: string,
    status: AssetStatus,
    driftAnchorSnapshot?: Record<string, string>
  ): DualLayerAsset | undefined {
    return this.assets.updateAssetStatus(assetId, status, driftAnchorSnapshot);
  }

  recordAssetHit(
    assetId: string,
    params: { succeeded: boolean; tokensSaved?: number; estimatedUsdPerToken?: number }
  ): DualLayerAsset | undefined {
    return this.assets.recordAssetHit(assetId, params);
  }

  recordAssetNegativeTransfer(assetId: string): DualLayerAsset | undefined {
    return this.assets.recordAssetNegativeTransfer(assetId);
  }

  recordSkillCoverageRun(
    assetId: string,
    coverageSteps: readonly CoverageStepRecord[]
  ): DualLayerAsset | undefined {
    return this.assets.recordSkillCoverageRun(assetId, coverageSteps);
  }

  countRecentMutations(projectId: string, windowMs?: number): number {
    return this.assets.countRecentMutations(projectId, windowMs);
  }

  syncMirrorForProject(projectId: string): { mirrorDir: string; writtenFiles: number } | undefined {
    return this.assets.syncMirrorForProject(projectId);
  }

  // ==================== TELEMETRY, COST & PROXY LEDGER ====================

  recordIntervention(rec: InterventionRecord): void {
    this.telemetry.recordIntervention(rec);
  }

  updateInterventionCoverage(
    interventionId: string,
    followedRatio: number | undefined,
    coverageJson: string
  ): void {
    this.telemetry.updateInterventionCoverage(interventionId, followedRatio, coverageJson);
  }

  listEpisodeInterventions(episodeId: string): InterventionRecord[] {
    return this.telemetry.listEpisodeInterventions(episodeId);
  }

  creditInterventionOutcome(
    episodeId: string,
    assetId: string,
    params: { tokensSaved: number; outcomeDelta: number }
  ): void {
    this.telemetry.creditInterventionOutcome(episodeId, assetId, params);
  }

  getAssetInterventionMetrics(assetId: string, limit?: number): AssetInterventionMetrics {
    return this.telemetry.getAssetInterventionMetrics(assetId, limit);
  }

  getStats(params: {
    projectId?: string;
    windowDays?: number;
    dailyCapUsd?: number;
    monthlyCapUsd?: number;
  } = {}): StatsResponse {
    return this.telemetry.getStats(params);
  }

  recordCost(entry: CostLedgerEntry): void {
    this.telemetry.recordCost(entry);
  }

  getSpendSnapshot(): { todayUsd: number; monthUsd: number } {
    return this.telemetry.getSpendSnapshot();
  }

  upsertProxyDecorations(
    sessionId: string,
    entries: readonly { fingerprint: string; decoratedJson: string }[]
  ): number {
    return this.telemetry.upsertProxyDecorations(sessionId, entries);
  }

  getProxyDecorations(sessionId: string, fingerprints: readonly string[]): Record<string, string> {
    return this.telemetry.getProxyDecorations(sessionId, fingerprints);
  }

  pruneProxyDecorationsOlderThan(cutoffTs: number): number {
    return this.telemetry.pruneProxyDecorationsOlderThan(cutoffTs);
  }

  saveObservationSnapshot(params: {
    snapshotId?: string;
    projectId: string;
    sessionId: string;
    rawText: string;
  }): string {
    return this.telemetry.saveObservationSnapshot(params);
  }

  getObservationSnapshot(snapshotId: string): string | undefined {
    return this.telemetry.getObservationSnapshot(snapshotId);
  }

  // ==================== REFLECTION JOBS & META-RSI ====================

  enqueueReflectionJob(params: {
    episodeId: string;
    projectId: string;
    jobType?: ReflectionJobRecord["jobType"];
    maxAttempts?: number;
  }): ReflectionJobRecord {
    return this.jobs.enqueueReflectionJob(params);
  }

  resetStaleRunningJobs(): number {
    return this.jobs.resetStaleRunningJobs();
  }

  claimNextReflectionJob(busyProjectIds: ReadonlySet<string>): ReflectionJobRecord | undefined {
    return this.jobs.claimNextReflectionJob(busyProjectIds);
  }

  completeReflectionJob(jobId: string): void {
    this.jobs.completeReflectionJob(jobId);
  }

  failReflectionJob(jobId: string, errorMessage: string, backoffMs?: number): void {
    this.jobs.failReflectionJob(jobId, errorMessage, backoffMs);
  }

  getPendingJobCount(): number {
    return this.jobs.getPendingJobCount();
  }

  upsertMetaPolicy(policy: MetaPolicy): void {
    this.jobs.upsertMetaPolicy(policy);
  }

  getActiveMetaPolicy(component: MetaPolicyComponent): MetaPolicy | undefined {
    return this.jobs.getActiveMetaPolicy(component);
  }
}
