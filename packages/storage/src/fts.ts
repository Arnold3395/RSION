import type { DatabaseSync } from "node:sqlite";
import { assertPolicyKeyAllowed } from "@rsion/security";
import {
  DualLayerAssetSchema,
  SENSITIVITY_RANK,
  type AssetStatus,
  type AssetType,
  type DualLayerAsset,
  type PolicyKey
} from "@rsion/uhal";
import { plainRows } from "./db.js";

const LATIN_TOKEN_RE = /[A-Za-z0-9_-]{2,}/g;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export interface ParsedSearchTokens {
  readonly latinTokens: string[];
  readonly cjkTrigramTerms: string[];
  readonly cjkShortTerms: string[];
}

export function tokenizeSearchQuery(raw: string): ParsedSearchTokens {
  const latinSet = new Set<string>();
  const latinMatches = raw.match(LATIN_TOKEN_RE) ?? [];
  for (const m of latinMatches) {
    const norm = m.toLowerCase();
    if (norm.length >= 2) latinSet.add(norm);
    if (latinSet.size >= 12) break;
  }

  const triSet = new Set<string>();
  const shortSet = new Set<string>();
  const cjkMatches = raw.match(CJK_RUN_RE) ?? [];
  for (const run of cjkMatches) {
    if (run.length >= 3) {
      // Decompose longer unspaced CJK runs into overlapping 3-char trigrams so natural sentences recall matching phrases
      for (let i = 0; i <= run.length - 3 && triSet.size < 16; i++) {
        triSet.add(run.slice(i, i + 3));
      }
    } else if (run.length === 2 && shortSet.size < 12) {
      shortSet.add(run);
    }
    if (triSet.size >= 16 && shortSet.size >= 12) break;
  }

  return {
    latinTokens: [...latinSet],
    cjkTrigramTerms: [...triSet],
    cjkShortTerms: [...shortSet]
  };
}

/**
 * Produces a syntax-error-proof FTS5 MATCH query string for `assets_fts` (Latin/code).
 * Strips all FTS5 operator syntax (`" * ( ) : ^ -`) by double-quoting sanitized tokens.
 */
export function sanitizeFtsQuery(raw: string): string {
  const { latinTokens } = tokenizeSearchQuery(raw);
  if (latinTokens.length === 0) return "";
  return latinTokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

/**
 * SQLite FTS5 `bm25()` returns negative numbers where more negative = stronger match.
 * Normalizes strictly monotonically into [0, 1).
 */
export function normalizeBm25(rawBm25: number): number {
  const mag = Math.abs(rawBm25);
  return mag / (mag + 5.0);
}

export interface HybridSearchParams {
  projectId: string;
  policyKey: PolicyKey;
  query: string;
  assetTypes?: readonly AssetType[];
  statuses?: readonly AssetStatus[];
  limit?: number;
}

export interface HybridSearchHit {
  asset: DualLayerAsset;
  normBm25: number;
}

interface RawAssetJoinRow {
  asset_id: string;
  project_id: string;
  asset_type: string;
  slug: string;
  niche_bucket: string;
  status: string;
  version: number;
  parent_asset_id: string | null;
  policy_key_json: string;
  portable_core_json: string;
  host_overlays_json: string;
  confidence: number;
  evidence_episode_ids_json: string;
  external_evidence_count: number;
  hit_count: number;
  success_count: number;
  fail_count: number;
  break_even_ratio: number;
  roi_tokens_saved: number;
  roi_cost_usd: number;
  pinned: number;
  muted: number;
  drift_anchor_snapshot_json: string;
  created_at: number;
  updated_at: number;
  last_hit_at: number | null;
  score?: number;
}

export function hydrateAssetRow(row: RawAssetJoinRow): DualLayerAsset {
  return DualLayerAssetSchema.parse({
    assetId: row.asset_id,
    projectId: row.project_id,
    assetType: row.asset_type,
    slug: row.slug,
    nicheBucket: row.niche_bucket,
    status: row.status,
    version: row.version,
    parentAssetId: row.parent_asset_id ?? undefined,
    policyKey: JSON.parse(row.policy_key_json),
    portableCore: JSON.parse(row.portable_core_json),
    hostOverlays: JSON.parse(row.host_overlays_json),
    confidence: row.confidence,
    evidenceEpisodeIds: JSON.parse(row.evidence_episode_ids_json),
    externalEvidenceCount: row.external_evidence_count,
    hitCount: row.hit_count,
    successCount: row.success_count,
    failCount: row.fail_count,
    breakEvenRatio: row.break_even_ratio,
    roiTokensSaved: row.roi_tokens_saved,
    roiCostUsd: row.roi_cost_usd,
    pinned: Boolean(row.pinned),
    muted: Boolean(row.muted),
    driftAnchorSnapshot: JSON.parse(row.drift_anchor_snapshot_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastHitAt: row.last_hit_at ?? undefined
  });
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function searchAssetsHybrid(
  db: DatabaseSync,
  params: HybridSearchParams
): HybridSearchHit[] {
  const limit = Math.max(1, Math.min(100, params.limit ?? 30));
  const tierRank = SENSITIVITY_RANK[params.policyKey.sensitivityTier];
  const statuses = params.statuses ?? ["scripted_tool", "proven", "active", "suspect", "shadow"];
  const tokens = tokenizeSearchQuery(params.query);

  if (
    tokens.latinTokens.length === 0 &&
    tokens.cjkTrigramTerms.length === 0 &&
    tokens.cjkShortTerms.length === 0
  ) {
    return [];
  }

  const statusPlaceholders = statuses.map(() => "?").join(", ");
  const typeClause =
    params.assetTypes && params.assetTypes.length > 0
      ? ` AND a.asset_type IN (${params.assetTypes.map(() => "?").join(", ")})`
      : "";
  const typeValues = params.assetTypes ? [...params.assetTypes] : [];

  const merged = new Map<string, HybridSearchHit>();

  const recordRows = (rows: RawAssetJoinRow[], scoreFn: (r: RawAssetJoinRow) => number): void => {
    for (const r of rows) {
      const asset = hydrateAssetRow(r);
      // Defense-in-depth runtime EvoPrivacy PolicyKey check
      if (!assertPolicyKeyAllowed(asset.policyKey, params.policyKey)) {
        continue;
      }
      const normScore = scoreFn(r);
      const prev = merged.get(asset.assetId);
      if (!prev || normScore > prev.normBm25) {
        merged.set(asset.assetId, { asset, normBm25: normScore });
      }
    }
  };

  // 1. Latin/code FTS5 porter unicode61 search
  const latinMatch = sanitizeFtsQuery(params.query);
  if (latinMatch) {
    const sql = `
      SELECT a.*, bm25(assets_fts) AS score
      FROM assets_fts f
      JOIN assets a ON a.asset_id = f.asset_id
      WHERE f.project_id = ?
        AND assets_fts MATCH ?
        AND a.project_id = ?
        AND a.policy_key_auth_context = ?
        AND a.policy_key_tier_rank <= ?
        AND a.muted = 0
        AND a.status IN (${statusPlaceholders})${typeClause}
      ORDER BY score ASC
      LIMIT ?
    `;
    const rows = plainRows<RawAssetJoinRow>(
      db
        .prepare(sql)
        .all(
          params.projectId,
          latinMatch,
          params.projectId,
          params.policyKey.authContext,
          tierRank,
          ...statuses,
          ...typeValues,
          limit
        )
    );
    recordRows(rows, (r) => normalizeBm25(r.score ?? -1));
  }

  // 2. CJK >=3 char FTS5 trigram search (verified on bundled SQLite 3.54.1)
  if (tokens.cjkTrigramTerms.length > 0) {
    const triMatch = tokens.cjkTrigramTerms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    const sql = `
      SELECT a.*, bm25(assets_fts_tri) AS score
      FROM assets_fts_tri f
      JOIN assets a ON a.asset_id = f.asset_id
      WHERE f.project_id = ?
        AND assets_fts_tri MATCH ?
        AND a.project_id = ?
        AND a.policy_key_auth_context = ?
        AND a.policy_key_tier_rank <= ?
        AND a.muted = 0
        AND a.status IN (${statusPlaceholders})${typeClause}
      ORDER BY score ASC
      LIMIT ?
    `;
    const rows = plainRows<RawAssetJoinRow>(
      db
        .prepare(sql)
        .all(
          params.projectId,
          triMatch,
          params.projectId,
          params.policyKey.authContext,
          tierRank,
          ...statuses,
          ...typeValues,
          limit
        )
    );
    recordRows(rows, (r) => normalizeBm25(r.score ?? -2));
  }

  // 3. 2-char CJK LIKE fallback (below trigram's 3-char minimum) bounded by PolicyKey index
  if (tokens.cjkShortTerms.length > 0) {
    const likeClauses = tokens.cjkShortTerms.map(() => "a.searchable_text LIKE ? ESCAPE '\\'").join(" OR ");
    const likeValues = tokens.cjkShortTerms.map((t) => `%${escapeLikePattern(t)}%`);
    const sql = `
      SELECT a.*
      FROM assets a
      WHERE a.project_id = ?
        AND a.policy_key_auth_context = ?
        AND a.policy_key_tier_rank <= ?
        AND a.muted = 0
        AND a.status IN (${statusPlaceholders})${typeClause}
        AND (${likeClauses})
      ORDER BY a.confidence DESC, a.updated_at DESC
      LIMIT ?
    `;
    const rows = plainRows<RawAssetJoinRow>(
      db
        .prepare(sql)
        .all(
          params.projectId,
          params.policyKey.authContext,
          tierRank,
          ...statuses,
          ...typeValues,
          ...likeValues,
          limit
        )
    );
    recordRows(rows, () => 0.65);
  }

  return [...merged.values()]
    .sort((a, b) => b.normBm25 - a.normBm25 || b.asset.confidence - a.asset.confidence)
    .slice(0, limit);
}
