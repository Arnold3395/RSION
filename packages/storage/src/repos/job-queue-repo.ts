import type { DatabaseSync } from "node:sqlite";
import {
  MetaPolicySchema,
  generateId,
  type MetaPolicy,
  type MetaPolicyComponent
} from "@rsion/uhal";
import { plainRow, withTransaction } from "../db.js";
import type { ReflectionJobRecord } from "./types.js";

export class JobQueueRepo {
  constructor(private readonly db: DatabaseSync) {}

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
