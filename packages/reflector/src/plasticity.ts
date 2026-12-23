import type { CloudRouter } from "@rsion/cloud-router";
import { compareDriftAnchors } from "@rsion/scope";
import type { RsionStore } from "@rsion/storage";
import {
  DualLayerAssetSchema,
  PinPatchWireSchema,
  type AdmissionReport,
  type AssetStatus,
  type CoverageStepRecord,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type PinPatchWire,
  type ProceduralSkillCore,
  type SkillStep
} from "@rsion/uhal";
import type { EpisodeBundle } from "@rsion/verifiers";
import { evaluateAdmissionGates } from "./admission.js";

export interface DriftSweepResult {
  readonly projectId: string;
  readonly markedSuspectIds: string[];
  readonly modelDriftOnlyIds: string[];
  readonly skippedPinnedIds: string[];
}

/**
 * Drift-Triggered Plasticity Controller (TECH_SPEC §9.4):
 * - In steady state, `proven` / `scripted_tool` assets stay frozen against unprompted rewrites.
 * - When `compareDriftAnchors` detects environment drift (`file:*`, `web:*`, `db:*`),
 *   affected non-pinned `active` / `proven` / `scripted_tool` assets transition to `suspect`
 *   so they unfreeze for re-verification.
 * - Model-only drift (`model:backbone`) is tracked separately without wiping Layer I PortableCore.
 */
export function checkAndMarkDrift(
  store: RsionStore,
  projectId: string,
  currentAnchors: Record<string, string>
): DriftSweepResult {
  const assets = store.listAssets({ projectId, includeMuted: false, limit: 500 });
  const markedSuspectIds: string[] = [];
  const modelDriftOnlyIds: string[] = [];
  const skippedPinnedIds: string[] = [];

  for (const asset of assets) {
    if (
      asset.status !== "active" &&
      asset.status !== "proven" &&
      asset.status !== "scripted_tool"
    ) {
      continue;
    }
    const baseline = asset.driftAnchorSnapshot;
    if (Object.keys(baseline).length === 0) continue;

    const cmp = compareDriftAnchors(baseline, currentAnchors);
    if (!cmp.hasDrift) continue;

    if (asset.pinned) {
      skippedPinnedIds.push(asset.assetId);
      continue;
    }

    if (cmp.hasEnvironmentDrift) {
      store.updateAssetStatus(asset.assetId, "suspect");
      markedSuspectIds.push(asset.assetId);
    } else if (cmp.hasModelDrift) {
      modelDriftOnlyIds.push(asset.assetId);
    }
  }

  return {
    projectId,
    markedSuspectIds,
    modelDriftOnlyIds,
    skippedPinnedIds
  };
}

export interface RoVeRSITransitionResult {
  readonly assetId: string;
  readonly previousStatus: AssetStatus;
  readonly nextStatus: AssetStatus;
  readonly transitioned: boolean;
  readonly asset: DualLayerAsset;
}

function computeAvgSkillFollowRatio(core: ProceduralSkillCore): number {
  const entries = Object.values(core.coverageStats.stepMetrics);
  if (entries.length === 0) return 1.0;
  let totalFollowed = 0;
  let totalAll = 0;
  for (const m of entries) {
    totalFollowed += m.followed;
    totalAll += m.followed + m.skipped + m.failed;
  }
  return totalAll > 0 ? totalFollowed / totalAll : 1.0;
}

/**
 * RoVeRSI Rolling Verification Lifecycle Controller (TECH_SPEC §9.4):
 * - Promotes `shadow -> active` after >=2 hits with >=80% success.
 * - Restores `suspect -> active` on verified pass (refreshing drift anchor snapshot).
 * - Promotes `active -> proven` after >=3 hits, >=85% success, breakEven >= 1.0, and skill follow >= 0.75.
 * - Promotes `proven -> scripted_tool` when `scriptedToolSpec` exists, >=5 hits, >=95% success.
 * - Demotes underperforming `active`/`proven` assets (`hitCount >= 3 && successRate < 0.5`)
 *   to `patching` (skills), `suspect`, or `archived` (`< 0.25 && hitCount >= 4`).
 */
export function recordOutcomeAndTransition(
  store: RsionStore,
  assetId: string,
  params: {
    succeeded: boolean;
    tokensSaved?: number;
    currentDriftAnchors?: Record<string, string>;
  }
): RoVeRSITransitionResult | undefined {
  const updated = store.recordAssetHit(assetId, {
    succeeded: params.succeeded,
    tokensSaved: params.tokensSaved
  });
  if (!updated) return undefined;

  const prev = updated.status;
  const hitCount = updated.hitCount;
  const successRate = hitCount > 0 ? updated.successCount / hitCount : 0;
  let next: AssetStatus = prev;

  if (prev === "shadow") {
    if (hitCount >= 2 && successRate >= 0.8) {
      next = "active";
    } else if (hitCount >= 2 && successRate < 0.5) {
      next = "archived";
    }
  } else if (prev === "suspect") {
    if (params.succeeded) {
      next = "active";
    } else if (updated.failCount >= 2) {
      next = "archived";
    } else {
      next = updated.assetType === "procedural_skill" ? "patching" : "suspect";
    }
  } else if (prev === "active") {
    const skillFollowOk =
      updated.portableCore.kind !== "procedural_skill" ||
      computeAvgSkillFollowRatio(updated.portableCore) >= 0.75;
    if (hitCount >= 3 && successRate >= 0.85 && updated.breakEvenRatio >= 1.0 && skillFollowOk) {
      next = "proven";
    } else if (!params.succeeded && !updated.pinned) {
      if (hitCount >= 4 && successRate < 0.25) {
        next = "archived";
      } else if (hitCount >= 3 && successRate < 0.5) {
        next = updated.assetType === "procedural_skill" ? "patching" : "suspect";
      }
    }
  } else if (prev === "proven") {
    if (
      updated.portableCore.kind === "procedural_skill" &&
      updated.portableCore.scriptedToolSpec &&
      hitCount >= 5 &&
      successRate >= 0.95
    ) {
      next = "scripted_tool";
    } else if (!params.succeeded && !updated.pinned && hitCount >= 3 && successRate < 0.5) {
      next = updated.assetType === "procedural_skill" ? "patching" : "suspect";
    }
  }

  let finalAsset = updated;
  if (next !== prev) {
    const refreshAnchors =
      prev === "suspect" && next === "active" ? params.currentDriftAnchors : undefined;
    finalAsset = store.updateAssetStatus(assetId, next, refreshAnchors) ?? updated;
  }

  return {
    assetId,
    previousStatus: prev,
    nextStatus: next,
    transitioned: next !== prev,
    asset: finalAsset
  };
}

export interface PinPatchResult {
  readonly patched: boolean;
  readonly asset?: DualLayerAsset;
  readonly patchedStepIds: string[];
  readonly untouchedStepIds: string[];
  readonly admissionReport?: AdmissionReport;
  readonly costUsd: number;
  readonly budgetExceeded: boolean;
}

function findFailingOrSkippedSteps(
  core: ProceduralSkillCore,
  episodeCoverage?: readonly CoverageStepRecord[]
): string[] {
  const targets = new Set<string>();
  if (episodeCoverage) {
    for (const c of episodeCoverage) {
      if (c.state === "failed" || c.state === "skipped") {
        targets.add(c.stepId);
      }
    }
  }
  const totalRuns = Math.max(1, core.coverageStats.totalRuns);
  for (const step of core.steps) {
    const metrics = core.coverageStats.stepMetrics[step.stepId];
    if (!metrics) continue;
    const stepTotal = Math.max(1, metrics.followed + metrics.skipped + metrics.failed);
    if (metrics.failed > 0 || (step.required && metrics.skipped / Math.max(totalRuns, stepTotal) >= 0.5)) {
      targets.add(step.stepId);
    }
  }
  return [...targets];
}

function applySurgicalStepPatches(
  existingSteps: readonly SkillStep[],
  patches: PinPatchWire["patches"]
): { steps: SkillStep[]; patchedStepIds: string[]; untouchedStepIds: string[] } {
  const byId = new Map<string, SkillStep>();
  const ordered = [...existingSteps].sort((a, b) => a.order - b.order);
  for (const s of ordered) byId.set(s.stepId, s);

  const patchedIds = new Set<string>();
  let result: SkillStep[] = ordered.map((s) => ({ ...s }));

  for (const p of patches) {
    const mappedStep: SkillStep = {
      stepId: p.updatedStep.stepId,
      order: p.updatedStep.order,
      title: p.updatedStep.title,
      instruction: p.updatedStep.instruction,
      expectedCheck: p.updatedStep.expectedCheck ?? undefined,
      matchHints: [...p.updatedStep.matchHints],
      required: p.updatedStep.required
    };

    if (p.op === "replace") {
      const idx = result.findIndex((s) => s.stepId === p.stepId);
      if (idx >= 0) {
        // Preserve original step order slot
        result[idx] = { ...mappedStep, order: result[idx]!.order };
        patchedIds.add(p.stepId);
      }
    } else if (p.op === "insert_after") {
      const idx = result.findIndex((s) => s.stepId === p.stepId);
      if (idx >= 0) {
        result.splice(idx + 1, 0, mappedStep);
        patchedIds.add(mappedStep.stepId);
      } else {
        result.push(mappedStep);
        patchedIds.add(mappedStep.stepId);
      }
    }
  }

  // Re-number orders monotonically 1..N while keeping untouched steps' text verbatim
  result = result.map((s, idx) => ({ ...s, order: idx + 1 }));
  const untouchedStepIds = ordered
    .map((s) => s.stepId)
    .filter((id) => !patchedIds.has(id));

  return {
    steps: result,
    patchedStepIds: [...patchedIds],
    untouchedStepIds
  };
}

/**
 * Coverage-Guided `PinPatch` Surgical Skill Repair (TECH_SPEC §9.4):
 * - Extracts ONLY failing/skipped `stepId`s and invokes Tier 2 `pin_patch`.
 * - Preserves all passing steps verbatim, builds candidate version `v+1`,
 *   evaluates through all 5 PRD Admission Gates (`isDriftOrPatchRepair: true`),
 *   and commits on approval.
 */
export async function patchSkillFromCoverage(params: {
  store: RsionStore;
  router: CloudRouter;
  skillAssetId: string;
  episode: EpisodeBundle;
  outcomes: readonly ExternalOutcomeEvent[];
  episodeCoverage?: readonly CoverageStepRecord[];
  driftAnchors?: Record<string, string>;
  maxProjectMutationsPer24h?: number;
  maxActiveAssetsPerNiche?: number;
}): Promise<PinPatchResult> {
  const existing = params.store.getAsset(params.skillAssetId);
  if (!existing || existing.portableCore.kind !== "procedural_skill") {
    return {
      patched: false,
      patchedStepIds: [],
      untouchedStepIds: [],
      costUsd: 0,
      budgetExceeded: false
    };
  }

  const core = existing.portableCore;
  const targetStepIds = findFailingOrSkippedSteps(core, params.episodeCoverage);
  if (targetStepIds.length === 0) {
    return {
      patched: false,
      patchedStepIds: [],
      untouchedStepIds: core.steps.map((s) => s.stepId),
      costUsd: 0,
      budgetExceeded: false
    };
  }

  const userPrompt = [
    `<skill_slug>${core.slug}</skill_slug>`,
    `<failing_step>${targetStepIds[0]}</failing_step>`,
    `Skill: ${core.name} (v${existing.version})`,
    `Target failing/skipped steps: ${targetStepIds.join(", ")}`,
    `Current steps:\n${core.steps.map((s) => `- ${s.stepId} (${s.title}): ${s.instruction}`).join("\n")}`,
    `Preserve all non-failing steps verbatim. Output surgical patches ONLY for failing/skipped steps.`
  ].join("\n");

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier2",
    operation: "pin_patch",
    projectId: existing.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt:
      "You are RSION's PinPatch surgical skill repairer. Produce minimal step-level replacements ONLY for failing/skipped stepIds while keeping passing steps untouched.",
    userPrompt,
    wireSchema: PinPatchWireSchema,
    schemaName: "rsion_pin_patch"
  });

  if (!invoke.ok) {
    return {
      patched: false,
      patchedStepIds: [],
      untouchedStepIds: core.steps.map((s) => s.stepId),
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  // Filter patches strictly to allowed target steps (prevent accidental rewrite of passing steps!)
  const allowedTargets = new Set(targetStepIds);
  const filteredPatches = invoke.result.data.patches.filter((p) => allowedTargets.has(p.stepId));
  if (filteredPatches.length === 0) {
    return {
      patched: false,
      patchedStepIds: [],
      untouchedStepIds: core.steps.map((s) => s.stepId),
      costUsd: invoke.result.usage.costUsd,
      budgetExceeded: false
    };
  }

  const applied = applySurgicalStepPatches(core.steps, filteredPatches);
  const now = Date.now();
  const mergedEvidenceIds = [...new Set([...existing.evidenceEpisodeIds, params.episode.episodeId])];

  const candidate = DualLayerAssetSchema.parse({
    ...existing,
    version: existing.version + 1,
    status: "patching",
    portableCore: {
      ...core,
      steps: applied.steps
    },
    evidenceEpisodeIds: mergedEvidenceIds,
    externalEvidenceCount:
      existing.externalEvidenceCount +
      params.outcomes.filter((o) => o.outcome === "verified_pass").length,
    roiCostUsd: existing.roiCostUsd + invoke.result.usage.costUsd,
    driftAnchorSnapshot: params.driftAnchors ?? existing.driftAnchorSnapshot,
    updatedAt: now
  });

  // Collect source episode policy keys for Gate 3b binding check
  const sourceKeys = [existing.policyKey, params.episode.policyKey];
  const admissionReport = evaluateAdmissionGates(params.store, candidate, {
    isDriftOrPatchRepair: true,
    predecessor: existing,
    sourceEpisodePolicyKeys: sourceKeys,
    sourceExternalOutcomes: params.outcomes,
    maxProjectMutationsPer24h: params.maxProjectMutationsPer24h,
    maxActiveAssetsPerNiche: params.maxActiveAssetsPerNiche
  });

  if (!admissionReport.admitted) {
    return {
      patched: false,
      patchedStepIds: applied.patchedStepIds,
      untouchedStepIds: applied.untouchedStepIds,
      admissionReport,
      costUsd: invoke.result.usage.costUsd,
      budgetExceeded: false
    };
  }

  const finalCandidate: DualLayerAsset = {
    ...candidate,
    status: admissionReport.assignedStatus ?? "active"
  };
  const saved = params.store.upsertAsset(finalCandidate, {
    changeReason: `pin_patch:${applied.patchedStepIds.join(",")}`,
    diff: {
      rationale: invoke.result.data.rationale,
      patchedStepIds: applied.patchedStepIds,
      untouchedStepIds: applied.untouchedStepIds
    },
    admissionReport,
    maxActiveAssetsPerNiche: params.maxActiveAssetsPerNiche
  });

  return {
    patched: true,
    asset: saved.asset,
    patchedStepIds: applied.patchedStepIds,
    untouchedStepIds: applied.untouchedStepIds,
    admissionReport,
    costUsd: invoke.result.usage.costUsd,
    budgetExceeded: false
  };
}
