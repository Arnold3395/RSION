import type { DatabaseSync, StatementSync } from "node:sqlite";
import { assertPolicyKeyAllowed, compileSafeRegex } from "@rsion/security";
import type {
  ActionCategory,
  DualLayerAsset,
  PolicyKey,
  RuntimePluginCore
} from "@rsion/uhal";
import { plainRow, plainRows } from "./db.js";
import { hydrateAssetRow, type RawAssetJoinRow } from "./fts.js";

export interface CompiledParameterGuard {
  readonly commandRe: RegExp;
  readonly mustIncludeFlagRe?: RegExp;
  readonly forbidFlagRe?: RegExp;
  readonly requiredEnvVar?: string;
  readonly reason?: string;
}

export interface CompiledPreActionGuard {
  readonly asset: DualLayerAsset;
  readonly categories: ReadonlySet<ActionCategory>;
  readonly regexes: readonly RegExp[];
  readonly prefixes: readonly string[];
  readonly parameterGuards?: readonly CompiledParameterGuard[];
}

export interface CompiledObservationFilter {
  readonly asset: DualLayerAsset;
  readonly core: RuntimePluginCore;
  readonly categories: ReadonlySet<ActionCategory>;
  readonly actionRegex?: RegExp;
  readonly contentRegex?: RegExp;
}

export interface ProjectHotIndex {
  readonly projectId: string;
  readonly revision: number;
  readonly builtAt: number;
  readonly errorSigIndex: ReadonlyMap<string, DualLayerAsset[]>;
  readonly errorCodeIndex: ReadonlyMap<string, DualLayerAsset[]>;
  readonly preActionGuards: readonly CompiledPreActionGuard[];
  readonly observationFilters: readonly CompiledObservationFilter[];
  readonly scriptedTools: readonly DualLayerAsset[];
  readonly l0Candidates: readonly DualLayerAsset[];
  readonly activeSkills: readonly DualLayerAsset[];
}

const BRACKET_CODE_RE = /\[([A-Z][A-Z0-9_]{3,48})\]/g;
const ERR_PREFIX_CODE_RE = /\b(ERR_[A-Z0-9_]{2,48})\b/g;
const TS_CODE_RE = /\b(TS\d{4,5})\b/g;
const POSIX_CODE_RE =
  /\b(E(?:NOENT|ACCES|PERM|CONNREFUSED|TIMEDOUT|EXIST|NOTDIR|ISDIR|ADDRINUSE|PIPE|BUSY|ROFS))\b/g;
const MULTI_SEG_CODE_RE = /\b([A-Z]{2,10}_[A-Z0-9]{2,20}_[A-Z0-9_]{2,32})\b/g;
const SUFFIX_CODE_RE =
  /\b([A-Z]{2,10}_[A-Z0-9_]*(?:ERROR|FAIL|FAILED|REQUIRED|MISMATCH|INVALID|DENIED|TIMEOUT|EXPIRED|MISSING|CONFLICT|CORRUPT|NOT_FOUND|REJECTED|LOCKED|BUSY|BROKEN|BLOCKED|VIOLATION|UNAVAILABLE))\b/g;

const IGNORED_BRACKET_TAGS = new Set([
  "INFO",
  "WARN",
  "DEBUG",
  "TRACE",
  "ERROR",
  "PREFERENCES",
  "GENE",
  "SKILL",
  "OBJECT",
  "IGNORED_BY_RSIONIGNORE"
]);

/** Extracts structured error code identifiers (`ENV_BOOTSTRAP_REQUIRED`, `DIAG_CHECKSUM_MISMATCH`, `ERR_*`, `TS\d{4}`, etc.). */
export function extractStructuredErrorCodes(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();

  for (const re of [ERR_PREFIX_CODE_RE, TS_CODE_RE, POSIX_CODE_RE, MULTI_SEG_CODE_RE, SUFFIX_CODE_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) found.add(m[1]);
      if (found.size >= 16) return [...found];
    }
  }

  BRACKET_CODE_RE.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BRACKET_CODE_RE.exec(text)) !== null) {
    const tag = bm[1];
    if (tag && !IGNORED_BRACKET_TAGS.has(tag)) {
      found.add(tag);
      if (found.size >= 16) break;
    }
  }

  return [...found];
}

function tryCompileSafe(pattern: string, flags = "im"): RegExp | undefined {
  try {
    return compileSafeRegex(pattern, flags);
  } catch {
    return undefined;
  }
}

export class ProjectHotIndexCache {
  private readonly cache = new Map<string, ProjectHotIndex>();
  private readonly db: DatabaseSync;
  private revisionStmt?: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private readProjectRevision(projectId: string): number {
    try {
      this.revisionStmt ??= this.db.prepare("SELECT revision FROM projects WHERE project_id = ?");
      const row = plainRow<{ revision: number }>(this.revisionStmt.get(projectId));
      return Number(row?.revision ?? 0);
    } catch {
      return 0;
    }
  }

  invalidate(projectId: string): void {
    this.cache.delete(projectId);
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  has(projectId: string): boolean {
    return this.cache.has(projectId);
  }

  getOrBuild(projectId: string): ProjectHotIndex {
    const currentRevision = this.readProjectRevision(projectId);
    const existing = this.cache.get(projectId);
    if (existing && existing.revision === currentRevision) {
      return existing;
    }

    const rows = plainRows<RawAssetJoinRow>(
      this.db
        .prepare(
          `SELECT * FROM assets
           WHERE project_id = ?
             AND muted = 0
             AND status IN ('scripted_tool', 'proven', 'active', 'suspect', 'shadow')`
        )
        .all(projectId)
    );

    const errorSigIndex = new Map<string, DualLayerAsset[]>();
    const errorCodeIndex = new Map<string, DualLayerAsset[]>();
    const preActionGuards: CompiledPreActionGuard[] = [];
    const observationFilters: CompiledObservationFilter[] = [];
    const scriptedTools: DualLayerAsset[] = [];
    const l0Candidates: DualLayerAsset[] = [];
    const activeSkills: DualLayerAsset[] = [];

    for (const row of rows) {
      const asset = hydrateAssetRow(row);
      const core = asset.portableCore;

      if (core.kind === "strategy_gene") {
        // O(1) Error Signature index
        for (const sig of core.errorSignatures) {
          const list = errorSigIndex.get(sig) ?? [];
          list.push(asset);
          errorSigIndex.set(sig, list);
        }

        // O(1) Structured Error Code index (secondary fallback when exact hash misses)
        const codeSource = [
          core.title,
          core.summary,
          core.actionPolicy.rule,
          core.actionPolicy.verifiedFix,
          ...core.triggerKeywords,
          ...core.errorSignatures,
          ...core.failureHistory.flatMap((fh) => [fh.errorSignature, fh.symptom, fh.rootCause])
        ].join(" ");
        for (const code of extractStructuredErrorCodes(codeSource)) {
          const bucket = errorCodeIndex.get(code) ?? [];
          if (!bucket.some((a) => a.assetId === asset.assetId)) {
            bucket.push(asset);
            errorCodeIndex.set(code, bucket);
          }
        }

        // Pre-action guard matchers (regex/prefix + parameterized flag/env constraints)
        const regexes: RegExp[] = [];
        const prefixes: string[] = [];
        for (const pat of core.commandOrActionPatterns) {
          const compiled = tryCompileSafe(pat);
          if (compiled) {
            regexes.push(compiled);
          } else if (pat.trim().length >= 2) {
            prefixes.push(pat.trim().toLowerCase());
          }
        }
        const compiledParamGuards: CompiledParameterGuard[] = [];
        for (const pg of core.parameterGuards ?? []) {
          const cmdRe = tryCompileSafe(pg.commandRegex);
          if (!cmdRe) continue;
          const mustRe = pg.mustIncludeFlagRegex ? tryCompileSafe(pg.mustIncludeFlagRegex) : undefined;
          const forbidRe = pg.forbidFlagRegex ? tryCompileSafe(pg.forbidFlagRegex) : undefined;
          if (!mustRe && !forbidRe && !pg.requiredEnvVar) continue;
          compiledParamGuards.push({
            commandRe: cmdRe,
            ...(mustRe ? { mustIncludeFlagRe: mustRe } : {}),
            ...(forbidRe ? { forbidFlagRe: forbidRe } : {}),
            ...(pg.requiredEnvVar ? { requiredEnvVar: pg.requiredEnvVar } : {}),
            ...(pg.reason ? { reason: pg.reason } : {})
          });
        }
        if (regexes.length > 0 || prefixes.length > 0 || compiledParamGuards.length > 0) {
          preActionGuards.push({
            asset,
            categories: new Set(core.triggerCategories),
            regexes,
            prefixes,
            ...(compiledParamGuards.length > 0 ? { parameterGuards: compiledParamGuards } : {})
          });
        }

        if (asset.pinned || asset.status === "proven") {
          l0Candidates.push(asset);
        }
      } else if (core.kind === "procedural_skill") {
        if (
          asset.status === "active" ||
          asset.status === "proven" ||
          asset.status === "scripted_tool"
        ) {
          activeSkills.push(asset);
        }
        if (asset.status === "scripted_tool" && core.scriptedToolSpec) {
          scriptedTools.push(asset);
        }
        if (asset.pinned || asset.status === "proven" || asset.status === "scripted_tool") {
          l0Candidates.push(asset);
        }
      } else if (core.kind === "playbook_delta") {
        if (asset.status === "active" || asset.status === "proven") {
          l0Candidates.push(asset);
        }
      } else if (core.kind === "runtime_plugin") {
        if (
          core.pluginKind === "observation_filter" &&
          core.filterPipeline &&
          core.filterPipeline.length > 0 &&
          (asset.status === "active" || asset.status === "proven")
        ) {
          const actionRegex = core.matchRule.canonicalActionRegex
            ? tryCompileSafe(core.matchRule.canonicalActionRegex)
            : undefined;
          const contentRegex = core.matchRule.contentSignatureRegex
            ? tryCompileSafe(core.matchRule.contentSignatureRegex)
            : undefined;
          observationFilters.push({
            asset,
            core,
            categories: new Set(core.targetActionCategories),
            actionRegex,
            contentRegex
          });
        } else if (
          core.pluginKind === "pre_action_validator" &&
          core.validatorRule &&
          (asset.status === "active" || asset.status === "proven")
        ) {
          const compiled = tryCompileSafe(core.validatorRule.disallowedParamRegex);
          if (compiled) {
            preActionGuards.push({
              asset,
              categories: new Set(core.targetActionCategories),
              regexes: [compiled],
              prefixes: []
            });
          }
        }
      }
    }

    // Sort L0 candidates deterministically: pinned DESC, playbook priority DESC, confidence DESC
    l0Candidates.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const prioA = a.portableCore.kind === "playbook_delta" ? a.portableCore.priority : 50;
      const prioB = b.portableCore.kind === "playbook_delta" ? b.portableCore.priority : 50;
      if (prioA !== prioB) return prioB - prioA;
      return b.confidence - a.confidence;
    });

    // Sort each errorSig & errorCode bucket by confidence DESC
    for (const list of errorSigIndex.values()) {
      list.sort((a, b) => b.confidence - a.confidence || b.hitCount - a.hitCount);
    }
    for (const list of errorCodeIndex.values()) {
      list.sort((a, b) => b.confidence - a.confidence || b.hitCount - a.hitCount);
    }

    const index: ProjectHotIndex = {
      projectId,
      revision: currentRevision,
      builtAt: Date.now(),
      errorSigIndex,
      errorCodeIndex,
      preActionGuards,
      observationFilters,
      scriptedTools,
      l0Candidates,
      activeSkills
    };
    this.cache.set(projectId, index);
    return index;
  }

  lookupByErrorSignature(
    projectId: string,
    errorSignature: string,
    reqPolicyKey: PolicyKey
  ): DualLayerAsset[] {
    const idx = this.getOrBuild(projectId);
    const list = idx.errorSigIndex.get(errorSignature);
    if (!list || list.length === 0) return [];
    return list.filter((asset) => assertPolicyKeyAllowed(asset.policyKey, reqPolicyKey));
  }

  lookupByErrorCode(
    projectId: string,
    errorCodeOrText: string,
    reqPolicyKey: PolicyKey
  ): { matchedCode?: string; assets: DualLayerAsset[] } {
    const idx = this.getOrBuild(projectId);
    if (idx.errorCodeIndex.size === 0) return { assets: [] };

    const trimmed = errorCodeOrText.trim().toUpperCase();
    const candidates = new Set<string>();
    if (/^[A-Z0-9_]{3,48}$/.test(trimmed)) {
      candidates.add(trimmed);
    }
    for (const c of extractStructuredErrorCodes(errorCodeOrText)) {
      candidates.add(c);
    }

    const matchedAssets = new Map<string, DualLayerAsset>();
    let matchedCode: string | undefined;

    for (const code of candidates) {
      const list = idx.errorCodeIndex.get(code);
      if (!list || list.length === 0) continue;
      for (const asset of list) {
        if (!assertPolicyKeyAllowed(asset.policyKey, reqPolicyKey)) continue;
        if (!matchedCode) matchedCode = code;
        if (!matchedAssets.has(asset.assetId)) {
          matchedAssets.set(asset.assetId, asset);
        }
      }
    }

    const sorted = [...matchedAssets.values()].sort(
      (a, b) => b.confidence - a.confidence || b.hitCount - a.hitCount
    );
    return { matchedCode, assets: sorted };
  }
}
