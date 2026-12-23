import type { DatabaseSync } from "node:sqlite";
import { assertPolicyKeyAllowed, compileSafeRegex } from "@rsion/security";
import type {
  ActionCategory,
  DualLayerAsset,
  PolicyKey,
  RuntimePluginCore
} from "@rsion/uhal";
import { plainRows } from "./db.js";
import { hydrateAssetRow } from "./fts.js";

export interface CompiledPreActionGuard {
  readonly asset: DualLayerAsset;
  readonly categories: ReadonlySet<ActionCategory>;
  readonly regexes: readonly RegExp[];
  readonly prefixes: readonly string[];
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
  readonly builtAt: number;
  readonly errorSigIndex: ReadonlyMap<string, DualLayerAsset[]>;
  readonly preActionGuards: readonly CompiledPreActionGuard[];
  readonly observationFilters: readonly CompiledObservationFilter[];
  readonly scriptedTools: readonly DualLayerAsset[];
  readonly l0Candidates: readonly DualLayerAsset[];
  readonly activeSkills: readonly DualLayerAsset[];
}

function tryCompileSafe(pattern: string): RegExp | undefined {
  try {
    return compileSafeRegex(pattern, "i");
  } catch {
    return undefined;
  }
}

export class ProjectHotIndexCache {
  private readonly cache = new Map<string, ProjectHotIndex>();
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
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
    const existing = this.cache.get(projectId);
    if (existing) return existing;

    const rows = plainRows<Parameters<typeof hydrateAssetRow>[0]>(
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

        // Pre-action guard matchers
        if (core.commandOrActionPatterns.length > 0) {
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
          if (regexes.length > 0 || prefixes.length > 0) {
            preActionGuards.push({
              asset,
              categories: new Set(core.triggerCategories),
              regexes,
              prefixes
            });
          }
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

    // Sort each errorSig bucket by confidence DESC
    for (const list of errorSigIndex.values()) {
      list.sort((a, b) => b.confidence - a.confidence || b.hitCount - a.hitCount);
    }

    const index: ProjectHotIndex = {
      projectId,
      builtAt: Date.now(),
      errorSigIndex,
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
}
