import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ConsolidationResult, DriftSweepResult, PruneResult } from "@rsion/reflector";
import { generateId } from "@rsion/uhal";
import type {
  ConsolidationWorkerData,
  MainToWorkerMessage,
  WorkerToMainMessage
} from "./worker/protocol.js";

/**
 * Resolves the compiled JS worker entrypoint using `pathToFileURL` for Windows ESM safety.
 * Always targets compiled JS (`dist/worker/consolidation-worker.js`) so Node 24 never attempts
 * to load `.ts` source with NodeNext `.js` relative specifiers under Vitest.
 */
export function resolveConsolidationWorkerUrl(): URL {
  const hereDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(hereDir, "worker", "consolidation-worker.js"),
    path.resolve(hereDir, "..", "dist", "worker", "consolidation-worker.js")
  ];
  for (const absPath of candidates) {
    if (fs.existsSync(absPath)) {
      return pathToFileURL(absPath);
    }
  }
  throw new Error(
    `Compiled consolidation worker not found (checked: ${candidates.join(", ")}). Run \`pnpm --filter @rsion/daemon build\` first.`
  );
}

export interface WorkerHostCallbacks {
  onInvalidateProject: (projectId: string) => void;
  onJobError?: (info: { jobId: string; projectId: string; error: string }) => void;
  onWorkerError?: (err: Error) => void;
}

export class ConsolidationWorkerHost {
  private readonly data: ConsolidationWorkerData;
  private readonly callbacks: WorkerHostCallbacks;
  private readonly entryUrl: URL;
  private readonly pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private worker!: Worker;
  private readyPromise!: Promise<void>;
  private exitPromise!: Promise<void>;
  private shuttingDown = false;
  private restartCount = 0;
  private restartTimer?: ReturnType<typeof setTimeout>;

  constructor(data: ConsolidationWorkerData, callbacks: WorkerHostCallbacks) {
    this.data = data;
    this.callbacks = callbacks;
    this.entryUrl = resolveConsolidationWorkerUrl();
    this.spawnWorker();
  }

  private spawnWorker(): void {
    const worker = new Worker(this.entryUrl, {
      workerData: this.data,
      stdout: false,
      stderr: false
    });
    this.worker = worker;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Prevent unhandled rejection if caller never awaits before a crash restart
    this.readyPromise.catch(() => undefined);

    let resolveExit!: () => void;
    this.exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    worker.on("message", (msg: WorkerToMainMessage) => {
      switch (msg.type) {
        case "ready":
          this.restartCount = 0;
          resolveReady();
          break;
        case "invalidate_project":
          this.callbacks.onInvalidateProject(msg.projectId);
          break;
        case "job_error":
          this.callbacks.onJobError?.({
            jobId: msg.jobId,
            projectId: msg.projectId,
            error: msg.error
          });
          break;
        case "flush_done":
        case "drift_done":
        case "prune_done":
        case "sync_done":
        case "shutdown_done": {
          const entry = this.pending.get(msg.requestId);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(msg.requestId);
            entry.resolve(msg);
          }
          break;
        }
        default:
          break;
      }
    });

    worker.on("error", (err) => {
      this.callbacks.onWorkerError?.(err);
      rejectReady(err);
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
        this.pending.delete(id);
      }
    });

    worker.on("exit", (code) => {
      resolveExit();
      if (this.shuttingDown) return;

      const err = new Error(`Consolidation worker exited unexpectedly with code ${code}`);
      this.callbacks.onWorkerError?.(err);
      rejectReady(err);
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
        this.pending.delete(id);
      }

      // Auto-restart crashed worker with bounded exponential backoff so rsiond never dies
      const backoffMs = Math.min(10_000, 250 * Math.pow(2, Math.min(5, this.restartCount)));
      this.restartCount++;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (!this.shuttingDown) {
          this.spawnWorker();
        }
      }, backoffMs);
      this.restartTimer.unref?.();
    });
  }

  waitUntilReady(): Promise<void> {
    return this.readyPromise;
  }

  kick(): void {
    if (this.shuttingDown) return;
    try {
      this.worker.postMessage({ type: "kick" } satisfies MainToWorkerMessage);
    } catch {
      // ignore if restarting
    }
  }

  private request<TResp>(
    buildMsg: (requestId: string) => MainToWorkerMessage,
    timeoutMs = 30_000
  ): Promise<TResp> {
    if (this.shuttingDown) {
      return Promise.reject(new Error("Consolidation worker is shutting down"));
    }
    const requestId = generateId("wreq");
    return new Promise<TResp>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Consolidation worker request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer
      });
      this.worker.postMessage(buildMsg(requestId));
    });
  }

  async flush(
    filter: { projectId?: string; episodeId?: string; timeoutMs?: number } = {}
  ): Promise<{
    processed: number;
    results: ConsolidationResult[];
  }> {
    await this.readyPromise;
    const timeoutMs =
      filter.timeoutMs !== undefined && Number.isFinite(filter.timeoutMs) && filter.timeoutMs > 0
        ? filter.timeoutMs
        : 120_000;
    const resp = await this.request<Extract<WorkerToMainMessage, { type: "flush_done" }>>(
      (requestId) => ({
        type: "flush",
        requestId,
        projectId: filter.projectId,
        episodeId: filter.episodeId
      }),
      timeoutMs
    );
    return { processed: resp.processed, results: resp.results };
  }

  async pruneProject(projectId: string): Promise<PruneResult> {
    await this.readyPromise;
    const resp = await this.request<Extract<WorkerToMainMessage, { type: "prune_done" }>>(
      (requestId) => ({
        type: "prune_project",
        requestId,
        projectId
      }),
      30_000
    );
    return resp.result;
  }

  async checkDrift(
    projectId: string,
    currentAnchors: Record<string, string>
  ): Promise<DriftSweepResult> {
    await this.readyPromise;
    const resp = await this.request<Extract<WorkerToMainMessage, { type: "drift_done" }>>(
      (requestId) => ({
        type: "drift_check",
        requestId,
        projectId,
        currentAnchors
      }),
      10_000
    );
    return resp.result;
  }

  async syncProject(projectId: string): Promise<void> {
    if (this.shuttingDown) return;
    await this.readyPromise;
    await this.request<Extract<WorkerToMainMessage, { type: "sync_done" }>>(
      (requestId) => ({
        type: "sync_project",
        requestId,
        projectId
      }),
      10_000
    );
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const requestId = generateId("wreq");
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error("Worker shutdown timeout"));
        }, 5_000);
        timer.unref?.();
        this.pending.set(requestId, {
          resolve: () => resolve(),
          reject,
          timer
        });
        this.worker.postMessage({ type: "shutdown", requestId } satisfies MainToWorkerMessage);
      });
      // Wait for worker OS thread to exit so its SQLite handle is fully released on Windows!
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 2_000))
      ]);
    } catch {
      await this.worker.terminate();
    }
  }
}
