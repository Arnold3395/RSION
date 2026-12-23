import type { DatabaseSync } from "node:sqlite";
import {
  assertPolicyKeyAllowed,
  redactObject,
  redactText
} from "@rsion/security";
import {
  ASSET_STATUS_WEIGHT,
  AssetRevisionSchema,
  CanonicalEventSchema,
  DualLayerAssetSchema,
  MetaPolicySchema,
  PolicyKeySchema,
  SENSITIVITY_RANK,
  SubstrateCapabilityProfileSchema,
  computePolicyKeyHash,
  computeProjectHash,
  extractSearchableText,
  generateId,
  type AdmissionReport,
  type AssetRevision,
  type AssetStatus,
  type AssetType,
  type CanonicalEvent,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type MetaPolicy,
  type MetaPolicyComponent,
  type OutcomeStatus,
  type PolicyKey,
  type ProjectScope,
  type StatsResponse,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import {
  openDatabase,
  plainRow,
  plainRows,
  withTransaction,
  type OpenDatabaseOptions
} from "./db.js";
import {
  hydrateAssetRow,
  searchAssetsHybrid,
  type HybridSearchHit,
  type HybridSearchParams
} from "./fts.js";
import { ProjectHotIndexCache } from "./hot-cache.js";
import {
  purgeProjectMirror,
  syncProjectMirror,
  type ProjectMirrorRecord
} from "./mirror.js";

const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;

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

export class RsionStore {
  readonly db: DatabaseSync;
  readonly hotCache: ProjectHotIndexCache;
  readonly rsionHome?: string;

  constructor(db: DatabaseSync, rsionHome?: string) {
    this.db = db;
    this.rsionHome = rsionHome;
    this.hotCache = new ProjectHotIndexCache(db);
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
    const now = Date.now();
    const projectHash = computeProjectHash(scope.projectId);
    const existing = this.getProject(scope.projectId);

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO projects (
             project_id, project_hash, resolver_type, workspace_root, sub_scope,
             drift_anchors_json, projection_enabled, paused, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             resolver_type = excluded.resolver_type,
             workspace_root = COALESCE(excluded.workspace_root, projects.workspace_root),
             sub_scope = COALESCE(excluded.sub_scope, projects.sub_scope),
             drift_anchors_json = excluded.drift_anchors_json,
             projection_enabled = COALESCE(?, projects.projection_enabled),
             paused = COALESCE(?, projects.paused),
             updated_at = excluded.updated_at`
        )
        .run(
          scope.projectId,
          projectHash,
          scope.resolverType,
          scope.workspaceRoot ?? null,
          scope.subScope ?? null,
          JSON.stringify(scope.driftAnchors ?? {}),
          opts.projectionEnabled ? 1 : existing?.projectionEnabled ? 1 : 0,
          opts.paused ? 1 : existing?.paused ? 1 : 0,
          existing?.createdAt ?? now,
          now,
          opts.projectionEnabled === undefined ? null : opts.projectionEnabled ? 1 : 0,
          opts.paused === undefined ? null : opts.paused ? 1 : 0
        );
    });

    return this.getProject(scope.projectId)!;
  }

  getProject(projectId: string): ProjectMirrorRecord | undefined {
    const row = plainRow<{
      project_id: string;
      project_hash: string;
      resolver_type: string;
      workspace_root: string | null;
      sub_scope: string | null;
      drift_anchors_json: string;
      projection_enabled: number;
      paused: number;
      created_at: number;
      updated_at: number;
    }>(this.db.prepare("SELECT * FROM projects WHERE project_id = ?").get(projectId));
    if (!row) return undefined;
    return {
      projectId: row.project_id,
      projectHash: row.project_hash,
      resolverType: row.resolver_type,
      workspaceRoot: row.workspace_root ?? undefined,
      subScope: row.sub_scope ?? undefined,
      driftAnchors: JSON.parse(row.drift_anchors_json) as Record<string, string>,
      projectionEnabled: Boolean(row.projection_enabled),
      paused: Boolean(row.paused),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listProjects(limit = 100): ProjectMirrorRecord[] {
    const rows = plainRows<{
      project_id: string;
      project_hash: string;
      resolver_type: string;
      workspace_root: string | null;
      sub_scope: string | null;
      drift_anchors_json: string;
      projection_enabled: number;
      paused: number;
      created_at: number;
      updated_at: number;
    }>(this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC LIMIT ?").all(limit));
    return rows.map((row) => ({
      projectId: row.project_id,
      projectHash: row.project_hash,
      resolverType: row.resolver_type,
      workspaceRoot: row.workspace_root ?? undefined,
      subScope: row.sub_scope ?? undefined,
      driftAnchors: JSON.parse(row.drift_anchors_json) as Record<string, string>,
      projectionEnabled: Boolean(row.projection_enabled),
      paused: Boolean(row.paused),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  setProjectPaused(projectId: string, paused: boolean): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE projects SET paused = ?, updated_at = ? WHERE project_id = ?")
        .run(paused ? 1 : 0, Date.now(), projectId);
    });
  }

  purgeProject(projectId: string): { purgedAssets: number } {
    let purgedAssets = 0;
    withTransaction(this.db, () => {
      const cnt = plainRow<{ c: number }>(
        this.db.prepare("SELECT COUNT(*) AS c FROM assets WHERE project_id = ?").get(projectId)
      );
      purgedAssets = cnt?.c ?? 0;
      this.db.prepare("DELETE FROM assets_fts WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM assets_fts_tri WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM reflection_jobs WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM cost_ledger WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM observation_snapshots WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM projects WHERE project_id = ?").run(projectId);
    });
    this.hotCache.invalidate(projectId);
    purgeProjectMirror(projectId, this.rsionHome);
    return { purgedAssets };
  }

  // ==================== SESSIONS & IMPLICIT UPSERT ====================

  upsertSession(params: {
    sessionId: string;
    scope: ProjectScope;
    policyKey: PolicyKey;
    capability: SubstrateCapabilityProfile;
  }): SessionRecord {
    const now = Date.now();
    const policyHash = computePolicyKeyHash(params.policyKey);
    const projectHash = computeProjectHash(params.scope.projectId);

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO projects (
             project_id, project_hash, resolver_type, workspace_root, sub_scope,
             drift_anchors_json, projection_enabled, paused, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
        )
        .run(
          params.scope.projectId,
          projectHash,
          params.scope.resolverType,
          params.scope.workspaceRoot ?? null,
          params.scope.subScope ?? null,
          JSON.stringify(params.scope.driftAnchors ?? {}),
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO sessions (
             session_id, project_id, host_id, backbone_model, adaptation_level,
             policy_key_hash, policy_key_json, capability_json, started_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             backbone_model = COALESCE(excluded.backbone_model, sessions.backbone_model)`
        )
        .run(
          params.sessionId,
          params.scope.projectId,
          params.capability.hostId,
          params.capability.backboneModel ?? null,
          params.capability.level,
          policyHash,
          JSON.stringify(params.policyKey),
          JSON.stringify(params.capability),
          now
        );
    });

    return this.getSession(params.sessionId)!;
  }

  /**
   * P1-8 Implicit Session & Episode Auto-Upsert:
   * Guarantees out-of-order events (daemon restart, PostToolUse before SessionStart, OTLP first)
   * never fail FK constraints or get dropped.
   */
  ensureImplicitSession(params: {
    sessionId: string;
    projectId?: string;
    hostId?: string;
    policyKey?: PolicyKey;
    scope?: ProjectScope;
  }): { session: SessionRecord; episode: EpisodeRecord } {
    const existingSession = this.getSession(params.sessionId);
    if (existingSession) {
      const existingEp = this.getActiveEpisodeForSession(params.sessionId);
      if (existingEp) {
        return { session: existingSession, episode: existingEp };
      }
      const ep = this.createEpisode({
        sessionId: existingSession.sessionId,
        projectId: existingSession.projectId,
        hostId: existingSession.hostId,
        backboneModel: existingSession.backboneModel,
        policyKey: existingSession.policyKey
      });
      return { session: existingSession, episode: ep };
    }

    const projectId = params.scope?.projectId ?? params.projectId ?? "cluster:default";
    const scope: ProjectScope = params.scope ?? {
      projectId,
      resolverType: "session_cluster",
      driftAnchors: {}
    };
    const policyKey: PolicyKey = PolicyKeySchema.parse(
      params.policyKey ?? {
        projectId,
        authContext: "local_dev",
        sensitivityTier: "internal"
      }
    );
    const capability = SubstrateCapabilityProfileSchema.parse({
      hostId: params.hostId ?? "unknown",
      level: "L1_PROXY",
      surfaces: {
        observation: ["native_hook"],
        injection: ["turn_suffix"],
        interception: ["none"],
        toolRegistration: ["prompt_only"],
        verifiers: ["user_steering_rubric"]
      }
    });

    const session = this.upsertSession({
      sessionId: params.sessionId,
      scope,
      policyKey,
      capability
    });
    const episode = this.createEpisode({
      sessionId: session.sessionId,
      projectId: session.projectId,
      hostId: session.hostId,
      backboneModel: session.backboneModel,
      policyKey: session.policyKey
    });
    return { session, episode };
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = plainRow<{
      session_id: string;
      project_id: string;
      host_id: string;
      backbone_model: string | null;
      adaptation_level: string;
      policy_key_json: string;
      capability_json: string;
      l0_snapshot_text: string | null;
      l0_snapshot_hash: string | null;
      l0_asset_ids_json: string;
      l0_tokens: number;
      started_at: number;
      ended_at: number | null;
    }>(this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId));
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      projectId: row.project_id,
      hostId: row.host_id,
      backboneModel: row.backbone_model ?? undefined,
      adaptationLevel: row.adaptation_level,
      policyKey: JSON.parse(row.policy_key_json) as PolicyKey,
      capability: JSON.parse(row.capability_json) as SubstrateCapabilityProfile,
      l0SnapshotText: row.l0_snapshot_text ?? undefined,
      l0SnapshotHash: row.l0_snapshot_hash ?? undefined,
      l0AssetIds: JSON.parse(row.l0_asset_ids_json) as string[],
      l0Tokens: row.l0_tokens,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? undefined
    };
  }

  saveSessionL0Snapshot(params: {
    sessionId: string;
    text: string;
    hash: string;
    assetIds: string[];
    tokens: number;
  }): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE sessions
           SET l0_snapshot_text = ?, l0_snapshot_hash = ?, l0_asset_ids_json = ?, l0_tokens = ?
           WHERE session_id = ?`
        )
        .run(params.text, params.hash, JSON.stringify(params.assetIds), params.tokens, params.sessionId);
    });
  }

  endSession(sessionId: string): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE sessions SET ended_at = ? WHERE session_id = ?")
        .run(Date.now(), sessionId);
    });
  }

  // ==================== EPISODES & EVENTS ====================

  createEpisode(params: {
    episodeId?: string;
    sessionId: string;
    projectId: string;
    hostId: string;
    backboneModel?: string;
    policyKey: PolicyKey;
  }): EpisodeRecord {
    const episodeId = params.episodeId ?? generateId("ep");
    const now = Date.now();
    const policyHash = computePolicyKeyHash(params.policyKey);
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO episodes (
             episode_id, project_id, session_id, host_id, backbone_model,
             policy_key_hash, policy_key_json, reflection_state, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`
        )
        .run(
          episodeId,
          params.projectId,
          params.sessionId,
          params.hostId,
          params.backboneModel ?? null,
          policyHash,
          JSON.stringify(params.policyKey),
          now
        );
    });
    return this.getEpisode(episodeId)!;
  }

  getEpisode(episodeId: string): EpisodeRecord | undefined {
    const row = plainRow<{
      episode_id: string;
      project_id: string;
      session_id: string;
      host_id: string;
      backbone_model: string | null;
      policy_key_json: string;
      friction_score: number;
      outcome_status: string;
      outcome_confidence: number;
      raw_tokens: number;
      saved_tokens: number;
      cached_tokens: number;
      reflection_state: string;
      created_at: number;
      closed_at: number | null;
    }>(this.db.prepare("SELECT * FROM episodes WHERE episode_id = ?").get(episodeId));
    if (!row) return undefined;
    return {
      episodeId: row.episode_id,
      projectId: row.project_id,
      sessionId: row.session_id,
      hostId: row.host_id,
      backboneModel: row.backbone_model ?? undefined,
      policyKey: JSON.parse(row.policy_key_json) as PolicyKey,
      frictionScore: row.friction_score,
      outcomeStatus: row.outcome_status as OutcomeStatus,
      outcomeConfidence: row.outcome_confidence,
      rawTokens: row.raw_tokens,
      savedTokens: row.saved_tokens,
      cachedTokens: row.cached_tokens,
      reflectionState: row.reflection_state,
      createdAt: row.created_at,
      closedAt: row.closed_at ?? undefined
    };
  }

  getActiveEpisodeForSession(sessionId: string): EpisodeRecord | undefined {
    const row = plainRow<{ episode_id: string }>(
      this.db
        .prepare(
          "SELECT episode_id FROM episodes WHERE session_id = ? AND closed_at IS NULL ORDER BY created_at DESC LIMIT 1"
        )
        .get(sessionId)
    );
    return row ? this.getEpisode(row.episode_id) : undefined;
  }

  listProjectEpisodes(projectId: string, limit = 20): EpisodeRecord[] {
    const rows = plainRows<{ episode_id: string }>(
      this.db
        .prepare("SELECT episode_id FROM episodes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(projectId, limit)
    );
    return rows.map((r) => this.getEpisode(r.episode_id)!).filter(Boolean);
  }

  /**
   * Appends canonical events atomically after MANDATORY `@rsion/security` redaction.
   */
  appendEvents(
    episodeId: string,
    projectId: string,
    events: readonly CanonicalEvent[],
    workspaceRoot?: string
  ): number {
    if (events.length === 0) return 0;

    return withTransaction(this.db, () => {
      const seqRow = plainRow<{ max_seq: number | null }>(
        this.db.prepare("SELECT MAX(seq) AS max_seq FROM events WHERE episode_id = ?").get(episodeId)
      );
      let seq = (seqRow?.max_seq ?? 0) + 1;
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO events (
           event_id, episode_id, session_id, project_id, seq, type,
           action_category, error_signature, payload_json, ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      let inserted = 0;
      for (const rawEv of events) {
        // Mandatory redaction before any SQLite persistence!
        const redactedEv = redactObject(rawEv, { workspaceRoot });
        const eventId = redactedEv.eventId ?? generateId("ev");
        const category = redactedEv.type === "AgentAction" ? redactedEv.actionCategory : null;
        const errSig =
          redactedEv.type === "EnvironmentObservation" ? (redactedEv.errorSignature ?? null) : null;
        stmt.run(
          eventId,
          episodeId,
          redactedEv.sessionId,
          projectId,
          seq++,
          redactedEv.type,
          category,
          errSig,
          JSON.stringify({ ...redactedEv, eventId }),
          redactedEv.timestamp
        );
        inserted++;
      }
      return inserted;
    });
  }

  getEpisodeEvents(episodeId: string): CanonicalEvent[] {
    const rows = plainRows<{ payload_json: string }>(
      this.db
        .prepare("SELECT payload_json FROM events WHERE episode_id = ? ORDER BY seq ASC")
        .all(episodeId)
    );
    return rows.map((r) => CanonicalEventSchema.parse(JSON.parse(r.payload_json)));
  }

  recordExternalOutcome(projectId: string, episodeId: string, outcome: ExternalOutcomeEvent): string {
    const outcomeId = generateId("out");
    const redactedEvidence = redactObject(outcome.evidence ?? {});
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO external_outcomes (
             outcome_id, episode_id, project_id, verifier_id, outcome, confidence, evidence_json, ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          outcomeId,
          episodeId,
          projectId,
          outcome.verifierId,
          outcome.outcome,
          outcome.confidence,
          JSON.stringify(redactedEvidence),
          outcome.timestamp
        );
      this.db
        .prepare(
          `UPDATE episodes
           SET outcome_status = ?, outcome_confidence = ?
           WHERE episode_id = ?`
        )
        .run(outcome.outcome, outcome.confidence, episodeId);
    });
    return outcomeId;
  }

  getExternalOutcomes(episodeId: string): Array<ExternalOutcomeEvent & { outcomeId: string }> {
    const rows = plainRows<{
      outcome_id: string;
      episode_id: string;
      verifier_id: string;
      outcome: string;
      confidence: number;
      evidence_json: string;
      ts: number;
    }>(
      this.db
        .prepare("SELECT * FROM external_outcomes WHERE episode_id = ? ORDER BY ts DESC")
        .all(episodeId)
    );
    const ep = this.getEpisode(episodeId);
    return rows.map((r) => ({
      outcomeId: r.outcome_id,
      type: "ExternalOutcome" as const,
      sessionId: ep?.sessionId ?? "unknown",
      episodeId: r.episode_id,
      verifierId: r.verifier_id,
      outcome: r.outcome as OutcomeStatus,
      confidence: r.confidence,
      evidence: JSON.parse(r.evidence_json) as Record<string, unknown>,
      timestamp: r.ts
    }));
  }

  updateEpisodeTokenMetrics(
    episodeId: string,
    delta: { rawTokens?: number; savedTokens?: number; cachedTokens?: number }
  ): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE episodes
           SET raw_tokens = raw_tokens + ?,
               saved_tokens = saved_tokens + ?,
               cached_tokens = cached_tokens + ?
           WHERE episode_id = ?`
        )
        .run(delta.rawTokens ?? 0, delta.savedTokens ?? 0, delta.cachedTokens ?? 0, episodeId);
    });
  }

  closeEpisode(
    episodeId: string,
    params: { frictionScore: number; reflectionState: string }
  ): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE episodes
           SET friction_score = ?, reflection_state = ?, closed_at = COALESCE(closed_at, ?)
           WHERE episode_id = ?`
        )
        .run(params.frictionScore, params.reflectionState, Date.now(), episodeId);
    });
  }

  setEpisodeReflectionState(episodeId: string, state: string): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE episodes SET reflection_state = ? WHERE episode_id = ?")
        .run(state, episodeId);
    });
  }

  // ==================== ASSETS, FTS5, REVISIONS, ROLLBACK & MAP-ELITES ====================

  upsertAsset(rawAsset: DualLayerAsset, opts: UpsertAssetOptions): UpsertAssetResult {
    // Defense-in-depth redaction before persistence
    const redactedAsset = DualLayerAssetSchema.parse({
      ...rawAsset,
      portableCore: redactObject(rawAsset.portableCore),
      hostOverlays: redactObject(rawAsset.hostOverlays)
    });

    const idx = extractSearchableText({
      slug: redactedAsset.slug,
      portableCore: redactedAsset.portableCore
    });
    const policyHash = computePolicyKeyHash(redactedAsset.policyKey);
    const tierRank = SENSITIVITY_RANK[redactedAsset.policyKey.sensitivityTier];
    const now = Date.now();
    const maxNiche = opts.maxActiveAssetsPerNiche ?? 8;

    let revision!: AssetRevision;
    const evictedAssetIds: string[] = [];

    withTransaction(this.db, () => {
      // Find parent revision if asset already exists
      const prevRev = plainRow<{ rev_id: string }>(
        this.db
          .prepare(
            "SELECT rev_id FROM asset_revisions WHERE asset_id = ? ORDER BY version DESC LIMIT 1"
          )
          .get(redactedAsset.assetId)
      );

      this.db
        .prepare(
          `INSERT INTO assets (
             asset_id, project_id, asset_type, slug, niche_bucket, status, version,
             parent_asset_id, policy_key_hash, policy_key_auth_context, policy_key_tier_rank,
             policy_key_json, portable_core_json, host_overlays_json, searchable_text,
             confidence, evidence_episode_ids_json, external_evidence_count,
             hit_count, success_count, fail_count, break_even_ratio,
             roi_tokens_saved, roi_cost_usd, pinned, muted,
             drift_anchor_snapshot_json, created_at, updated_at, last_hit_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?
           )
           ON CONFLICT(asset_id) DO UPDATE SET
             slug = excluded.slug,
             niche_bucket = excluded.niche_bucket,
             status = excluded.status,
             version = excluded.version,
             parent_asset_id = excluded.parent_asset_id,
             policy_key_hash = excluded.policy_key_hash,
             policy_key_auth_context = excluded.policy_key_auth_context,
             policy_key_tier_rank = excluded.policy_key_tier_rank,
             policy_key_json = excluded.policy_key_json,
             portable_core_json = excluded.portable_core_json,
             host_overlays_json = excluded.host_overlays_json,
             searchable_text = excluded.searchable_text,
             confidence = excluded.confidence,
             evidence_episode_ids_json = excluded.evidence_episode_ids_json,
             external_evidence_count = excluded.external_evidence_count,
             hit_count = excluded.hit_count,
             success_count = excluded.success_count,
             fail_count = excluded.fail_count,
             break_even_ratio = excluded.break_even_ratio,
             roi_tokens_saved = excluded.roi_tokens_saved,
             roi_cost_usd = excluded.roi_cost_usd,
             pinned = excluded.pinned,
             muted = excluded.muted,
             drift_anchor_snapshot_json = excluded.drift_anchor_snapshot_json,
             updated_at = excluded.updated_at,
             last_hit_at = excluded.last_hit_at`
        )
        .run(
          redactedAsset.assetId,
          redactedAsset.projectId,
          redactedAsset.assetType,
          redactedAsset.slug,
          redactedAsset.nicheBucket,
          redactedAsset.status,
          redactedAsset.version,
          redactedAsset.parentAssetId ?? null,
          policyHash,
          redactedAsset.policyKey.authContext,
          tierRank,
          JSON.stringify(redactedAsset.policyKey),
          JSON.stringify(redactedAsset.portableCore),
          JSON.stringify(redactedAsset.hostOverlays),
          idx.searchableText,
          redactedAsset.confidence,
          JSON.stringify(redactedAsset.evidenceEpisodeIds),
          redactedAsset.externalEvidenceCount,
          redactedAsset.hitCount,
          redactedAsset.successCount,
          redactedAsset.failCount,
          redactedAsset.breakEvenRatio,
          redactedAsset.roiTokensSaved,
          redactedAsset.roiCostUsd,
          redactedAsset.pinned ? 1 : 0,
          redactedAsset.muted ? 1 : 0,
          JSON.stringify(redactedAsset.driftAnchorSnapshot),
          redactedAsset.createdAt,
          redactedAsset.updatedAt,
          redactedAsset.lastHitAt ?? null
        );

      // Sync BOTH standalone FTS5 tables atomically inside the same transaction
      this.syncAssetFtsInternal(
        redactedAsset.assetId,
        redactedAsset.projectId,
        redactedAsset.assetType,
        idx.title,
        idx.summary,
        idx.searchableText,
        redactedAsset.status !== "archived"
      );

      // Record immutable revision snapshot in Lineage DAG
      const revId = generateId("rev");
      revision = AssetRevisionSchema.parse({
        revId,
        assetId: redactedAsset.assetId,
        parentRevId: prevRev?.rev_id,
        version: redactedAsset.version,
        changeReason: opts.changeReason,
        diff: opts.diff ?? {},
        fullSnapshot: redactedAsset,
        predecessorEval: opts.predecessorEval ?? {},
        admissionReport: opts.admissionReport,
        createdAt: now
      });

      this.db
        .prepare(
          `INSERT INTO asset_revisions (
             rev_id, asset_id, parent_rev_id, version, change_reason,
             diff_json, full_snapshot_json, predecessor_eval_json, admission_report_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          revision.revId,
          revision.assetId,
          revision.parentRevId ?? null,
          revision.version,
          revision.changeReason,
          JSON.stringify(revision.diff),
          JSON.stringify(revision.fullSnapshot),
          JSON.stringify(revision.predecessorEval),
          JSON.stringify(revision.admissionReport ?? {}),
          revision.createdAt
        );

      // MAP-Elites Niche Bucket Eviction: strictly bounded within `niche_bucket`!
      if (
        redactedAsset.status === "active" ||
        redactedAsset.status === "proven" ||
        redactedAsset.status === "scripted_tool"
      ) {
        const nicheRows = plainRows<{
          asset_id: string;
          status: string;
          confidence: number;
          hit_count: number;
          pinned: number;
          updated_at: number;
        }>(
          this.db
            .prepare(
              `SELECT asset_id, status, confidence, hit_count, pinned, updated_at
               FROM assets
               WHERE project_id = ?
                 AND niche_bucket = ?
                 AND status IN ('active', 'proven', 'scripted_tool')`
            )
            .all(redactedAsset.projectId, redactedAsset.nicheBucket)
        );

        if (nicheRows.length > maxNiche) {
          const evictable = nicheRows
            .filter((r) => r.asset_id !== redactedAsset.assetId && !r.pinned)
            .sort((a, b) => {
              const utilA =
                (ASSET_STATUS_WEIGHT[a.status as AssetStatus] ?? 0.5) * 0.4 +
                a.confidence * 0.4 +
                Math.min(1, a.hit_count / 10) * 0.2;
              const utilB =
                (ASSET_STATUS_WEIGHT[b.status as AssetStatus] ?? 0.5) * 0.4 +
                b.confidence * 0.4 +
                Math.min(1, b.hit_count / 10) * 0.2;
              return utilA - utilB || a.updated_at - b.updated_at;
            });

          const excess = nicheRows.length - maxNiche;
          for (const victim of evictable.slice(0, excess)) {
            this.db
              .prepare("UPDATE assets SET status = 'archived', updated_at = ? WHERE asset_id = ?")
              .run(now, victim.asset_id);
            this.db.prepare("DELETE FROM assets_fts WHERE asset_id = ?").run(victim.asset_id);
            this.db.prepare("DELETE FROM assets_fts_tri WHERE asset_id = ?").run(victim.asset_id);
            evictedAssetIds.push(victim.asset_id);
          }
        }
      }
    });

    this.hotCache.invalidate(redactedAsset.projectId);
    return { asset: redactedAsset, revision, evictedAssetIds };
  }

  private syncAssetFtsInternal(
    assetId: string,
    projectId: string,
    assetType: string,
    title: string,
    summary: string,
    searchableText: string,
    includeInIndex: boolean
  ): void {
    this.db.prepare("DELETE FROM assets_fts WHERE asset_id = ?").run(assetId);
    this.db.prepare("DELETE FROM assets_fts_tri WHERE asset_id = ?").run(assetId);
    if (!includeInIndex) return;
    this.db
      .prepare(
        "INSERT INTO assets_fts (asset_id, project_id, asset_type, title, summary, searchable_text) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(assetId, projectId, assetType, title, summary, searchableText);
    this.db
      .prepare(
        "INSERT INTO assets_fts_tri (asset_id, project_id, asset_type, title, summary, searchable_text) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(assetId, projectId, assetType, title, summary, searchableText);
  }

  getAsset(assetId: string): DualLayerAsset | undefined {
    const row = plainRow<Parameters<typeof hydrateAssetRow>[0]>(
      this.db.prepare("SELECT * FROM assets WHERE asset_id = ?").get(assetId)
    );
    return row ? hydrateAssetRow(row) : undefined;
  }

  getAssetBySlug(projectId: string, slug: string, assetType?: AssetType): DualLayerAsset | undefined {
    const sql = assetType
      ? "SELECT * FROM assets WHERE project_id = ? AND slug = ? AND asset_type = ? LIMIT 1"
      : "SELECT * FROM assets WHERE project_id = ? AND slug = ? LIMIT 1";
    const row = plainRow<Parameters<typeof hydrateAssetRow>[0]>(
      assetType
        ? this.db.prepare(sql).get(projectId, slug, assetType)
        : this.db.prepare(sql).get(projectId, slug)
    );
    return row ? hydrateAssetRow(row) : undefined;
  }

  listAssets(filters: {
    projectId?: string;
    assetType?: AssetType;
    status?: AssetStatus;
    policyKey?: PolicyKey;
    includeMuted?: boolean;
    limit?: number;
  } = {}): DualLayerAsset[] {
    const clauses: string[] = ["1=1"];
    const args: Array<string | number> = [];

    if (filters.projectId) {
      clauses.push("project_id = ?");
      args.push(filters.projectId);
    }
    if (filters.assetType) {
      clauses.push("asset_type = ?");
      args.push(filters.assetType);
    }
    if (filters.status) {
      clauses.push("status = ?");
      args.push(filters.status);
    }
    if (filters.policyKey) {
      clauses.push("project_id = ?");
      clauses.push("policy_key_auth_context = ?");
      clauses.push("policy_key_tier_rank <= ?");
      args.push(
        filters.policyKey.projectId,
        filters.policyKey.authContext,
        SENSITIVITY_RANK[filters.policyKey.sensitivityTier]
      );
    }
    if (!filters.includeMuted) {
      clauses.push("muted = 0");
    }

    const limit = filters.limit ?? 200;
    args.push(limit);

    const rows = plainRows<Parameters<typeof hydrateAssetRow>[0]>(
      this.db
        .prepare(
          `SELECT * FROM assets WHERE ${clauses.join(" AND ")} ORDER BY pinned DESC, updated_at DESC LIMIT ?`
        )
        .all(...args)
    );
    const hydrated = rows.map(hydrateAssetRow);
    if (filters.policyKey) {
      const reqKey = filters.policyKey;
      return hydrated.filter((a) => assertPolicyKeyAllowed(a.policyKey, reqKey));
    }
    return hydrated;
  }

  searchAssets(params: HybridSearchParams): HybridSearchHit[] {
    return searchAssetsHybrid(this.db, params);
  }

  getRevisions(assetId: string): AssetRevision[] {
    const rows = plainRows<{
      rev_id: string;
      asset_id: string;
      parent_rev_id: string | null;
      version: number;
      change_reason: string;
      diff_json: string;
      full_snapshot_json: string;
      predecessor_eval_json: string;
      admission_report_json: string;
      created_at: number;
    }>(
      this.db
        .prepare("SELECT * FROM asset_revisions WHERE asset_id = ? ORDER BY version ASC")
        .all(assetId)
    );
    return rows.map((r) => {
      const adm = JSON.parse(r.admission_report_json) as Record<string, unknown>;
      return AssetRevisionSchema.parse({
        revId: r.rev_id,
        assetId: r.asset_id,
        parentRevId: r.parent_rev_id ?? undefined,
        version: r.version,
        changeReason: r.change_reason,
        diff: JSON.parse(r.diff_json),
        fullSnapshot: JSON.parse(r.full_snapshot_json),
        predecessorEval: JSON.parse(r.predecessor_eval_json),
        admissionReport: Object.keys(adm).length > 0 ? adm : undefined,
        createdAt: r.created_at
      });
    });
  }

  rollbackAsset(assetId: string, targetVersion: number): UpsertAssetResult {
    const current = this.getAsset(assetId);
    if (!current) {
      throw new Error(`Asset not found: ${assetId}`);
    }
    const targetRevRow = plainRow<{ full_snapshot_json: string }>(
      this.db
        .prepare("SELECT full_snapshot_json FROM asset_revisions WHERE asset_id = ? AND version = ?")
        .get(assetId, targetVersion)
    );
    if (!targetRevRow) {
      throw new Error(`Revision v${targetVersion} not found for asset ${assetId}`);
    }
    const snapshot = DualLayerAssetSchema.parse(JSON.parse(targetRevRow.full_snapshot_json));
    const nextVersion = current.version + 1;
    const restored: DualLayerAsset = {
      ...snapshot,
      version: nextVersion,
      updatedAt: Date.now()
    };
    return this.upsertAsset(restored, {
      changeReason: `rollback_to_v${targetVersion}`,
      diff: { rolledBackFrom: current.version, restoredFrom: targetVersion }
    });
  }

  setAssetPinned(assetId: string, pinned: boolean): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE assets SET pinned = ?, updated_at = ? WHERE asset_id = ?")
        .run(pinned ? 1 : 0, Date.now(), assetId);
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  setAssetMuted(assetId: string, muted: boolean): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE assets SET muted = ?, updated_at = ? WHERE asset_id = ?")
        .run(muted ? 1 : 0, Date.now(), assetId);
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  updateAssetStatus(
    assetId: string,
    status: AssetStatus,
    driftAnchorSnapshot?: Record<string, string>
  ): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    const now = Date.now();
    withTransaction(this.db, () => {
      if (driftAnchorSnapshot) {
        this.db
          .prepare(
            "UPDATE assets SET status = ?, drift_anchor_snapshot_json = ?, updated_at = ? WHERE asset_id = ?"
          )
          .run(status, JSON.stringify(driftAnchorSnapshot), now, assetId);
      } else {
        this.db
          .prepare("UPDATE assets SET status = ?, updated_at = ? WHERE asset_id = ?")
          .run(status, now, assetId);
      }
      if (status === "archived") {
        this.db.prepare("DELETE FROM assets_fts WHERE asset_id = ?").run(assetId);
        this.db.prepare("DELETE FROM assets_fts_tri WHERE asset_id = ?").run(assetId);
      } else if (asset.status === "archived") {
        const idx = extractSearchableText({ slug: asset.slug, portableCore: asset.portableCore });
        this.syncAssetFtsInternal(
          asset.assetId,
          asset.projectId,
          asset.assetType,
          idx.title,
          idx.summary,
          idx.searchableText,
          true
        );
      }
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  recordAssetHit(
    assetId: string,
    params: { succeeded: boolean; tokensSaved?: number; estimatedUsdPerToken?: number }
  ): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    const now = Date.now();
    const hitCount = asset.hitCount + 1;
    const successCount = asset.successCount + (params.succeeded ? 1 : 0);
    const failCount = asset.failCount + (params.succeeded ? 0 : 1);
    const roiTokensSaved = asset.roiTokensSaved + (params.tokensSaved ?? 0);
    const usdPerTok = params.estimatedUsdPerToken ?? 3 / 1_000_000;
    const breakEvenRatio =
      asset.roiCostUsd > 0 ? (roiTokensSaved * usdPerTok) / asset.roiCostUsd : successCount;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE assets
           SET hit_count = ?, success_count = ?, fail_count = ?,
               roi_tokens_saved = ?, break_even_ratio = ?, last_hit_at = ?, updated_at = ?
           WHERE asset_id = ?`
        )
        .run(
          hitCount,
          successCount,
          failCount,
          roiTokensSaved,
          breakEvenRatio,
          now,
          now,
          assetId
        );
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  countRecentMutations(projectId: string, windowMs = DAY_MS): number {
    const cutoff = Date.now() - windowMs;
    const row = plainRow<{ c: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM asset_revisions r
           JOIN assets a ON a.asset_id = r.asset_id
           WHERE a.project_id = ? AND r.created_at >= ?`
        )
        .get(projectId, cutoff)
    );
    return row?.c ?? 0;
  }

  /** Syncs `~/.rsion/projects/<hash>/` mirror OUTSIDE any SQLite transaction. */
  syncMirrorForProject(projectId: string): { mirrorDir: string; writtenFiles: number } | undefined {
    const project = this.getProject(projectId);
    if (!project) return undefined;
    const assets = this.listAssets({ projectId, includeMuted: true, limit: 1000 });
    const revMap = new Map<string, AssetRevision[]>();
    for (const a of assets) {
      if (a.assetType === "procedural_skill") {
        revMap.set(a.assetId, this.getRevisions(a.assetId));
      }
    }
    return syncProjectMirror({
      rsionHome: this.rsionHome,
      project,
      assets,
      revisionsByAssetId: revMap
    });
  }

  // ==================== INTERVENTIONS & STATS ====================

  recordIntervention(rec: InterventionRecord): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO interventions (
             intervention_id, episode_id, session_id, project_id, host_id,
             asset_id, asset_version, layer, directive_kind, injected_tokens,
             tokens_saved, followed_ratio, coverage_json, outcome_delta, ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          rec.interventionId,
          rec.episodeId,
          rec.sessionId,
          rec.projectId,
          rec.hostId,
          rec.assetId,
          rec.assetVersion,
          rec.layer,
          rec.directiveKind,
          rec.injectedTokens,
          rec.tokensSaved,
          rec.followedRatio ?? null,
          rec.coverageJson ?? null,
          rec.outcomeDelta ?? null,
          rec.ts
        );
    });
  }

  getStats(params: {
    projectId?: string;
    windowDays?: number;
    dailyCapUsd?: number;
    monthlyCapUsd?: number;
  } = {}): StatsResponse {
    const cutoff = Date.now() - (params.windowDays ?? 14) * DAY_MS;
    const projFilter = params.projectId ? " AND project_id = ?" : "";
    const projArgs = params.projectId ? [params.projectId] : [];

    const sessRow = plainRow<{ c: number }>(
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE started_at >= ?${projFilter}`)
        .get(cutoff, ...projArgs)
    );

    const blocksRow = plainRow<{ c: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM interventions
           WHERE ts >= ? AND directive_kind = 'PreActionGuard'${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const rescuesRow = plainRow<{ c: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM interventions
           WHERE ts >= ? AND directive_kind = 'PostFailureRescue'${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const xferRow = plainRow<{ c: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM (
             SELECT asset_id FROM interventions
             WHERE ts >= ?${projFilter}
             GROUP BY asset_id
             HAVING COUNT(DISTINCT host_id) >= 2
           )`
        )
        .get(cutoff, ...projArgs)
    );

    const tokensRow = plainRow<{ saved: number | null }>(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(tokens_saved), 0) AS saved FROM interventions
           WHERE ts >= ?${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const epSavedRow = plainRow<{ saved: number | null }>(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(saved_tokens), 0) AS saved FROM episodes
           WHERE created_at >= ?${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const spendRow = plainRow<{ total: number | null }>(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger
           WHERE ts >= ?${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const spendSnap = this.getSpendSnapshot();
    const tokensSaved = (tokensRow?.saved ?? 0) + (epSavedRow?.saved ?? 0);
    const cloudSpendUsd = spendRow?.total ?? 0;
    const savedUsdEst = tokensSaved * (3 / 1_000_000);
    const netTokenRoi =
      cloudSpendUsd > 0 ? Number((savedUsdEst / cloudSpendUsd).toFixed(2)) : tokensSaved > 0 ? 10 : 0;

    const statusCounts: Record<AssetStatus, number> = {
      candidate: 0,
      shadow: 0,
      active: 0,
      proven: 0,
      scripted_tool: 0,
      patching: 0,
      suspect: 0,
      archived: 0
    };
    const statusRows = plainRows<{ status: AssetStatus; c: number }>(
      this.db
        .prepare(
          `SELECT status, COUNT(*) AS c FROM assets WHERE 1=1${projFilter} GROUP BY status`
        )
        .all(...projArgs)
    );
    for (const r of statusRows) {
      if (r.status in statusCounts) {
        statusCounts[r.status] = r.c;
      }
    }

    return {
      totalSessions: sessRow?.c ?? 0,
      repeatPitfallBlocks: blocksRow?.c ?? 0,
      rescuesDelivered: rescuesRow?.c ?? 0,
      crossAgentTransfers: xferRow?.c ?? 0,
      tokensSaved,
      cloudSpendUsd,
      netTokenRoi,
      dailySpendUsd: spendSnap.todayUsd,
      monthlySpendUsd: spendSnap.monthUsd,
      dailyCapUsd: params.dailyCapUsd ?? 1.0,
      monthlyCapUsd: params.monthlyCapUsd ?? 15.0,
      assetsByStatus: statusCounts
    };
  }

  // ==================== COST LEDGER (implements CloudRouter budget interfaces) ====================

  recordCost(entry: CostLedgerEntry): void {
    const ledgerId = entry.ledgerId ?? generateId("cost");
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO cost_ledger (
             ledger_id, project_id, episode_id, tier, provider, model,
             operation, input_tokens, cached_input_tokens, output_tokens, cost_usd, ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ledgerId,
          entry.projectId,
          entry.episodeId ?? null,
          entry.tier,
          entry.provider,
          entry.model,
          entry.operation,
          entry.inputTokens,
          entry.cachedInputTokens,
          entry.outputTokens,
          entry.costUsd,
          entry.ts
        );
    });
  }

  getSpendSnapshot(): { todayUsd: number; monthUsd: number } {
    const now = Date.now();
    const todayRow = plainRow<{ s: number | null }>(
      this.db
        .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM cost_ledger WHERE ts >= ?")
        .get(now - DAY_MS)
    );
    const monthRow = plainRow<{ s: number | null }>(
      this.db
        .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM cost_ledger WHERE ts >= ?")
        .get(now - MONTH_MS)
    );
    return {
      todayUsd: todayRow?.s ?? 0,
      monthUsd: monthRow?.s ?? 0
    };
  }

  // ==================== PROXY DECORATION REPLAY LEDGER ====================

  upsertProxyDecorations(
    sessionId: string,
    entries: readonly { fingerprint: string; decoratedJson: string }[]
  ): number {
    if (entries.length === 0) return 0;
    const now = Date.now();
    return withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT INTO proxy_decorations (session_id, fingerprint, decorated_json, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, fingerprint) DO UPDATE SET
           decorated_json = excluded.decorated_json,
           created_at = excluded.created_at`
      );
      for (const e of entries) {
        stmt.run(sessionId, e.fingerprint, e.decoratedJson, now);
      }
      return entries.length;
    });
  }

  getProxyDecorations(sessionId: string, fingerprints: readonly string[]): Record<string, string> {
    if (fingerprints.length === 0) return {};
    const placeholders = fingerprints.map(() => "?").join(", ");
    const rows = plainRows<{ fingerprint: string; decorated_json: string }>(
      this.db
        .prepare(
          `SELECT fingerprint, decorated_json
           FROM proxy_decorations
           WHERE session_id = ? AND fingerprint IN (${placeholders})`
        )
        .all(sessionId, ...fingerprints)
    );
    const out: Record<string, string> = {};
    for (const r of rows) {
      out[r.fingerprint] = r.decorated_json;
    }
    return out;
  }

  pruneProxyDecorationsOlderThan(cutoffTs: number): number {
    let deleted = 0;
    withTransaction(this.db, () => {
      const res = this.db
        .prepare("DELETE FROM proxy_decorations WHERE created_at < ?")
        .run(cutoffTs);
      deleted = Number(res.changes ?? 0);
    });
    return deleted;
  }

  // ==================== OBSERVATION SNAPSHOTS ====================

  saveObservationSnapshot(params: {
    snapshotId?: string;
    projectId: string;
    sessionId: string;
    rawText: string;
  }): string {
    const snapshotId = params.snapshotId ?? generateId("snap");
    const safeText = redactText(params.rawText);
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO observation_snapshots (snapshot_id, project_id, session_id, raw_text_redacted, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(snapshotId, params.projectId, params.sessionId, safeText, Date.now());
    });
    return snapshotId;
  }

  getObservationSnapshot(snapshotId: string): string | undefined {
    const row = plainRow<{ raw_text_redacted: string }>(
      this.db
        .prepare("SELECT raw_text_redacted FROM observation_snapshots WHERE snapshot_id = ?")
        .get(snapshotId)
    );
    return row?.raw_text_redacted;
  }

  // ==================== REFLECTION JOBS QUEUE ====================

  enqueueReflectionJob(params: {
    episodeId: string;
    projectId: string;
    jobType?: ReflectionJobRecord["jobType"];
    maxAttempts?: number;
  }): ReflectionJobRecord {
    const jobId = generateId("job");
    const now = Date.now();
    const jobType = params.jobType ?? "consolidate_episode";
    const maxAttempts = params.maxAttempts ?? 3;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO reflection_jobs (
             job_id, episode_id, project_id, job_type, state,
             attempts, max_attempts, next_run_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`
        )
        .run(jobId, params.episodeId, params.projectId, jobType, maxAttempts, now, now, now);
    });
    return {
      jobId,
      episodeId: params.episodeId,
      projectId: params.projectId,
      jobType,
      state: "pending",
      attempts: 0,
      maxAttempts,
      nextRunAt: now,
      createdAt: now,
      updatedAt: now
    };
  }

  resetStaleRunningJobs(): number {
    let changes = 0;
    withTransaction(this.db, () => {
      const res = this.db
        .prepare("UPDATE reflection_jobs SET state = 'pending', updated_at = ? WHERE state = 'running'")
        .run(Date.now());
      changes = Number(res.changes ?? 0);
    });
    return changes;
  }

  claimNextReflectionJob(busyProjectIds: ReadonlySet<string>): ReflectionJobRecord | undefined {
    const now = Date.now();
    const busyList = [...busyProjectIds];
    return withTransaction(this.db, () => {
      const excludeClause =
        busyList.length > 0
          ? ` AND project_id NOT IN (${busyList.map(() => "?").join(", ")})`
          : "";
      const chosen = plainRow<{
        job_id: string;
        episode_id: string;
        project_id: string;
        job_type: string;
        state: string;
        attempts: number;
        max_attempts: number;
        next_run_at: number;
        last_error: string | null;
        created_at: number;
        updated_at: number;
      }>(
        this.db
          .prepare(
            `SELECT * FROM reflection_jobs
             WHERE state = 'pending' AND next_run_at <= ?${excludeClause}
             ORDER BY next_run_at ASC, created_at ASC
             LIMIT 1`
          )
          .get(now, ...busyList)
      );

      if (!chosen) return undefined;

      this.db
        .prepare(
          `UPDATE reflection_jobs
           SET state = 'running', attempts = attempts + 1, updated_at = ?
           WHERE job_id = ?`
        )
        .run(now, chosen.job_id);

      return {
        jobId: chosen.job_id,
        episodeId: chosen.episode_id,
        projectId: chosen.project_id,
        jobType: chosen.job_type as ReflectionJobRecord["jobType"],
        state: "running",
        attempts: chosen.attempts + 1,
        maxAttempts: chosen.max_attempts,
        nextRunAt: chosen.next_run_at,
        lastError: chosen.last_error ?? undefined,
        createdAt: chosen.created_at,
        updatedAt: now
      };
    });
  }

  completeReflectionJob(jobId: string): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE reflection_jobs SET state = 'done', updated_at = ? WHERE job_id = ?")
        .run(Date.now(), jobId);
    });
  }

  failReflectionJob(jobId: string, errorMessage: string, backoffMs = 5_000): void {
    const now = Date.now();
    withTransaction(this.db, () => {
      const row = plainRow<{ attempts: number; max_attempts: number }>(
        this.db.prepare("SELECT attempts, max_attempts FROM reflection_jobs WHERE job_id = ?").get(jobId)
      );
      if (!row) return;
      const isDead = row.attempts >= row.max_attempts;
      this.db
        .prepare(
          `UPDATE reflection_jobs
           SET state = ?, last_error = ?, next_run_at = ?, updated_at = ?
           WHERE job_id = ?`
        )
        .run(
          isDead ? "dead" : "pending",
          errorMessage.slice(0, 500),
          isDead ? now : now + backoffMs,
          now,
          jobId
        );
    });
  }

  getPendingJobCount(): number {
    const row = plainRow<{ c: number }>(
      this.db
        .prepare("SELECT COUNT(*) AS c FROM reflection_jobs WHERE state IN ('pending', 'running')")
        .get()
    );
    return row?.c ?? 0;
  }

  // ==================== META-RSI POLICIES ====================

  upsertMetaPolicy(policy: MetaPolicy): void {
    const validated = MetaPolicySchema.parse(policy);
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO meta_policies (
             policy_id, component, version, status, config_json,
             eval_summary_json, improver_gain, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(policy_id) DO UPDATE SET
             status = excluded.status,
             config_json = excluded.config_json,
             eval_summary_json = excluded.eval_summary_json,
             improver_gain = excluded.improver_gain`
        )
        .run(
          validated.policyId,
          validated.component,
          validated.version,
          validated.status,
          JSON.stringify(validated.config),
          JSON.stringify(validated.evalSummary),
          validated.improverGain,
          validated.createdAt
        );
    });
  }

  getActiveMetaPolicy(component: MetaPolicyComponent): MetaPolicy | undefined {
    const row = plainRow<{
      policy_id: string;
      component: string;
      version: number;
      status: string;
      config_json: string;
      eval_summary_json: string;
      improver_gain: number;
      created_at: number;
    }>(
      this.db
        .prepare(
          "SELECT * FROM meta_policies WHERE component = ? AND status = 'active' ORDER BY version DESC LIMIT 1"
        )
        .get(component)
    );
    if (!row) return undefined;
    return MetaPolicySchema.parse({
      policyId: row.policy_id,
      component: row.component,
      version: row.version,
      status: row.status,
      config: JSON.parse(row.config_json),
      evalSummary: JSON.parse(row.eval_summary_json),
      improverGain: row.improver_gain,
      createdAt: row.created_at
    });
  }
}
