import { parentPort, workerData } from "node:worker_threads";
import { CloudRouter } from "@rsion/cloud-router";
import { WorkspaceProjector } from "@rsion/projector";
import {
  ConsolidationRunner,
  checkAndMarkDrift,
  pruneNegativeTransferAssets,
  type ConsolidationResult
} from "@rsion/reflector";
import { detectSecrets, redactText } from "@rsion/security";
import { RsionStore } from "@rsion/storage";
import type {
  ConsolidationWorkerData,
  MainToWorkerMessage,
  WorkerToMainMessage
} from "./protocol.js";

function post(msg: WorkerToMainMessage): void {
  parentPort?.postMessage(msg);
}

export function startConsolidationWorkerLoop(data: ConsolidationWorkerData): void {
  const store = RsionStore.open(data.dbPath, {
    role: "worker",
    busyTimeoutMs: 3000,
    rsionHome: data.rsionHome,
    runMigrations: false
  });
  store.resetStaleRunningJobs();

  const router = new CloudRouter({
    tier1: data.config.reflection.tier1,
    tier2: data.config.reflection.tier2,
    dailyUsdCap: data.config.budget.dailyUsdCap,
    monthlyUsdCap: data.config.budget.monthlyUsdCap,
    budgetProvider: store,
    costLedgerSink: store,
    redactionHook: {
      redact: (text) => redactText(text),
      detectSecrets: (text) => {
        const res = detectSecrets(text);
        return {
          hasSecrets: res.hasSecrets,
          categories: [...new Set(res.matches.map((m) => m.category))]
        };
      }
    },
    mockOptions: data.mockOptions
  });

  const runner = new ConsolidationRunner({
    store,
    router,
    config: data.config,
    syncMirror: true
  });
  const projector = new WorkspaceProjector(store);

  const maxConcurrency = Math.max(1, Math.min(2, data.maxConcurrency ?? 2));
  const pollIntervalMs = data.pollIntervalMs ?? 2000;
  const busyProjects = new Set<string>();
  const completedJobsByProject = new Map<string, number>();
  const inFlight = new Set<{
    projectId: string;
    episodeId: string;
    promise: Promise<ConsolidationResult | undefined>;
  }>();
  let shuttingDown = false;
  let draining = false;

  const processOneJob = async (
    job: NonNullable<ReturnType<RsionStore["claimNextReflectionJob"]>>
  ): Promise<ConsolidationResult | undefined> => {
    try {
      const result = await runner.consolidateEpisode(job.episodeId);
      store.completeReflectionJob(job.jobId);

      const completedCount = (completedJobsByProject.get(job.projectId) ?? 0) + 1;
      completedJobsByProject.set(job.projectId, completedCount);

      let shouldInvalidate = result.needsProjectInvalidation;
      let prunedIds: string[] | undefined;
      if (completedCount % 3 === 0) {
        try {
          const pruneRes = pruneNegativeTransferAssets(store, job.projectId);
          if (pruneRes.demotedIds.length > 0 || pruneRes.archivedIds.length > 0) {
            prunedIds = [...pruneRes.demotedIds, ...pruneRes.archivedIds];
            try {
              store.syncMirrorForProject(job.projectId);
            } catch {
              // Best-effort mirror sync after periodic negative-transfer pruning
            }
            shouldInvalidate = true;
          }
        } catch {
          // Periodic pruning failure must not fail completed consolidation job
        }
      }

      // Sync L2 workspace projection strictly OUTSIDE any SQLite transaction
      if (shouldInvalidate) {
        try {
          projector.syncProject(job.projectId);
        } catch {
          // Projection failure must not abort asset persistence or invalidation
        }
        post({ type: "invalidate_project", projectId: job.projectId });
      }

      const finalResult: ConsolidationResult = prunedIds
        ? {
            ...result,
            prunedAssetIds: [...(result.prunedAssetIds ?? []), ...prunedIds],
            needsProjectInvalidation: true
          }
        : result;

      post({
        type: "job_completed",
        jobId: job.jobId,
        projectId: job.projectId,
        episodeId: job.episodeId,
        result: finalResult
      });
      return finalResult;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const backoffMs = job.attempts === 1 ? 5_000 : job.attempts === 2 ? 30_000 : 120_000;
      store.failReflectionJob(job.jobId, msg, backoffMs);
      post({ type: "job_error", jobId: job.jobId, projectId: job.projectId, error: msg });
      return undefined;
    }
  };

  const pumpQueue = (): void => {
    if (shuttingDown || draining) return;
    while (inFlight.size < maxConcurrency) {
      const job = store.claimNextReflectionJob(busyProjects);
      if (!job) break;
      busyProjects.add(job.projectId);
      const entry: {
        projectId: string;
        episodeId: string;
        promise: Promise<ConsolidationResult | undefined>;
      } = {
        projectId: job.projectId,
        episodeId: job.episodeId,
        promise: Promise.resolve(undefined)
      };
      entry.promise = processOneJob(job).finally(() => {
        busyProjects.delete(job.projectId);
        inFlight.delete(entry);
        if (!shuttingDown && !draining) {
          pumpQueue();
        }
      });
      inFlight.add(entry);
    }
  };

  const drainAllMatching = async (filter: {
    projectId?: string;
    episodeId?: string;
  }): Promise<ConsolidationResult[]> => {
    draining = true;
    const results: ConsolidationResult[] = [];
    const deferredProjects = new Set<string>();
    const deferredJobs: string[] = [];

    try {
      // Wait for any already-running background jobs to complete first and collect matching results
      while (inFlight.size > 0) {
        const snapshot = [...inFlight];
        const settled = await Promise.allSettled(snapshot.map((t) => t.promise));
        for (let i = 0; i < snapshot.length; i++) {
          const t = snapshot[i]!;
          const s = settled[i]!;
          const matchesProject = !filter.projectId || t.projectId === filter.projectId;
          const matchesEpisode = !filter.episodeId || t.episodeId === filter.episodeId;
          if (matchesProject && matchesEpisode && s.status === "fulfilled" && s.value) {
            results.push(s.value);
          }
        }
      }

      for (let guard = 0; guard < 100; guard++) {
        if (shuttingDown) break;
        const job = store.claimNextReflectionJob(deferredProjects);
        if (!job) break;
        if (filter.projectId && job.projectId !== filter.projectId) {
          deferredProjects.add(job.projectId);
          deferredJobs.push(job.jobId);
          continue;
        }
        if (filter.episodeId && job.episodeId !== filter.episodeId) {
          deferredJobs.push(job.jobId);
          continue;
        }
        busyProjects.add(job.projectId);
        try {
          const res = await processOneJob(job);
          if (res) results.push(res);
        } finally {
          busyProjects.delete(job.projectId);
        }
      }
    } finally {
      for (const jid of deferredJobs) {
        store.db
          .prepare(
            "UPDATE reflection_jobs SET state = 'pending', attempts = MAX(0, attempts - 1), updated_at = ? WHERE job_id = ?"
          )
          .run(Date.now(), jid);
      }
      draining = false;
      if (!shuttingDown) {
        pumpQueue();
      }
    }
    return results;
  };

  const pollTimer = setInterval(() => {
    pumpQueue();
  }, pollIntervalMs);
  pollTimer.unref?.();

  parentPort?.on("message", (msg: MainToWorkerMessage) => {
    void (async () => {
      switch (msg.type) {
        case "kick":
          pumpQueue();
          break;
        case "flush": {
          const results = await drainAllMatching({
            projectId: msg.projectId,
            episodeId: msg.episodeId
          });
          post({
            type: "flush_done",
            requestId: msg.requestId,
            processed: results.length,
            results
          });
          break;
        }
        case "drift_check": {
          const result = checkAndMarkDrift(store, msg.projectId, msg.currentAnchors);
          if (result.markedSuspectIds.length > 0) {
            try {
              store.syncMirrorForProject(msg.projectId);
              projector.syncProject(msg.projectId);
            } catch {
              // best-effort sync
            }
            post({ type: "invalidate_project", projectId: msg.projectId });
          }
          post({ type: "drift_done", requestId: msg.requestId, result });
          break;
        }
        case "sync_project": {
          try {
            store.syncMirrorForProject(msg.projectId);
            projector.syncProject(msg.projectId);
          } catch {
            // best-effort mirror & workspace projection sync
          }
          post({ type: "sync_done", requestId: msg.requestId, projectId: msg.projectId });
          break;
        }
        case "prune_project": {
          const result = pruneNegativeTransferAssets(store, msg.projectId);
          if (result.demotedIds.length > 0 || result.archivedIds.length > 0) {
            try {
              store.syncMirrorForProject(msg.projectId);
              projector.syncProject(msg.projectId);
            } catch {
              // best-effort mirror & workspace projection sync
            }
            post({ type: "invalidate_project", projectId: msg.projectId });
          }
          post({ type: "prune_done", requestId: msg.requestId, result });
          break;
        }
        case "shutdown": {
          shuttingDown = true;
          clearInterval(pollTimer);
          while (inFlight.size > 0) {
            await Promise.allSettled([...inFlight].map((t) => t.promise));
          }
          store.close();
          post({ type: "shutdown_done", requestId: msg.requestId });
          parentPort?.close();
          break;
        }
      }
    })();
  });

  post({ type: "ready" });
  pumpQueue();
}

// Auto-start when spawned as a Node worker_threads Worker
if (parentPort && workerData) {
  startConsolidationWorkerLoop(workerData as ConsolidationWorkerData);
}
