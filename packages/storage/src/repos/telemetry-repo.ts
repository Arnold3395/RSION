import type { DatabaseSync } from "node:sqlite";
import { redactText } from "@rsion/security";
import { generateId, type AssetStatus, type StatsResponse } from "@rsion/uhal";
import { plainRow, plainRows, withTransaction } from "../db.js";
import type {
  AssetInterventionMetrics,
  CostLedgerEntry,
  InterventionRecord
} from "./types.js";

const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;

export class TelemetryRepo {
  constructor(private readonly db: DatabaseSync) {}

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

  updateInterventionCoverage(
    interventionId: string,
    followedRatio: number | undefined,
    coverageJson: string
  ): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE interventions
           SET followed_ratio = ?, coverage_json = ?
           WHERE intervention_id = ?`
        )
        .run(followedRatio ?? null, coverageJson, interventionId);
    });
  }

  listEpisodeInterventions(episodeId: string): InterventionRecord[] {
    const rows = plainRows<{
      intervention_id: string;
      episode_id: string;
      session_id: string;
      project_id: string;
      host_id: string;
      asset_id: string;
      asset_version: number;
      layer: "L0" | "L1" | "L2";
      directive_kind: string;
      injected_tokens: number;
      tokens_saved: number;
      followed_ratio: number | null;
      coverage_json: string | null;
      outcome_delta: number | null;
      ts: number;
    }>(
      this.db
        .prepare("SELECT * FROM interventions WHERE episode_id = ? ORDER BY ts ASC")
        .all(episodeId)
    );
    return rows.map((r) => ({
      interventionId: r.intervention_id,
      episodeId: r.episode_id,
      sessionId: r.session_id,
      projectId: r.project_id,
      hostId: r.host_id,
      assetId: r.asset_id,
      assetVersion: r.asset_version,
      layer: r.layer,
      directiveKind: r.directive_kind,
      injectedTokens: r.injected_tokens,
      tokensSaved: r.tokens_saved,
      followedRatio: r.followed_ratio ?? undefined,
      coverageJson: r.coverage_json ?? undefined,
      outcomeDelta: r.outcome_delta ?? undefined,
      ts: r.ts
    }));
  }

  creditInterventionOutcome(
    episodeId: string,
    assetId: string,
    params: { tokensSaved: number; outcomeDelta: number }
  ): void {
    withTransaction(this.db, () => {
      const target = plainRow<{ intervention_id: string }>(
        this.db
          .prepare(
            `SELECT intervention_id
             FROM interventions
             WHERE episode_id = ? AND asset_id = ?
             ORDER BY ts ASC LIMIT 1`
          )
          .get(episodeId, assetId)
      );
      if (!target) return;
      this.db
        .prepare(
          `UPDATE interventions
           SET outcome_delta = ?,
               tokens_saved = CASE WHEN tokens_saved = 0 THEN ? ELSE tokens_saved END
           WHERE intervention_id = ?`
        )
        .run(params.outcomeDelta, params.tokensSaved, target.intervention_id);
    });
  }

  getAssetInterventionMetrics(assetId: string, limit = 50): AssetInterventionMetrics {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = plainRows<{
      injected_tokens: number;
      tokens_saved: number;
      outcome_delta: number | null;
    }>(
      this.db
        .prepare(
          `SELECT injected_tokens, tokens_saved, outcome_delta
           FROM interventions
           WHERE asset_id = ?
           ORDER BY ts DESC
           LIMIT ?`
        )
        .all(assetId, safeLimit)
    );

    let negativeOutcomeCount = 0;
    let deltaSum = 0;
    let deltaCount = 0;
    let totalInjectedTokens = 0;
    let totalTokensSaved = 0;

    for (const r of rows) {
      totalInjectedTokens += Number(r.injected_tokens ?? 0);
      totalTokensSaved += Number(r.tokens_saved ?? 0);
      if (r.outcome_delta !== null && r.outcome_delta !== undefined) {
        const d = Number(r.outcome_delta);
        deltaSum += d;
        deltaCount++;
        if (d < 0) negativeOutcomeCount++;
      }
    }

    return {
      totalInterventions: rows.length,
      negativeOutcomeCount,
      avgOutcomeDelta: deltaCount > 0 ? deltaSum / deltaCount : 0,
      totalInjectedTokens,
      totalTokensSaved
    };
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

    const assetSavedRow = plainRow<{ saved: number | null }>(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(roi_tokens_saved), 0) AS saved FROM assets
           WHERE last_hit_at IS NOT NULL AND last_hit_at >= ?${projFilter}`
        )
        .get(cutoff, ...projArgs)
    );

    const spendSnap = this.getSpendSnapshot();
    const directSaved = (tokensRow?.saved ?? 0) + (epSavedRow?.saved ?? 0);
    const tokensSaved = Math.max(directSaved, assetSavedRow?.saved ?? 0);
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
        .prepare(`SELECT status, COUNT(*) AS c FROM assets WHERE 1=1${projFilter} GROUP BY status`)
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

  // ==================== COST LEDGER ====================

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
}
