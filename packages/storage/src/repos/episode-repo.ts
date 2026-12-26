import type { DatabaseSync } from "node:sqlite";
import { redactObject } from "@rsion/security";
import {
  CanonicalEventSchema,
  PolicyKeySchema,
  SubstrateCapabilityProfileSchema,
  computePolicyKeyHash,
  computeProjectHash,
  generateId,
  type CanonicalEvent,
  type ExternalOutcomeEvent,
  type OutcomeStatus,
  type PolicyKey,
  type ProjectScope,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import { plainRow, plainRows, withTransaction } from "../db.js";
import type { EpisodeRecord, SessionRecord } from "./types.js";

export class EpisodeRepo {
  constructor(private readonly db: DatabaseSync) {}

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
             drift_anchors_json, projection_enabled, paused, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)`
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
    backboneModel?: string;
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
        backboneModel: existingSession.backboneModel ?? params.backboneModel,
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
      ...(params.backboneModel ? { backboneModel: params.backboneModel } : {}),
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

  updateSessionBackboneModel(sessionId: string, episodeId: string, backboneModel: string): void {
    const trimmed = backboneModel.trim();
    if (!trimmed) return;
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE sessions
           SET backbone_model = COALESCE(backbone_model, ?)
           WHERE session_id = ?`
        )
        .run(trimmed, sessionId);
      this.db
        .prepare(
          `UPDATE episodes
           SET backbone_model = COALESCE(backbone_model, ?)
           WHERE episode_id = ?`
        )
        .run(trimmed, episodeId);
    });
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

  /** Appends canonical events atomically after MANDATORY `@rsion/security` redaction. */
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
        // Mandatory redaction before any SQLite persistence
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

  recordExternalOutcome(
    projectId: string,
    episodeId: string,
    outcome: ExternalOutcomeEvent,
    opts: { updateEpisode?: boolean } = {}
  ): string {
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
      if (opts.updateEpisode !== false) {
        this.db
          .prepare(
            `UPDATE episodes
             SET outcome_status = ?, outcome_confidence = ?
             WHERE episode_id = ?`
          )
          .run(outcome.outcome, outcome.confidence, episodeId);
      }
    });
    return outcomeId;
  }

  setEpisodeOutcome(episodeId: string, outcome: OutcomeStatus, confidence: number): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE episodes
           SET outcome_status = ?, outcome_confidence = ?
           WHERE episode_id = ?`
        )
        .run(outcome, confidence, episodeId);
    });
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

  recordWorkflowFingerprint(projectId: string, fingerprint: string, episodeId: string): number {
    const cleanFp = fingerprint.trim().slice(0, 160);
    if (!cleanFp) return 1;
    const now = Date.now();
    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO workflow_fingerprints (
             project_id, fingerprint, hit_count, first_episode_id, last_episode_id, updated_at
           ) VALUES (?, ?, 1, ?, ?, ?)
           ON CONFLICT(project_id, fingerprint) DO UPDATE SET
             hit_count = workflow_fingerprints.hit_count + 1,
             last_episode_id = excluded.last_episode_id,
             updated_at = excluded.updated_at`
        )
        .run(projectId, cleanFp, episodeId, episodeId, now);
      const row = plainRow<{ hit_count: number }>(
        this.db
          .prepare(
            "SELECT hit_count FROM workflow_fingerprints WHERE project_id = ? AND fingerprint = ?"
          )
          .get(projectId, cleanFp)
      );
      return Number(row?.hit_count ?? 1);
    });
  }

  getWorkflowFingerprintCount(projectId: string, fingerprint: string): number {
    const cleanFp = fingerprint.trim().slice(0, 160);
    if (!cleanFp) return 0;
    const row = plainRow<{ hit_count: number }>(
      this.db
        .prepare(
          "SELECT hit_count FROM workflow_fingerprints WHERE project_id = ? AND fingerprint = ?"
        )
        .get(projectId, cleanFp)
    );
    return Number(row?.hit_count ?? 0);
  }

  recordFileCochanges(projectId: string, files: readonly string[], weightDelta = 1): void {
    const normalized = [
      ...new Set(
        files
          .map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "").toLowerCase())
          .filter((f) => f.length >= 3 && f.length <= 180)
      )
    ]
      .sort()
      .slice(0, 16);
    if (normalized.length < 2) return;
    const delta = Math.max(1, Math.floor(weightDelta));
    const now = Date.now();
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT INTO file_cochanges (project_id, file_a, file_b, weight, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, file_a, file_b) DO UPDATE SET
           weight = file_cochanges.weight + excluded.weight,
           updated_at = excluded.updated_at`
      );
      for (let i = 0; i < normalized.length; i++) {
        for (let j = i + 1; j < normalized.length; j++) {
          stmt.run(projectId, normalized[i]!, normalized[j]!, delta, now);
        }
      }
    });
  }

  getCochangeNeighbors(
    projectId: string,
    files: readonly string[],
    limit = 15
  ): Array<{ file: string; weight: number }> {
    const seeds = new Set(
      files
        .map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "").toLowerCase())
        .filter((f) => f.length >= 3)
    );
    if (seeds.size === 0) return [];
    const seedList = [...seeds].slice(0, 16);
    const baseSeeds = new Set(seedList.map((s) => s.split("/").pop() ?? s));
    const allTerms = [...new Set([...seedList, ...baseSeeds])];
    const placeholders = allTerms.map(() => "?").join(", ");
    const rows = plainRows<{ file_a: string; file_b: string; weight: number }>(
      this.db
        .prepare(
          `SELECT file_a, file_b, weight
           FROM file_cochanges
           WHERE project_id = ?
             AND (file_a IN (${placeholders}) OR file_b IN (${placeholders}))
           ORDER BY weight DESC
           LIMIT ?`
        )
        .all(projectId, ...allTerms, ...allTerms, Math.max(10, limit * 4))
    );
    const neighborWeights = new Map<string, number>();
    for (const r of rows) {
      const aHit = seeds.has(r.file_a) || baseSeeds.has(r.file_a.split("/").pop() ?? r.file_a);
      const bHit = seeds.has(r.file_b) || baseSeeds.has(r.file_b.split("/").pop() ?? r.file_b);
      if (aHit && !bHit) {
        neighborWeights.set(r.file_b, Math.max(neighborWeights.get(r.file_b) ?? 0, Number(r.weight)));
      } else if (bHit && !aHit) {
        neighborWeights.set(r.file_a, Math.max(neighborWeights.get(r.file_a) ?? 0, Number(r.weight)));
      }
    }
    return [...neighborWeights.entries()]
      .map(([file, weight]) => ({ file, weight }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);
  }

  countCompletedEpisodes(projectId: string): number {
    const row = plainRow<{ c: number }>(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM episodes
           WHERE project_id = ?
             AND closed_at IS NOT NULL
             AND reflection_state IN ('completed', 'completed_local_only', 'skipped_low_friction')`
        )
        .get(projectId)
    );
    return Number(row?.c ?? 0);
  }
}
