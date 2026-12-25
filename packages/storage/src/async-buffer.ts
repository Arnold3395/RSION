import { redactObject, redactText } from "@rsion/security";
import { generateId, type CanonicalEvent } from "@rsion/uhal";
import { isSqliteBusyError, plainRow, withTransaction } from "./db.js";
import type { InterventionRecord, RsionStore } from "./repositories.js";

export type BufferedWriteOp =
  | {
      kind: "events";
      episodeId: string;
      projectId: string;
      events: CanonicalEvent[];
      workspaceRoot?: string;
    }
  | {
      kind: "session_l0";
      sessionId: string;
      text: string;
      hash: string;
      assetIds: string[];
      tokens: number;
    }
  | {
      kind: "intervention";
      record: InterventionRecord;
    }
  | {
      kind: "intervention_coverage";
      interventionId: string;
      followedRatio?: number;
      coverageJson: string;
    }
  | {
      kind: "observation_snapshot";
      snapshotId: string;
      projectId: string;
      sessionId: string;
      rawTextRedacted: string;
    }
  | {
      kind: "proxy_decorations";
      sessionId: string;
      entries: Array<{ fingerprint: string; decoratedJson: string }>;
    };

export interface AsyncWriteBufferOptions {
  flushIntervalMs?: number;
  batchTriggerSize?: number;
  chunkSize?: number;
  busyRetryDelayMs?: number;
  maxQueueSize?: number;
}

export interface AsyncWriteBufferStats {
  readonly queued: number;
  readonly flushedOps: number;
  readonly busyRetries: number;
  readonly dropped: number;
}

/**
 * Main-thread non-blocking write buffer for `rsiond` (TECH_SPEC §3.1 / §10.3 / #7).
 * - Redacts payloads synchronously on enqueue (<1ms), returns immediately without SQLite I/O.
 * - Flushes in tiny chunks (<= 25 ops per `BEGIN IMMEDIATE` transaction) using `fastpath` connection
 *   (`busy_timeout <= 20ms`).
 * - On `SQLITE_BUSY`, retains the chunk at the head of the queue and retries on the next timer tick
 *   (zero surfaced errors, zero dropped writes, zero event-loop stall).
 */
export class AsyncWriteBuffer {
  private readonly store: RsionStore;
  private readonly queue: BufferedWriteOp[] = [];
  private readonly flushIntervalMs: number;
  private readonly batchTriggerSize: number;
  private readonly chunkSize: number;
  private readonly busyRetryDelayMs: number;
  private readonly maxQueueSize: number;

  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private flushing = false;
  private flushedOps = 0;
  private busyRetries = 0;
  private dropped = 0;

  constructor(store: RsionStore, options: AsyncWriteBufferOptions = {}) {
    this.store = store;
    this.flushIntervalMs = options.flushIntervalMs ?? 50;
    this.batchTriggerSize = options.batchTriggerSize ?? 50;
    this.chunkSize = Math.min(25, Math.max(1, options.chunkSize ?? 25));
    this.busyRetryDelayMs = options.busyRetryDelayMs ?? 25;
    this.maxQueueSize = options.maxQueueSize ?? 10_000;
  }

  enqueue(op: BufferedWriteOp): boolean {
    if (this.stopped) return false;
    if (this.queue.length >= this.maxQueueSize) {
      this.dropped++;
      return false;
    }

    // Synchronous redaction at enqueue boundary
    const sanitized = this.sanitizeOp(op);
    this.queue.push(sanitized);

    if (this.queue.length >= this.batchTriggerSize) {
      this.schedule(0);
    } else if (!this.timer) {
      this.schedule(this.flushIntervalMs);
    }
    return true;
  }

  private sanitizeOp(op: BufferedWriteOp): BufferedWriteOp {
    if (op.kind === "events") {
      return {
        ...op,
        events: op.events.map((ev) => redactObject(ev, { workspaceRoot: op.workspaceRoot }))
      };
    }
    if (op.kind === "observation_snapshot") {
      return {
        ...op,
        rawTextRedacted: redactText(op.rawTextRedacted)
      };
    }
    return op;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flushChunk();
    }, delayMs);
    this.timer.unref?.();
  }

  /**
   * Attempts to commit at most `chunkSize` operations in a single short `BEGIN IMMEDIATE` tx.
   * Returns `true` if a chunk committed (or queue was empty), `false` if `SQLITE_BUSY` forced retry.
   */
  flushChunk(): boolean {
    if (this.flushing || this.queue.length === 0) return true;
    this.flushing = true;
    const batch = this.queue.slice(0, this.chunkSize);

    try {
      withTransaction(this.store.db, () => {
        for (const op of batch) {
          this.applyOpInsideTx(op);
        }
      });
      this.queue.splice(0, batch.length);
      this.flushedOps += batch.length;
      if (this.queue.length > 0 && !this.stopped) {
        this.schedule(0);
      }
      return true;
    } catch (err) {
      if (isSqliteBusyError(err)) {
        // Retain uncommitted chunk at head of queue and retry cleanly on next tick
        this.busyRetries++;
        if (!this.stopped) {
          this.schedule(this.busyRetryDelayMs);
        }
        return false;
      }
      throw err;
    } finally {
      this.flushing = false;
    }
  }

  /** Drains the entire buffer (retrying SQLITE_BUSY up to `maxBusyWaitMs`). */
  async drain(maxBusyWaitMs = 2000): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const deadline = Date.now() + maxBusyWaitMs;
    while (this.queue.length > 0) {
      const ok = this.flushChunk();
      if (!ok) {
        if (Date.now() >= deadline) {
          break;
        }
        await new Promise((r) => setTimeout(r, this.busyRetryDelayMs));
      }
    }
  }

  async stop(): Promise<void> {
    await this.drain();
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  getStats(): AsyncWriteBufferStats {
    return {
      queued: this.queue.length,
      flushedOps: this.flushedOps,
      busyRetries: this.busyRetries,
      dropped: this.dropped
    };
  }

  private applyOpInsideTx(op: BufferedWriteOp): void {
    const db = this.store.db;
    switch (op.kind) {
      case "events": {
        const seqRow = plainRow<{ max_seq: number | null }>(
          db.prepare("SELECT MAX(seq) AS max_seq FROM events WHERE episode_id = ?").get(op.episodeId)
        );
        let seq = (seqRow?.max_seq ?? 0) + 1;
        const stmt = db.prepare(
          `INSERT OR IGNORE INTO events (
             event_id, episode_id, session_id, project_id, seq, type,
             action_category, error_signature, payload_json, ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const ev of op.events) {
          const eventId = ev.eventId ?? generateId("ev");
          const category = ev.type === "AgentAction" ? ev.actionCategory : null;
          const errSig = ev.type === "EnvironmentObservation" ? (ev.errorSignature ?? null) : null;
          stmt.run(
            eventId,
            op.episodeId,
            ev.sessionId,
            op.projectId,
            seq++,
            ev.type,
            category,
            errSig,
            JSON.stringify({ ...ev, eventId }),
            ev.timestamp
          );
        }
        break;
      }
      case "session_l0": {
        db.prepare(
          `UPDATE sessions
           SET l0_snapshot_text = ?, l0_snapshot_hash = ?, l0_asset_ids_json = ?, l0_tokens = ?
           WHERE session_id = ?`
        ).run(op.text, op.hash, JSON.stringify(op.assetIds), op.tokens, op.sessionId);
        break;
      }
      case "intervention": {
        const rec = op.record;
        db.prepare(
          `INSERT OR IGNORE INTO interventions (
             intervention_id, episode_id, session_id, project_id, host_id,
             asset_id, asset_version, layer, directive_kind, injected_tokens,
             tokens_saved, followed_ratio, coverage_json, outcome_delta, ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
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
        break;
      }
      case "intervention_coverage": {
        db.prepare(
          `UPDATE interventions
           SET followed_ratio = ?, coverage_json = ?
           WHERE intervention_id = ?`
        ).run(op.followedRatio ?? null, op.coverageJson, op.interventionId);
        break;
      }
      case "observation_snapshot": {
        db.prepare(
          `INSERT OR REPLACE INTO observation_snapshots
           (snapshot_id, project_id, session_id, raw_text_redacted, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(op.snapshotId, op.projectId, op.sessionId, op.rawTextRedacted, Date.now());
        break;
      }
      case "proxy_decorations": {
        const now = Date.now();
        const stmt = db.prepare(
          `INSERT INTO proxy_decorations (session_id, fingerprint, decorated_json, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id, fingerprint) DO UPDATE SET
             decorated_json = excluded.decorated_json,
             created_at = excluded.created_at`
        );
        for (const e of op.entries) {
          stmt.run(op.sessionId, e.fingerprint, e.decoratedJson, now);
        }
        break;
      }
    }
  }
}
