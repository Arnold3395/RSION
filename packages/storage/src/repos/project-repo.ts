import type { DatabaseSync } from "node:sqlite";
import { computeProjectHash, type ProjectScope } from "@rsion/uhal";
import { plainRow, plainRows, withTransaction } from "../db.js";
import type { ProjectHotIndexCache } from "../hot-cache.js";
import { purgeProjectMirror, type ProjectMirrorRecord } from "../mirror.js";
import type { ProjectBaselineRecord } from "./types.js";

interface RawProjectRow {
  project_id: string;
  project_hash: string;
  resolver_type: string;
  workspace_root: string | null;
  sub_scope: string | null;
  drift_anchors_json: string;
  projection_enabled: number;
  paused: number;
  revision?: number;
  created_at: number;
  updated_at: number;
}

interface RawBaselineRow {
  project_id: string;
  niche_bucket: string;
  sample_count: number;
  avg_tool_calls: number;
  avg_raw_tokens: number;
  fail_rate: number;
  updated_at: number;
}

function hydrateProjectRow(row: RawProjectRow): ProjectMirrorRecord {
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

/**
 * Increments `projects.revision` inside an ALREADY-OPEN SQLite transaction.
 * Never starts a nested transaction so callers inside `withTransaction(...)` never deadlock.
 */
export function bumpProjectRevisionTx(db: DatabaseSync, projectId: string): number {
  const now = Date.now();
  const res = db
    .prepare("UPDATE projects SET revision = revision + 1, updated_at = ? WHERE project_id = ?")
    .run(now, projectId);
  if (Number(res.changes ?? 0) === 0) return 0;
  const row = plainRow<{ revision: number }>(
    db.prepare("SELECT revision FROM projects WHERE project_id = ?").get(projectId)
  );
  return Number(row?.revision ?? 0);
}

export class ProjectRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly hotCache: ProjectHotIndexCache,
    private readonly rsionHome?: string
  ) {}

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
             drift_anchors_json, projection_enabled, paused, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             resolver_type = excluded.resolver_type,
             workspace_root = COALESCE(excluded.workspace_root, projects.workspace_root),
             sub_scope = COALESCE(excluded.sub_scope, projects.sub_scope),
             drift_anchors_json = excluded.drift_anchors_json,
             projection_enabled = COALESCE(?, projects.projection_enabled),
             paused = COALESCE(?, projects.paused),
             revision = projects.revision + 1,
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

    if (existing) {
      this.hotCache.invalidate(scope.projectId);
    }
    return this.getProject(scope.projectId)!;
  }

  getProject(projectId: string): ProjectMirrorRecord | undefined {
    const row = plainRow<RawProjectRow>(
      this.db.prepare("SELECT * FROM projects WHERE project_id = ?").get(projectId)
    );
    return row ? hydrateProjectRow(row) : undefined;
  }

  listProjects(limit = 100): ProjectMirrorRecord[] {
    const rows = plainRows<RawProjectRow>(
      this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC LIMIT ?").all(limit)
    );
    return rows.map(hydrateProjectRow);
  }

  setProjectPaused(projectId: string, paused: boolean): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE projects SET paused = ?, updated_at = ? WHERE project_id = ?")
        .run(paused ? 1 : 0, Date.now(), projectId);
      bumpProjectRevisionTx(this.db, projectId);
    });
    this.hotCache.invalidate(projectId);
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

  getProjectRevision(projectId: string): number {
    const row = plainRow<{ revision: number }>(
      this.db.prepare("SELECT revision FROM projects WHERE project_id = ?").get(projectId)
    );
    return Number(row?.revision ?? 0);
  }

  bumpProjectRevision(projectId: string): number {
    const rev = withTransaction(this.db, () => bumpProjectRevisionTx(this.db, projectId));
    this.hotCache.invalidate(projectId);
    return rev;
  }

  getProjectBaseline(projectId: string, nicheBucket: string): ProjectBaselineRecord | undefined {
    const row = plainRow<RawBaselineRow>(
      this.db
        .prepare("SELECT * FROM project_baselines WHERE project_id = ? AND niche_bucket = ?")
        .get(projectId, nicheBucket)
    );
    if (!row) return undefined;
    return {
      projectId: row.project_id,
      nicheBucket: row.niche_bucket,
      sampleCount: Number(row.sample_count),
      avgToolCalls: Number(row.avg_tool_calls),
      avgRawTokens: Number(row.avg_raw_tokens),
      failRate: Number(row.fail_rate),
      updatedAt: Number(row.updated_at)
    };
  }

  updateProjectBaseline(params: {
    projectId: string;
    nicheBucket: string;
    toolCalls: number;
    rawTokens: number;
    failed: boolean;
  }): ProjectBaselineRecord {
    const now = Date.now();
    const failVal = params.failed ? 1 : 0;

    return withTransaction(this.db, () => {
      const existing = this.getProjectBaseline(params.projectId, params.nicheBucket);
      const prevCount = existing?.sampleCount ?? 0;
      const weight = Math.min(prevCount, 20);
      const nextCount = prevCount + 1;
      const avgToolCalls =
        prevCount === 0
          ? params.toolCalls
          : (existing!.avgToolCalls * weight + params.toolCalls) / (weight + 1);
      const avgRawTokens =
        prevCount === 0
          ? params.rawTokens
          : (existing!.avgRawTokens * weight + params.rawTokens) / (weight + 1);
      const failRate =
        prevCount === 0 ? failVal : (existing!.failRate * weight + failVal) / (weight + 1);

      this.db
        .prepare(
          `INSERT INTO project_baselines (
             project_id, niche_bucket, sample_count, avg_tool_calls, avg_raw_tokens, fail_rate, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, niche_bucket) DO UPDATE SET
             sample_count = excluded.sample_count,
             avg_tool_calls = excluded.avg_tool_calls,
             avg_raw_tokens = excluded.avg_raw_tokens,
             fail_rate = excluded.fail_rate,
             updated_at = excluded.updated_at`
        )
        .run(
          params.projectId,
          params.nicheBucket,
          nextCount,
          avgToolCalls,
          avgRawTokens,
          failRate,
          now
        );

      return {
        projectId: params.projectId,
        nicheBucket: params.nicheBucket,
        sampleCount: nextCount,
        avgToolCalls,
        avgRawTokens,
        failRate,
        updatedAt: now
      };
    });
  }
}
