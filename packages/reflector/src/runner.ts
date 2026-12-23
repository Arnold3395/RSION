import type { CloudRouter } from "@rsion/cloud-router";
import { isCloudReflectionAllowed } from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import type {
  AdmissionReport,
  CoverageStepRecord,
  DualLayerAsset,
  ExternalOutcomeEvent,
  RsionConfig
} from "@rsion/uhal";
import {
  createDefaultVerifierRegistry,
  type EpisodeBundle,
  type VerifierContext,
  type VerifierRegistry
} from "@rsion/verifiers";
import { evaluateAdmissionGates } from "./admission.js";
import {
  curatePlaybookDeltas,
  distillContrastiveSkill,
  distillStrategyGene,
  synthesizeObservationFilter,
  type HostOverlayUpdate
} from "./distillers.js";
import { analyzeEpisodeFriction, selectReflectionTier } from "./friction.js";
import { patchSkillFromCoverage, recordOutcomeAndTransition } from "./plasticity.js";

export interface ConsolidationResult {
  readonly episodeId: string;
  readonly projectId: string;
  readonly frictionScore: number;
  readonly reflectionState:
    | "completed"
    | "completed_local_only"
    | "skipped_low_friction"
    | "skipped_budget"
    | "failed";
  readonly finalOutcome: ExternalOutcomeEvent;
  readonly admittedAssetIds: string[];
  readonly evictedAssetIds: string[];
  readonly rejectedReports: AdmissionReport[];
  readonly totalCostUsd: number;
  /** Signals main HTTP thread to invalidate `ProjectHotIndex` for `projectId`. */
  readonly needsProjectInvalidation: boolean;
}

export interface ConsolidationRunnerOptions {
  store: RsionStore;
  router: CloudRouter;
  config: RsionConfig;
  verifierRegistry?: VerifierRegistry;
  verifierContext?: Partial<VerifierContext>;
  /** Set false in tests that want to inspect SQLite without writing `~/.rsion/` mirror files. */
  syncMirror?: boolean;
}

/**
 * Worker-thread-friendly async sleep consolidation orchestrator (TECH_SPEC §9 & §10.3, #7 #2):
 * - All Verifier, CloudRouter HTTP, and `~/.rsion/` mirror file I/O execute strictly OUTSIDE SQLite transactions.
 * - Each database mutation commits in a short `<25ms` `BEGIN IMMEDIATE` chunk via `RsionStore`.
 * - Respects Tier 0 $0 skip, `allowCloudForRestricted: false`, USD circuit breaker, and all 5 PRD Admission Gates.
 */
export class ConsolidationRunner {
  private readonly store: RsionStore;
  private readonly router: CloudRouter;
  private readonly config: RsionConfig;
  private readonly verifierRegistry: VerifierRegistry;
  private readonly verifierContext: Partial<VerifierContext>;
  private readonly syncMirror: boolean;

  constructor(options: ConsolidationRunnerOptions) {
    this.store = options.store;
    this.router = options.router;
    this.config = options.config;
    this.verifierRegistry = options.verifierRegistry ?? createDefaultVerifierRegistry();
    this.verifierContext = options.verifierContext ?? {};
    this.syncMirror = options.syncMirror ?? true;
  }

  async consolidateEpisode(episodeId: string): Promise<ConsolidationResult> {
    const episode = this.store.getEpisode(episodeId);
    if (!episode) {
      throw new Error(`Episode not found for consolidation: ${episodeId}`);
    }
    const project = this.store.getProject(episode.projectId);
    const events = this.store.getEpisodeEvents(episodeId);
    const driftAnchors = project?.driftAnchors ?? {};

    const bundle: EpisodeBundle = {
      episodeId: episode.episodeId,
      projectId: episode.projectId,
      sessionId: episode.sessionId,
      hostId: episode.hostId,
      scope: {
        projectId: episode.projectId,
        resolverType: (project?.resolverType as EpisodeBundle["scope"]["resolverType"]) ?? "session_cluster",
        workspaceRoot: project?.workspaceRoot,
        subScope: project?.subScope,
        driftAnchors
      },
      policyKey: episode.policyKey,
      events
    };

    // 1. Run pluggable external verifiers OUTSIDE any SQLite transaction
    this.store.setEpisodeReflectionState(episodeId, "verifying");
    const preAnalysis = analyzeEpisodeFriction(events, []);
    bundle.frictionScore = preAnalysis.score;

    const verifyRes = await this.verifierRegistry.verifyEpisode(bundle, {
      workspaceRoot: project?.workspaceRoot,
      cloudRouter: this.router,
      allowCloudForRestricted: this.config.reflection.allowCloudForRestricted,
      ...this.verifierContext
    });

    // Persist verified outcomes in short transactions
    const existingOutcomes = this.store.getExternalOutcomes(episodeId);
    const allOutcomes: ExternalOutcomeEvent[] = [...existingOutcomes];
    for (const out of verifyRes.outcomes) {
      this.store.recordExternalOutcome(episode.projectId, episodeId, out);
      allOutcomes.push(out);
    }
    if (verifyRes.outcomes.length === 0) {
      this.store.recordExternalOutcome(episode.projectId, episodeId, verifyRes.finalOutcome);
      allOutcomes.push(verifyRes.finalOutcome);
    }

    // 1b. RoVeRSI online rolling outcome feedback for assets injected during this episode
    let roversiMutated = false;
    if (
      verifyRes.finalOutcome.outcome === "verified_pass" ||
      verifyRes.finalOutcome.outcome === "verified_fail" ||
      verifyRes.finalOutcome.outcome === "reverted"
    ) {
      const succeeded = verifyRes.finalOutcome.outcome === "verified_pass";
      const touchedAssets = new Set<string>();
      for (const ev of events) {
        if (ev.type === "InterventionTelemetry") {
          touchedAssets.add(ev.assetId);
        }
      }
      for (const assetId of touchedAssets) {
        const tr = recordOutcomeAndTransition(this.store, assetId, {
          succeeded,
          tokensSaved: succeeded ? 1200 : 0,
          currentDriftAnchors: driftAnchors
        });
        if (tr?.transitioned) roversiMutated = true;
      }
    }

    // 2. Tier 0 ($0) deterministic friction gate
    const analysis = analyzeEpisodeFriction(events, allOutcomes);
    const tierDecision = selectReflectionTier(analysis, {
      tier1: this.config.reflection.frictionThresholdTier1,
      tier2: this.config.reflection.frictionThresholdTier2
    });

    if (tierDecision === "skip") {
      if (roversiMutated && this.syncMirror) {
        this.store.syncMirrorForProject(episode.projectId);
      }
      this.store.closeEpisode(episodeId, {
        frictionScore: analysis.score,
        reflectionState: "skipped_low_friction"
      });
      return {
        episodeId,
        projectId: episode.projectId,
        frictionScore: analysis.score,
        reflectionState: "skipped_low_friction",
        finalOutcome: verifyRes.finalOutcome,
        admittedAssetIds: [],
        evictedAssetIds: [],
        rejectedReports: [],
        totalCostUsd: 0,
        needsProjectInvalidation: roversiMutated
      };
    }

    // 3. EvoPrivacy Restricted-Data Cloud Opt-In Guard (TECH_SPEC §9.1)
    if (
      !isCloudReflectionAllowed(
        episode.policyKey,
        this.config.reflection.allowCloudForRestricted
      )
    ) {
      if (roversiMutated && this.syncMirror) {
        this.store.syncMirrorForProject(episode.projectId);
      }
      this.store.closeEpisode(episodeId, {
        frictionScore: analysis.score,
        reflectionState: "completed_local_only"
      });
      return {
        episodeId,
        projectId: episode.projectId,
        frictionScore: analysis.score,
        reflectionState: "completed_local_only",
        finalOutcome: verifyRes.finalOutcome,
        admittedAssetIds: [],
        evictedAssetIds: [],
        rejectedReports: [],
        totalCostUsd: 0,
        needsProjectInvalidation: roversiMutated
      };
    }

    // 4. Cloud Tier 1 / Tier 2 Distillation (strictly OUTSIDE SQLite transactions!)
    this.store.setEpisodeReflectionState(episodeId, "reflecting");
    const candidates: DualLayerAsset[] = [];
    const overlayUpdates: HostOverlayUpdate[] = [];
    let totalCostUsd = 0;
    let hitBudgetCap = false;
    const admittedAssetIds: string[] = [];
    const evictedAssetIds: string[] = [];
    const rejectedReports: AdmissionReport[] = [];

    // 4a. Coverage-guided PinPatch if an active skill failed in this episode
    if (analysis.hasSkillCoverageFailure) {
      for (const skillId of analysis.failingSkillAssetIds) {
        const covSteps: CoverageStepRecord[] = [];
        for (const ev of events) {
          if (ev.type === "InterventionTelemetry" && ev.assetId === skillId && ev.coverageSteps) {
            covSteps.push(...ev.coverageSteps);
          }
        }
        const patchRes = await patchSkillFromCoverage({
          store: this.store,
          router: this.router,
          skillAssetId: skillId,
          episode: bundle,
          outcomes: allOutcomes,
          episodeCoverage: covSteps,
          driftAnchors,
          maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
          maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
        });
        totalCostUsd += patchRes.costUsd;
        if (patchRes.budgetExceeded) {
          hitBudgetCap = true;
          break;
        }
        if (patchRes.patched && patchRes.asset) {
          admittedAssetIds.push(patchRes.asset.assetId);
        } else if (patchRes.admissionReport && !patchRes.admissionReport.admitted) {
          rejectedReports.push(patchRes.admissionReport);
        }
      }
    }

    // 4b. Tier 1: Strategy Gene / Pitfall Antibody distillation
    if (!hitBudgetCap && analysis.hasErrorRecovery) {
      const geneRes = await distillStrategyGene({
        router: this.router,
        episode: bundle,
        analysis,
        outcomes: allOutcomes,
        policyKey: episode.policyKey,
        driftAnchors
      });
      totalCostUsd += geneRes.costUsd;
      if (geneRes.budgetExceeded) {
        hitBudgetCap = true;
      } else {
        candidates.push(...geneRes.candidates);
        if (geneRes.hostOverlayUpdates) {
          overlayUpdates.push(...geneRes.hostOverlayUpdates);
        }
      }
    }

    // 4c. Tier 1: ACE Playbook Delta curation (preferences & empirical invariants)
    const hasPortableErrorRecovery = analysis.recoveryChains.some(
      (c) => c.failureDomain === "portable_core"
    );
    if (!hitBudgetCap && (analysis.hasUserCorrection || hasPortableErrorRecovery)) {
      const existingPlaybooks = this.store
        .listAssets({ projectId: episode.projectId, assetType: "playbook_delta", limit: 100 })
        .filter((a) => a.status !== "archived" && a.portableCore.kind === "playbook_delta")
        .map((a) => (a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : ""));

      const pbRes = await curatePlaybookDeltas({
        router: this.router,
        episode: bundle,
        analysis,
        outcomes: allOutcomes,
        policyKey: episode.policyKey,
        driftAnchors,
        existingPlaybookStatements: existingPlaybooks
      });
      totalCostUsd += pbRes.costUsd;
      if (pbRes.budgetExceeded) hitBudgetCap = true;
      else candidates.push(...pbRes.candidates);
    }

    // 4d. Tier 1: Declarative ObservationFilter plugin synthesis
    if (!hitBudgetCap && analysis.hasOversizedNoisyOutput) {
      const filterRes = await synthesizeObservationFilter({
        router: this.router,
        episode: bundle,
        analysis,
        outcomes: allOutcomes,
        policyKey: episode.policyKey,
        driftAnchors
      });
      totalCostUsd += filterRes.costUsd;
      if (filterRes.budgetExceeded) hitBudgetCap = true;
      else candidates.push(...filterRes.candidates);
    }

    // 4e. Tier 2: Contrastive Skill Distillation (SKILL-KD)
    if (!hitBudgetCap && tierDecision === "tier2" && analysis.isMultiStepVerified) {
      const skillRes = await distillContrastiveSkill({
        router: this.router,
        episode: bundle,
        analysis,
        outcomes: allOutcomes,
        policyKey: episode.policyKey,
        driftAnchors
      });
      totalCostUsd += skillRes.costUsd;
      if (skillRes.budgetExceeded) hitBudgetCap = true;
      else candidates.push(...skillRes.candidates);
    }

    // 5. Evaluate every candidate through all 5 PRD Admission Gates and commit admitted assets in short txs
    for (const candidate of candidates) {
      // Reuse existing assetId/version if matching slug already exists in this project
      const existingBySlug = this.store.getAssetBySlug(
        candidate.projectId,
        candidate.slug,
        candidate.assetType
      );
      const prepared: DualLayerAsset = existingBySlug
        ? {
            ...candidate,
            assetId: existingBySlug.assetId,
            version: existingBySlug.version + 1,
            parentAssetId: existingBySlug.assetId,
            evidenceEpisodeIds: [
              ...new Set([...existingBySlug.evidenceEpisodeIds, ...candidate.evidenceEpisodeIds])
            ]
          }
        : candidate;

      const report = evaluateAdmissionGates(this.store, prepared, {
        predecessor: existingBySlug,
        sourceEpisodePolicyKeys: existingBySlug
          ? [existingBySlug.policyKey, episode.policyKey]
          : [episode.policyKey],
        sourceExternalOutcomes: allOutcomes,
        hasVerifiedUserSteering: analysis.hasUserCorrection,
        maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche,
        allowedScriptedToolBinaries: this.config.security.allowedScriptedToolBinaries
      });

      if (!report.admitted) {
        rejectedReports.push(report);
        continue;
      }

      const toPersist: DualLayerAsset = {
        ...prepared,
        status: report.assignedStatus ?? "shadow"
      };
      const saved = this.store.upsertAsset(toPersist, {
        changeReason: existingBySlug ? `consolidate_update:${episodeId}` : `consolidate_new:${episodeId}`,
        admissionReport: report,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
      });
      admittedAssetIds.push(saved.asset.assetId);
      evictedAssetIds.push(...saved.evictedAssetIds);
    }

    // 5b. Apply Layer II-only HostOverlay updates onto matching existing assets WITHOUT mutating Layer I portableCore
    for (const upd of overlayUpdates) {
      const existing = this.store.getAssetBySlug(episode.projectId, upd.targetSlug, "strategy_gene");
      if (!existing) continue;
      const merged: DualLayerAsset = {
        ...existing,
        version: existing.version + 1,
        hostOverlays: {
          ...existing.hostOverlays,
          [upd.hostId]: upd.overlay
        },
        evidenceEpisodeIds: [...new Set([...existing.evidenceEpisodeIds, episodeId])],
        updatedAt: Date.now()
      };
      const report = evaluateAdmissionGates(this.store, merged, {
        predecessor: existing,
        isDriftOrPatchRepair: true,
        sourceEpisodePolicyKeys: [existing.policyKey, episode.policyKey],
        sourceExternalOutcomes: allOutcomes,
        maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
      });
      if (!report.admitted) {
        rejectedReports.push(report);
        continue;
      }
      const saved = this.store.upsertAsset(
        { ...merged, status: existing.status },
        {
          changeReason: `host_overlay_update:${upd.hostId}:${episodeId}`,
          diff: { hostOverlayUpdated: upd.hostId },
          admissionReport: report,
          maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
        }
      );
      admittedAssetIds.push(saved.asset.assetId);
    }

    // 6. Sync human-readable `~/.rsion/` mirror OUTSIDE any SQLite transaction
    const mutated = admittedAssetIds.length > 0 || evictedAssetIds.length > 0 || roversiMutated;
    if (mutated && this.syncMirror) {
      this.store.syncMirrorForProject(episode.projectId);
    }

    const finalState =
      hitBudgetCap && admittedAssetIds.length === 0 ? "skipped_budget" : "completed";
    this.store.closeEpisode(episodeId, {
      frictionScore: analysis.score,
      reflectionState: finalState
    });

    return {
      episodeId,
      projectId: episode.projectId,
      frictionScore: analysis.score,
      reflectionState: finalState,
      finalOutcome: verifyRes.finalOutcome,
      admittedAssetIds,
      evictedAssetIds,
      rejectedReports,
      totalCostUsd,
      needsProjectInvalidation: mutated
    };
  }
}
