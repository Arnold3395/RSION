import type { MockCloudProviderOptions } from "@rsion/cloud-router";
import type { ConsolidationResult, DriftSweepResult, PruneResult } from "@rsion/reflector";
import type { RsionConfig } from "@rsion/uhal";

export interface ConsolidationWorkerData {
  readonly dbPath: string;
  readonly rsionHome?: string;
  readonly config: RsionConfig;
  readonly pollIntervalMs?: number;
  readonly maxConcurrency?: number;
  readonly mockOptions?: Pick<
    MockCloudProviderOptions,
    "forceOutput" | "forceConstitutionViolation" | "forceSecretLeak" | "simulatedCostUsd" | "simulatedDelayMs"
  >;
}

export type MainToWorkerMessage =
  | { type: "kick" }
  | { type: "flush"; requestId: string; projectId?: string; episodeId?: string }
  | {
      type: "drift_check";
      requestId: string;
      projectId: string;
      currentAnchors: Record<string, string>;
    }
  | { type: "sync_project"; requestId: string; projectId: string }
  | { type: "prune_project"; requestId: string; projectId: string }
  | { type: "shutdown"; requestId: string };

export type WorkerToMainMessage =
  | { type: "ready" }
  | { type: "invalidate_project"; projectId: string }
  | { type: "job_completed"; jobId: string; projectId: string; episodeId: string; result: ConsolidationResult }
  | { type: "job_error"; jobId: string; projectId: string; error: string }
  | { type: "flush_done"; requestId: string; processed: number; results: ConsolidationResult[] }
  | { type: "drift_done"; requestId: string; result: DriftSweepResult }
  | { type: "prune_done"; requestId: string; result: PruneResult }
  | { type: "sync_done"; requestId: string; projectId: string }
  | { type: "shutdown_done"; requestId: string };
