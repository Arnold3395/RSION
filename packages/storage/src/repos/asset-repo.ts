import type { DatabaseSync } from "node:sqlite";
import { assertPolicyKeyAllowed, redactObject } from "@rsion/security";
import {
  ASSET_STATUS_WEIGHT,
  AssetRevisionSchema,
  DualLayerAssetSchema,
  SENSITIVITY_RANK,
  computePolicyKeyHash,
  extractSearchableText,
  generateId,
  type AssetRevision,
  type AssetStatus,
  type AssetType,
  type CoverageStepRecord,
  type DualLayerAsset,
  type PolicyKey
} from "@rsion/uhal";
import { plainRow, plainRows, withTransaction } from "../db.js";
import {
  hydrateAssetRow,
  searchAssetsHybrid,
  type HybridSearchHit,
  type HybridSearchParams,
  type RawAssetJoinRow
} from "../fts.js";
import type { ProjectHotIndexCache } from "../hot-cache.js";
import { syncProjectMirror } from "../mirror.js";
import { bumpProjectRevisionTx, type ProjectRepo } from "./project-repo.js";
import type { UpsertAssetOptions, UpsertAssetResult } from "./types.js";

const DAY_MS = 86_400_000;

export class AssetRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly hotCache: ProjectHotIndexCache,
    private readonly projects: ProjectRepo,
    private readonly rsionHome?: string
  ) {}

  upsertAsset(rawAsset: DualLayerAsset, opts: UpsertAssetOptions): UpsertAssetResult {
    // Write-boundary Zod validation + defense-in-depth redaction before persistence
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
             hit_count, success_count, fail_count, negative_transfer_count, break_even_ratio,
             roi_tokens_saved, roi_cost_usd, pinned, muted,
             drift_anchor_snapshot_json, created_at, updated_at, last_hit_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?,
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
             negative_transfer_count = excluded.negative_transfer_count,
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
          redactedAsset.negativeTransferCount,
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

      bumpProjectRevisionTx(this.db, redactedAsset.projectId);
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
    const row = plainRow<RawAssetJoinRow>(
      this.db.prepare("SELECT * FROM assets WHERE asset_id = ?").get(assetId)
    );
    return row ? hydrateAssetRow(row) : undefined;
  }

  getAssetBySlug(projectId: string, slug: string, assetType?: AssetType): DualLayerAsset | undefined {
    const queryOne = (candidateSlug: string) => {
      const sql = assetType
        ? "SELECT * FROM assets WHERE project_id = ? AND slug = ? AND asset_type = ? LIMIT 1"
        : "SELECT * FROM assets WHERE project_id = ? AND slug = ? LIMIT 1";
      return plainRow<RawAssetJoinRow>(
        assetType
          ? this.db.prepare(sql).get(projectId, candidateSlug, assetType)
          : this.db.prepare(sql).get(projectId, candidateSlug)
      );
    };
    let row = queryOne(slug);
    if (!row && /^rsion-/i.test(slug)) {
      const normalized = slug.replace(/^rsion-/i, "");
      if (normalized.length > 0) {
        row = queryOne(normalized);
      }
    }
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

    const rows = plainRows<RawAssetJoinRow>(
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
      bumpProjectRevisionTx(this.db, asset.projectId);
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
      bumpProjectRevisionTx(this.db, asset.projectId);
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
      bumpProjectRevisionTx(this.db, asset.projectId);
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
      bumpProjectRevisionTx(this.db, asset.projectId);
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  recordAssetNegativeTransfer(assetId: string): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    const now = Date.now();
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE assets
           SET negative_transfer_count = negative_transfer_count + 1, updated_at = ?
           WHERE asset_id = ?`
        )
        .run(now, assetId);
      bumpProjectRevisionTx(this.db, asset.projectId);
    });
    this.hotCache.invalidate(asset.projectId);
    return this.getAsset(assetId);
  }

  recordSkillCoverageRun(
    assetId: string,
    coverageSteps: readonly CoverageStepRecord[]
  ): DualLayerAsset | undefined {
    const asset = this.getAsset(assetId);
    if (!asset || asset.portableCore.kind !== "procedural_skill" || coverageSteps.length === 0) {
      return asset;
    }
    const core = asset.portableCore;
    const nextStepMetrics: Record<string, { followed: number; skipped: number; failed: number }> = {
      ...core.coverageStats.stepMetrics
    };
    for (const step of coverageSteps) {
      const prev = nextStepMetrics[step.stepId] ?? { followed: 0, skipped: 0, failed: 0 };
      const updated = { ...prev };
      updated[step.state] += 1;
      nextStepMetrics[step.stepId] = updated;
    }
    const nextCore = {
      ...core,
      coverageStats: {
        totalRuns: core.coverageStats.totalRuns + 1,
        stepMetrics: nextStepMetrics
      }
    };
    const now = Date.now();
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE assets SET portable_core_json = ?, updated_at = ? WHERE asset_id = ?")
        .run(JSON.stringify(nextCore), now, assetId);
      bumpProjectRevisionTx(this.db, asset.projectId);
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
    const project = this.projects.getProject(projectId);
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
}
