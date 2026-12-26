import type { DatabaseSync } from "node:sqlite";
import { assertPolicyKeyAllowed } from "@rsion/security";
import {
  SENSITIVITY_RANK,
  type AssetStatus,
  type AssetType,
  type DualLayerAsset,
  type PolicyKey
} from "@rsion/uhal";
import { plainRows } from "./db.js";

const LATIN_TOKEN_RE = /[A-Za-z0-9_-]{2,}/g;
const PATH_OR_FILE_RE = /[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}/g;
const SUBSYSTEM_KEYWORD_RE = /\b(handlers?|exporters?|diagnos(?:e|is|tics?))\b/gi;
const CAMEL_CASE_SYMBOL_RE = /\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b/g;
const SNAKE_CASE_SYMBOL_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const HEX_CONTAINER_ID_RE = /^[0-9a-f]{12,}$/i;
const PATH_NOISE_TOKENS: ReadonlySet<string> = new Set([
  "opt",
  "usr",
  "var",
  "tmp",
  "bin",
  "lib",
  "envs",
  "miniconda3",
  "conda",
  "testbed",
  "docker",
  "exec",
  "container",
  "repository",
  "workspace",
  "instructions",
  "description",
  "github",
  "issue",
  "example",
  "always",
  "directly",
  "existing",
  "relevant",
  "modify",
  "briefly",
  "report",
  "bash",
  "shell",
  "local",
  "host",
  "python",
  "pytest"
]);
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const ZH_STOPWORD_RE =
  /(?:请帮我|帮我|请问|请|查看|检查|运行|执行|一下|如何|怎么|怎样|什么|为什么|能否|可以|麻烦|这个|那个|这里|那里)/g;

export const STOPWORDS: ReadonlySet<string> = new Set([
  // English 2-letter function words (captured by LATIN_TOKEN_RE `{2,}`)
  "of",
  "in",
  "on",
  "to",
  "at",
  "by",
  "is",
  "it",
  "as",
  "an",
  "be",
  "am",
  "do",
  "or",
  "if",
  "no",
  "so",
  "up",
  "we",
  "he",
  "me",
  "my",
  "us",
  // Conversational prose verbs
  "summarize",
  "explain",
  "describe",
  "overview",
  // English common prose / filler
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "onto",
  "upon",
  "have",
  "has",
  "had",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "can",
  "may",
  "might",
  "must",
  "not",
  "but",
  "all",
  "any",
  "each",
  "some",
  "more",
  "most",
  "other",
  "than",
  "then",
  "when",
  "where",
  "what",
  "which",
  "who",
  "how",
  "why",
  "you",
  "your",
  "our",
  "its",
  "also",
  "only",
  "just",
  "now",
  "new",
  "old",
  "about",
  "after",
  "before",
  "between",
  "under",
  "over",
  "here",
  "there",
  "them",
  "they",
  "their",
  "been",
  "being",
  "does",
  "did",
  "doing",
  "done",
  "please",
  "help",
  "need",
  "want",
  "like",
  "very",
  "well",
  "via",
  "per",
  // CLI / code generic verbs & nouns
  "run",
  "running",
  "check",
  "checking",
  "test",
  "tests",
  "testing",
  "file",
  "files",
  "src",
  "dir",
  "path",
  "package",
  "json",
  "yaml",
  "yml",
  "toml",
  "code",
  "fix",
  "fixing",
  "add",
  "adding",
  "update",
  "updating",
  "create",
  "creating",
  "read",
  "reading",
  "write",
  "writing",
  "use",
  "using",
  "used",
  "make",
  "making",
  "get",
  "getting",
  "set",
  "setting",
  "list",
  "show",
  "open",
  "edit",
  "delete",
  "remove",
  "script",
  "scripts",
  "command",
  "commands",
  "output",
  "input",
  "line",
  "lines",
  "data",
  "item",
  "items",
  "value",
  "values",
  "name",
  "type",
  "mode",
  "info",
  "log",
  "logs",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "md",
  "txt"
]);

export interface ParsedSearchTokens {
  readonly latinTokens: string[];
  readonly pathEntityTokens: string[];
  readonly symbolTokens: string[];
  readonly cjkTrigramTerms: string[];
  readonly cjkShortTerms: string[];
}

function isNoiseSearchToken(cleaned: string): boolean {
  return (
    cleaned.length < 2 ||
    STOPWORDS.has(cleaned) ||
    PATH_NOISE_TOKENS.has(cleaned) ||
    HEX_CONTAINER_ID_RE.test(cleaned)
  );
}

function addNormalizedLatinToken(set: Set<string>, raw: string, maxTokens: number): void {
  if (set.size >= maxTokens) return;
  const cleaned = raw.toLowerCase().replace(/^[-_]+|[-_]+$/g, "");
  if (isNoiseSearchToken(cleaned)) return;
  set.add(cleaned);
}

export function tokenizeSearchQuery(raw: string): ParsedSearchTokens {
  const latinSet = new Set<string>();
  const pathEntitySet = new Set<string>();
  const symbolSet = new Set<string>();
  const maxLatin = 28;
  const maxPathEntities = 16;

  // 1. Prioritize high-signal path/file/entity tokens (skip container/harness boilerplate & hex IDs)
  const pathMatches = raw.match(PATH_OR_FILE_RE) ?? [];
  for (const entity of pathMatches) {
    const rawSegs = entity.split(/[/.]+/).map((s) => s.toLowerCase().replace(/^[-_]+|[-_]+$/g, ""));
    if (
      entity.startsWith("/opt/miniconda3") ||
      entity.startsWith("/testbed/bin") ||
      rawSegs.some((s) => s === "miniconda3")
    ) {
      continue;
    }
    for (const seg of rawSegs) {
      if (isNoiseSearchToken(seg)) continue;
      addNormalizedLatinToken(pathEntitySet, seg, maxPathEntities);
      addNormalizedLatinToken(latinSet, seg, maxLatin);
      if (seg.includes("-") || seg.includes("_")) {
        for (const part of seg.split(/[-_]+/)) {
          if (part.length >= 3 && !isNoiseSearchToken(part)) {
            addNormalizedLatinToken(latinSet, part, maxLatin);
          }
        }
      }
    }
    if (latinSet.size >= maxLatin && pathEntitySet.size >= maxPathEntities) break;
  }

  // 1b. Explicit domain subsystem anchors (handler/handlers, exporter/exporters, diagnose/diagnostics)
  const subsystemMatches = raw.match(SUBSYSTEM_KEYWORD_RE) ?? [];
  for (const kw of subsystemMatches) {
    addNormalizedLatinToken(pathEntitySet, kw, maxPathEntities);
    addNormalizedLatinToken(latinSet, kw, maxLatin);
  }

  // 1c. Distinctive code identifiers (CamelCase & snake_case) prioritized ahead of prose filler
  for (const m of raw.match(CAMEL_CASE_SYMBOL_RE) ?? []) {
    const clean = m.toLowerCase();
    if (!isNoiseSearchToken(clean)) {
      addNormalizedLatinToken(symbolSet, clean, maxPathEntities);
      addNormalizedLatinToken(latinSet, clean, maxLatin);
    }
  }
  for (const m of raw.match(SNAKE_CASE_SYMBOL_RE) ?? []) {
    const clean = m.toLowerCase();
    if (!isNoiseSearchToken(clean)) {
      addNormalizedLatinToken(symbolSet, clean, maxPathEntities);
      addNormalizedLatinToken(latinSet, clean, maxLatin);
      for (const part of clean.split("_")) {
        if (part.length >= 4 && !isNoiseSearchToken(part)) {
          addNormalizedLatinToken(latinSet, part, maxLatin);
        }
      }
    }
  }

  // 2. General Latin/code tokens (filtered by STOPWORDS + container/boilerplate noise)
  const latinMatches = raw.match(LATIN_TOKEN_RE) ?? [];
  for (const m of latinMatches) {
    addNormalizedLatinToken(latinSet, m, maxLatin);
    const cleaned = m.toLowerCase().replace(/^[-_]+|[-_]+$/g, "");
    if ((cleaned.includes("-") || cleaned.includes("_")) && latinSet.size < maxLatin) {
      for (const part of cleaned.split(/[-_]+/)) {
        if (part.length >= 3 && !isNoiseSearchToken(part)) {
          addNormalizedLatinToken(latinSet, part, maxLatin);
        }
      }
    }
    if (latinSet.size >= maxLatin) break;
  }

  // 3. CJK extraction after replacing ZH stopwords with whitespace
  const triSet = new Set<string>();
  const shortSet = new Set<string>();
  const cjkCleaned = raw.replace(ZH_STOPWORD_RE, " ");
  const cjkMatches = cjkCleaned.match(CJK_RUN_RE) ?? [];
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
    pathEntityTokens: [...pathEntitySet],
    symbolTokens: [...symbolSet],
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
  minNormBm25?: number;
}

export interface HybridSearchHit {
  asset: DualLayerAsset;
  normBm25: number;
  matchedTokenRatio?: number;
}

export interface RawAssetJoinRow {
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
  searchable_text?: string;
  confidence: number;
  evidence_episode_ids_json: string;
  external_evidence_count: number;
  hit_count: number;
  success_count: number;
  fail_count: number;
  negative_transfer_count?: number | null;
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

/**
 * Fast-path trusted row hydration: builds `DualLayerAsset` directly from SQLite columns + `JSON.parse`
 * WITHOUT Zod schema validation overhead on reads (Zod validation stays strictly at write boundaries).
 */
export function hydrateAssetRow(row: RawAssetJoinRow): DualLayerAsset {
  return {
    assetId: row.asset_id,
    projectId: row.project_id,
    assetType: row.asset_type as AssetType,
    slug: row.slug,
    nicheBucket: row.niche_bucket,
    status: row.status as AssetStatus,
    version: Number(row.version),
    parentAssetId: row.parent_asset_id ?? undefined,
    policyKey: JSON.parse(row.policy_key_json) as PolicyKey,
    portableCore: JSON.parse(row.portable_core_json) as DualLayerAsset["portableCore"],
    hostOverlays: JSON.parse(row.host_overlays_json) as DualLayerAsset["hostOverlays"],
    confidence: Number(row.confidence),
    evidenceEpisodeIds: JSON.parse(row.evidence_episode_ids_json) as string[],
    externalEvidenceCount: Number(row.external_evidence_count ?? 0),
    hitCount: Number(row.hit_count ?? 0),
    successCount: Number(row.success_count ?? 0),
    failCount: Number(row.fail_count ?? 0),
    negativeTransferCount: Number(row.negative_transfer_count ?? 0),
    breakEvenRatio: Number(row.break_even_ratio ?? 0),
    roiTokensSaved: Number(row.roi_tokens_saved ?? 0),
    roiCostUsd: Number(row.roi_cost_usd ?? 0),
    pinned: Boolean(row.pinned),
    muted: Boolean(row.muted),
    driftAnchorSnapshot: JSON.parse(row.drift_anchor_snapshot_json) as Record<string, string>,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastHitAt: row.last_hit_at ?? undefined
  };
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function stemLatinToken(token: string): string {
  if (!/^[a-z]+$/.test(token) || token.length < 5) return token;
  if (token.endsWith("ies") && token.length > 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("es") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("ed") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 4) return token.slice(0, -1);
  return token;
}

function matchesSearchToken(token: string, haystackLower: string, haystackWords: ReadonlySet<string>): boolean {
  if (haystackLower.includes(token)) return true;
  if (token.includes("-") || token.includes("_")) {
    const parts = token.split(/[-_]+/).filter((p) => p.length >= 2 && !STOPWORDS.has(p));
    if (parts.length > 0 && parts.every((p) => matchesSearchToken(p, haystackLower, haystackWords))) {
      return true;
    }
  }
  const stem = stemLatinToken(token);
  if (stem !== token && stem.length >= 4) {
    if (haystackWords.has(stem) || haystackLower.includes(stem)) return true;
  }
  return false;
}

function computeMatchedTokenRatio(
  tokens: ParsedSearchTokens,
  searchableText: string,
  mode: "latin" | "cjk_tri" | "cjk_short"
): number {
  const lower = searchableText.toLowerCase();
  if (mode === "latin") {
    if (tokens.latinTokens.length === 0) return 0;
    const words = new Set(lower.match(/[a-z0-9]+/g) ?? []);
    let matched = 0;
    for (const t of tokens.latinTokens) {
      if (matchesSearchToken(t, lower, words)) matched++;
    }
    // Cap effective denominator so long SWE-bench/issue prompts don't dilute strong token hits below 0.25
    const effectiveDenom = Math.min(tokens.latinTokens.length, 10);
    return Number(Math.min(1, matched / effectiveDenom).toFixed(4));
  }
  if (mode === "cjk_tri") {
    if (tokens.cjkTrigramTerms.length === 0) return 0;
    let matched = 0;
    for (const tri of tokens.cjkTrigramTerms) {
      if (lower.includes(tri)) matched++;
    }
    return Number((matched / tokens.cjkTrigramTerms.length).toFixed(4));
  }
  if (tokens.cjkShortTerms.length === 0) return 0;
  let matched = 0;
  for (const term of tokens.cjkShortTerms) {
    if (lower.includes(term)) matched++;
  }
  return Number((matched / tokens.cjkShortTerms.length).toFixed(4));
}

function calibrateNormBm25(rawBm25: number | undefined, matchedTokenRatio: number): number {
  const rawNorm = normalizeBm25(rawBm25 ?? -1);
  if (matchedTokenRatio >= 0.2) {
    const floorNorm = 0.26 + matchedTokenRatio * 0.5;
    return Math.min(0.99, Math.max(rawNorm, floorNorm + rawNorm * 0.15));
  }
  return Math.min(0.99, matchedTokenRatio * 0.65);
}

const SEMANTIC_CONCEPT_GROUPS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["auth", ["auth", "authentication", "authorization", "jwt", "token", "oauth", "hmac", "signature", "credential", "session", "secret"]],
  ["sql", ["sql", "sqlite", "postgres", "postgresql", "database", "migration", "schema", "query", "index", "constraint", "transaction"]],
  ["test", ["test", "tests", "pytest", "vitest", "jest", "assert", "assertion", "fixture", "xfail", "parametriz", "coverage"]],
  ["container", ["docker", "container", "msys", "msys2", "pathconv", "testbed", "sandbox", "workdir", "mount"]],
  ["cache", ["cache", "prefix", "budget", "prune", "compress", "filter", "noise", "noisy", "trace", "dedupe"]],
  ["webhook", ["webhook", "retry", "dlq", "backoff", "idempotent", "timeout", "callback", "payload"]],
  ["deploy", ["deploy", "release", "publish", "staging", "build", "bundle", "typecheck", "lint", "dry-run"]],
  ["billing", ["billing", "invoice", "prorate", "refund", "dispute", "chargeback", "ledger", "reconcile", "settlement"]],
  ["error", ["error", "exception", "traceback", "stack", "crash", "mismatch", "drift", "invalid", "fail"]],
  ["api", ["openapi", "endpoint", "route", "router", "handler", "request", "response", "http", "status", "zod", "validation"]]
];

function extractConceptSet(textLower: string): Set<string> {
  const concepts = new Set<string>();
  for (const [concept, keywords] of SEMANTIC_CONCEPT_GROUPS) {
    if (keywords.some((kw) => textLower.includes(kw))) {
      concepts.add(concept);
    }
  }
  return concepts;
}

function buildCharTrigrams(textLower: string, maxTrigrams = 160): Set<string> {
  const cleaned = textLower.replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ").trim().replace(/\s+/g, " ");
  const out = new Set<string>();
  for (let i = 0; i <= cleaned.length - 3 && out.size < maxTrigrams; i++) {
    const tri = cleaned.slice(i, i + 3);
    if (!tri.includes(" ")) out.add(tri);
  }
  return out;
}

function setCosineSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) {
    if (large.has(item)) inter++;
  }
  return inter === 0 ? 0 : inter / Math.sqrt(a.size * b.size);
}

function isNarrowFileAsset(asset: DualLayerAsset): boolean {
  const core = asset.portableCore;
  if (core.kind === "playbook_delta" && core.section === "architecture") {
    return /(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/i.test(
      core.statement
    );
  }
  if (core.kind === "procedural_skill") {
    return /(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/i.test(
      core.description
    );
  }
  return false;
}

interface CochangeNeighborMatch {
  readonly file: string;
  readonly basename: string;
  readonly stem: string;
  readonly weight: number;
}

function lookupCochangeNeighborsForQuery(
  db: DatabaseSync,
  projectId: string,
  rawQuery: string,
  pathEntityTokens: readonly string[]
): CochangeNeighborMatch[] {
  const rawFiles =
    rawQuery
      .toLowerCase()
      .match(/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/g) ?? [];
  const seedFiles = new Set<string>();
  const seedBases = new Set<string>();
  for (const rf of rawFiles) {
    const clean = rf.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    seedFiles.add(clean);
    const base = clean.split("/").pop() ?? clean;
    if (base.length >= 4) seedBases.add(base);
  }
  const pathSet = new Set(pathEntityTokens.filter((t) => t.length >= 4));
  if (seedFiles.size === 0 && pathSet.size === 0) return [];

  try {
    const rows = plainRows<{ file_a: string; file_b: string; weight: number }>(
      db
        .prepare(
          `SELECT file_a, file_b, weight
           FROM file_cochanges
           WHERE project_id = ? AND weight >= 2
           ORDER BY weight DESC
           LIMIT 200`
        )
        .all(projectId)
    );
    const best = new Map<string, CochangeNeighborMatch>();
    const matchesSeed = (f: string): boolean => {
      const base = f.split("/").pop() ?? f;
      if (seedFiles.has(f) || seedBases.has(base)) return true;
      const stem = base.replace(/\.[a-z0-9]+$/i, "");
      return pathSet.has(base) || pathSet.has(stem);
    };
    for (const r of rows) {
      const aHit = matchesSeed(r.file_a);
      const bHit = matchesSeed(r.file_b);
      if (aHit === bHit) continue;
      const neighbor = aHit ? r.file_b : r.file_a;
      const basename = neighbor.split("/").pop() ?? neighbor;
      const stem = basename.replace(/\.[a-z0-9]+$/i, "");
      const prev = best.get(neighbor);
      const w = Number(r.weight);
      if (!prev || w > prev.weight) {
        best.set(neighbor, { file: neighbor, basename, stem, weight: w });
      }
    }
    return [...best.values()].sort((a, b) => b.weight - a.weight).slice(0, 8);
  } catch {
    return [];
  }
}

export function searchAssetsHybrid(
  db: DatabaseSync,
  params: HybridSearchParams
): HybridSearchHit[] {
  const limit = Math.max(1, Math.min(100, params.limit ?? 30));
  const minNormBm25 = params.minNormBm25 ?? 0.25;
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
  const cochangeNeighbors = lookupCochangeNeighborsForQuery(
    db,
    params.projectId,
    params.query,
    tokens.pathEntityTokens
  );

  const applyEntityAndCochangeAdjustments = (
    asset: DualLayerAsset,
    searchable: string,
    mode: "latin" | "cjk_tri" | "cjk_short",
    baseScore: number
  ): number => {
    let normScore = baseScore;
    if (mode !== "latin") return normScore;
    const lower = searchable.toLowerCase();
    const words = new Set(lower.match(/[a-z0-9]+/g) ?? []);
    const matchedPathEntity = tokens.pathEntityTokens.some((pt) =>
      matchesSearchToken(pt, lower, words)
    );
    const matchedSymbolEntity = tokens.symbolTokens.some((st) =>
      matchesSearchToken(st, lower, words)
    );

    let bestCochangeWeight = 0;
    for (const cn of cochangeNeighbors) {
      if (lower.includes(cn.basename) || (cn.stem.length >= 4 && words.has(cn.stem))) {
        bestCochangeWeight = Math.max(bestCochangeWeight, cn.weight);
      }
    }
    const matchedCochangeEntity = bestCochangeWeight > 0;
    if (matchedCochangeEntity && !matchedPathEntity) {
      normScore = Math.min(0.99, Number((normScore + Math.min(0.14, 0.04 * bestCochangeWeight)).toFixed(4)));
    }

    if ((tokens.pathEntityTokens.length > 0 || tokens.symbolTokens.length > 0) && !matchedPathEntity && !matchedSymbolEntity && !matchedCochangeEntity) {
      const narrow = isNarrowFileAsset(asset);
      if (narrow) {
        normScore = Number((normScore * 0.25).toFixed(4));
      } else if (tokens.pathEntityTokens.length > 0) {
        normScore = Number((normScore * 0.35).toFixed(4));
      }
    }
    return normScore;
  };

  const recordRows = (
    rows: RawAssetJoinRow[],
    mode: "latin" | "cjk_tri" | "cjk_short",
    scoreFn: (r: RawAssetJoinRow, matchedRatio: number) => number
  ): void => {
    for (const r of rows) {
      const asset = hydrateAssetRow(r);
      // Defense-in-depth runtime EvoPrivacy PolicyKey check
      if (!assertPolicyKeyAllowed(asset.policyKey, params.policyKey)) {
        continue;
      }
      const searchable = r.searchable_text ?? asset.slug;
      const ratio = computeMatchedTokenRatio(tokens, searchable, mode);
      const normScore = applyEntityAndCochangeAdjustments(
        asset,
        searchable,
        mode,
        scoreFn(r, ratio)
      );
      if (normScore < minNormBm25) {
        continue;
      }
      if (
        mode === "latin" &&
        tokens.latinTokens.length >= 3 &&
        ratio < 0.2 &&
        normScore < 0.45
      ) {
        continue;
      }
      const prev = merged.get(asset.assetId);
      if (!prev || normScore > prev.normBm25) {
        merged.set(asset.assetId, {
          asset,
          normBm25: normScore,
          matchedTokenRatio: ratio
        });
      }
    }
  };

  // 1. Latin/code FTS5 porter unicode61 search
  if (tokens.latinTokens.length > 0) {
    const latinMatch = tokens.latinTokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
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
    recordRows(rows, "latin", (r, ratio) => calibrateNormBm25(r.score, ratio));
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
    recordRows(rows, "cjk_tri", (r, ratio) => calibrateNormBm25(r.score ?? -2, ratio));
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
    recordRows(rows, "cjk_short", () => 0.65);
  }

  // 4. Co-change graph expansion (git/episode co-edited neighbor recall)
  if (cochangeNeighbors.length > 0) {
    const topNeighbors = cochangeNeighbors.slice(0, 3);
    const likeClauses = topNeighbors.map(() => "a.searchable_text LIKE ? ESCAPE '\\'").join(" OR ");
    const likeValues = topNeighbors.map((n) => `%${escapeLikePattern(n.basename)}%`);
    const sql = `
      SELECT a.*
      FROM assets a
      WHERE a.project_id = ?
        AND a.policy_key_auth_context = ?
        AND a.policy_key_tier_rank <= ?
        AND a.muted = 0
        AND a.status IN (${statusPlaceholders})${typeClause}
        AND (${likeClauses})
      ORDER BY a.confidence DESC, a.hit_count DESC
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
    for (const r of rows) {
      if (merged.has(r.asset_id)) continue;
      const asset = hydrateAssetRow(r);
      if (!assertPolicyKeyAllowed(asset.policyKey, params.policyKey)) continue;
      const lower = (r.searchable_text ?? asset.slug).toLowerCase();
      let maxWeight = 0;
      for (const n of topNeighbors) {
        if (lower.includes(n.basename)) {
          maxWeight = Math.max(maxWeight, n.weight);
        }
      }
      if (maxWeight <= 0) continue;
      const normScore = Number(Math.min(0.75, 0.45 + 0.05 * maxWeight).toFixed(4));
      if (normScore >= minNormBm25) {
        merged.set(asset.assetId, {
          asset,
          normBm25: normScore,
          matchedTokenRatio: 0.35
        });
      }
    }
  }

  // 5. Zero-dependency semantic fallback (concept synonym + char-trigram cosine) when FTS recall < 3
  if (merged.size < 3 && tokens.latinTokens.length > 0) {
    const queryCleanText = tokens.latinTokens.join(" ");
    const qTrigrams = buildCharTrigrams(queryCleanText);
    const qConcepts = extractConceptSet(`${params.query.toLowerCase()} ${tokens.latinTokens.join(" ")}`);
    if (qTrigrams.size >= 3 || qConcepts.size > 0) {
      const sql = `
        SELECT a.*
        FROM assets a
        WHERE a.project_id = ?
          AND a.policy_key_auth_context = ?
          AND a.policy_key_tier_rank <= ?
          AND a.muted = 0
          AND a.status IN (${statusPlaceholders})${typeClause}
        ORDER BY a.confidence DESC, a.hit_count DESC
        LIMIT 80
      `;
      const candRows = plainRows<RawAssetJoinRow>(
        db
          .prepare(sql)
          .all(
            params.projectId,
            params.policyKey.authContext,
            tierRank,
            ...statuses,
            ...typeValues
          )
      );
      for (const r of candRows) {
        if (merged.has(r.asset_id)) continue;
        const asset = hydrateAssetRow(r);
        if (!assertPolicyKeyAllowed(asset.policyKey, params.policyKey)) continue;
        const searchable = r.searchable_text ?? asset.slug;
        const lower = searchable.toLowerCase();
        const trigramCos = setCosineSimilarity(qTrigrams, buildCharTrigrams(lower));
        const aConcepts = extractConceptSet(lower);
        const conceptJaccard =
          qConcepts.size > 0 && aConcepts.size > 0 ? setCosineSimilarity(qConcepts, aConcepts) : 0;
        const semSim =
          conceptJaccard > 0 ? 0.6 * trigramCos + 0.4 * conceptJaccard : trigramCos * 0.9;
        if (semSim < 0.28) continue;

        const baseScore = Number(Math.min(0.72, 0.24 + semSim * 0.72).toFixed(4));
        const adjusted = applyEntityAndCochangeAdjustments(asset, searchable, "latin", baseScore);
        if (adjusted >= minNormBm25) {
          merged.set(asset.assetId, {
            asset,
            normBm25: adjusted,
            matchedTokenRatio: Number(semSim.toFixed(4))
          });
        }
      }
    }
  }

  return [...merged.values()]
    .sort((a, b) => b.normBm25 - a.normBm25 || b.asset.confidence - a.asset.confidence)
    .slice(0, limit);
}
