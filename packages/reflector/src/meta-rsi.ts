import type { CloudRouter } from "@rsion/cloud-router";
import type { RsionStore } from "@rsion/storage";
import {
  MetaReviewWireSchema,
  generateId,
  type MetaPolicy,
  type MetaPolicyComponent
} from "@rsion/uhal";
import { analyzeEpisodeFriction } from "./friction.js";

export const DEFAULT_META_POLICY_CONFIGS: Readonly<
  Record<MetaPolicyComponent, Record<string, number>>
> = Object.freeze({
  analyzer: { frictionThresholdTier1: 25, frictionThresholdTier2: 65, noiseTokenThreshold: 3000 },
  distiller: { minGeneConfidence: 0.75, minSkillSteps: 2, maxDeadEnds: 8 },
  retriever: { bm25Weight: 0.4, statusWeight: 0.25, confidenceWeight: 0.2, recencyWeight: 0.15 },
  verifier: { minPassConfidence: 0.6, revertOverrideThreshold: 0.7, failOverrideThreshold: 0.75 },
  patcher: { minSkipRatio: 0.5, minFailCount: 1, maxPatchedSteps: 3 }
});

export function ensureDefaultMetaPolicies(store: RsionStore): MetaPolicy[] {
  const components: MetaPolicyComponent[] = [
    "analyzer",
    "distiller",
    "retriever",
    "verifier",
    "patcher"
  ];
  const now = Date.now();
  const active: MetaPolicy[] = [];

  for (const comp of components) {
    const existing = store.getActiveMetaPolicy(comp);
    if (existing) {
      active.push(existing);
      continue;
    }
    const policy: MetaPolicy = {
      policyId: generateId(`mp_${comp}`),
      component: comp,
      version: 1,
      status: "active",
      config: { ...DEFAULT_META_POLICY_CONFIGS[comp] },
      evalSummary: { seededDefault: true },
      improverGain: 0,
      createdAt: now
    };
    store.upsertMetaPolicy(policy);
    active.push(policy);
  }
  return active;
}

export interface ShadowReplayEvalResult {
  readonly component: MetaPolicyComponent;
  readonly baselinePolicyVersion: number;
  readonly candidateVersion: number;
  readonly episodesEvaluated: number;
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly improverGain: number;
  readonly promoted: boolean;
  readonly policy: MetaPolicy;
}

function scoreConfigOnHistoricalEpisodes(
  store: RsionStore,
  component: MetaPolicyComponent,
  config: Record<string, unknown>,
  projectId: string
): { score: number; episodesEvaluated: number } {
  const episodes = store.listProjectEpisodes(projectId, 30);
  if (episodes.length === 0) {
    return { score: 0, episodesEvaluated: 0 };
  }

  let totalScore = 0;
  for (const ep of episodes) {
    const events = store.getEpisodeEvents(ep.episodeId);
    const outcomes = store.getExternalOutcomes(ep.episodeId);
    const analysis = analyzeEpisodeFriction(events, outcomes);
    const hasPass = outcomes.some((o) => o.outcome === "verified_pass");
    const hasFail = outcomes.some((o) => o.outcome === "verified_fail" || o.outcome === "reverted");

    switch (component) {
      case "analyzer": {
        const t1 = Number(config["frictionThresholdTier1"] ?? 25);
        // Good analyzer triggers reflection on high-friction/recovery episodes and skips trivial 0-friction episodes
        const wouldTrigger = analysis.score >= t1;
        const valuable = analysis.hasErrorRecovery || analysis.hasUserCorrection || analysis.isMultiStepVerified;
        if (wouldTrigger && valuable) totalScore += 1.0;
        else if (!wouldTrigger && !valuable) totalScore += 0.8;
        else if (wouldTrigger && !valuable) totalScore -= 0.5; // wasted cloud spend
        else totalScore -= 0.8; // missed valuable learning
        break;
      }
      case "retriever": {
        const bm25W = Number(config["bm25Weight"] ?? 0.4);
        const statusW = Number(config["statusWeight"] ?? 0.25);
        const confW = Number(config["confidenceWeight"] ?? 0.2);
        const recW = Number(config["recencyWeight"] ?? 0.15);
        const weightSum = bm25W + statusW + confW + recW;
        // Penalize unnormalized or extreme weights; reward balanced precision favoring proven/verified assets
        const balancePenalty = Math.abs(1 - weightSum) * 2;
        const precisionBonus = bm25W * 0.6 + statusW * 0.9 + confW * 0.8 + recW * 0.5;
        totalScore += (hasPass ? 1.0 : hasFail ? 0.2 : 0.5) * precisionBonus - balancePenalty;
        break;
      }
      case "distiller": {
        const minConf = Number(config["minGeneConfidence"] ?? 0.75);
        if (hasPass && minConf >= 0.7 && minConf <= 0.92) totalScore += 1.0;
        else if (minConf < 0.5) totalScore -= 0.6;
        else totalScore += 0.4;
        break;
      }
      case "verifier": {
        const minPass = Number(config["minPassConfidence"] ?? 0.6);
        if (hasPass && minPass >= 0.55 && minPass <= 0.85) totalScore += 1.0;
        else if (minPass < 0.4) totalScore -= 1.0; // too permissive -> sycophancy risk
        else totalScore += 0.5;
        break;
      }
      case "patcher": {
        const minSkip = Number(config["minSkipRatio"] ?? 0.5);
        if (analysis.hasSkillCoverageFailure && minSkip <= 0.6) totalScore += 1.0;
        else if (!analysis.hasSkillCoverageFailure && minSkip >= 0.4) totalScore += 0.7;
        else totalScore += 0.2;
        break;
      }
    }
  }

  return {
    score: Number((totalScore / episodes.length).toFixed(4)),
    episodesEvaluated: episodes.length
  };
}

/**
 * Slow Outer Loop Meta-RSI Shadow Replay Evaluator (TECH_SPEC §9 / PRD §6.3):
 * Compares a candidate meta-component configuration against the active baseline
 * across historical episodes under equal budget. Auto-promotes ONLY when
 * `improverGain >= minPromotionGain` (default 0.03).
 */
export function evaluateMetaPolicyShadowReplay(params: {
  store: RsionStore;
  component: MetaPolicyComponent;
  candidateConfig: Record<string, unknown>;
  projectId: string;
  minPromotionGain?: number;
}): ShadowReplayEvalResult {
  ensureDefaultMetaPolicies(params.store);
  const active = params.store.getActiveMetaPolicy(params.component)!;
  const minGain = params.minPromotionGain ?? 0.03;

  const baseEval = scoreConfigOnHistoricalEpisodes(
    params.store,
    params.component,
    active.config,
    params.projectId
  );
  const candEval = scoreConfigOnHistoricalEpisodes(
    params.store,
    params.component,
    params.candidateConfig,
    params.projectId
  );

  const improverGain = Number((candEval.score - baseEval.score).toFixed(4));
  const promoted = candEval.episodesEvaluated > 0 && improverGain >= minGain;
  const maxVerRow = params.store.db
    .prepare("SELECT COALESCE(MAX(version), 0) AS max_ver FROM meta_policies WHERE component = ?")
    .get(params.component) as { max_ver?: number } | undefined;
  const candidateVersion = Math.max(active.version, Number(maxVerRow?.max_ver ?? 0)) + 1;
  const now = Date.now();

  if (promoted) {
    params.store.upsertMetaPolicy({ ...active, status: "archived" });
  }

  const candidatePolicy: MetaPolicy = {
    policyId: generateId(`mp_${params.component}`),
    component: params.component,
    version: candidateVersion,
    status: promoted ? "active" : "candidate",
    config: params.candidateConfig,
    evalSummary: {
      projectId: params.projectId,
      episodesEvaluated: candEval.episodesEvaluated,
      baselineScore: baseEval.score,
      candidateScore: candEval.score,
      baselineVersion: active.version
    },
    improverGain,
    createdAt: now
  };
  params.store.upsertMetaPolicy(candidatePolicy);

  return {
    component: params.component,
    baselinePolicyVersion: active.version,
    candidateVersion,
    episodesEvaluated: candEval.episodesEvaluated,
    baselineScore: baseEval.score,
    candidateScore: candEval.score,
    improverGain,
    promoted,
    policy: candidatePolicy
  };
}

/**
 * Invokes Tier 2 Cloud Meta-Review to propose a candidate parameter tweak for a meta-component,
 * then validates it deterministically via `evaluateMetaPolicyShadowReplay`.
 */
export async function runMetaRsiCycle(params: {
  store: RsionStore;
  router: CloudRouter;
  component: MetaPolicyComponent;
  projectId: string;
  minPromotionGain?: number;
}): Promise<{ evalResult?: ShadowReplayEvalResult; budgetExceeded: boolean; costUsd: number }> {
  ensureDefaultMetaPolicies(params.store);
  const active = params.store.getActiveMetaPolicy(params.component)!;
  const stats = params.store.getStats({ projectId: params.projectId });

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier2",
    operation: "meta_review",
    projectId: params.projectId,
    systemPrompt:
      "You are RSION's Meta-RSI outer loop optimizer. Propose small, safe numeric tuning adjustments for the requested meta-component.",
    userPrompt: `Component: ${params.component}\nCurrent active config: ${JSON.stringify(active.config)}\nProject stats: ${JSON.stringify(stats)}`,
    wireSchema: MetaReviewWireSchema,
    schemaName: "rsion_meta_review"
  });

  if (!invoke.ok) {
    return {
      budgetExceeded: invoke.reason === "budget_exceeded",
      costUsd: 0
    };
  }

  const proposedConfig: Record<string, unknown> = { ...active.config };
  for (const kv of invoke.result.data.recommendedChanges) {
    const num = Number(kv.value);
    proposedConfig[kv.key] = Number.isFinite(num) ? num : kv.value;
  }

  const evalResult = evaluateMetaPolicyShadowReplay({
    store: params.store,
    component: params.component,
    candidateConfig: proposedConfig,
    projectId: params.projectId,
    minPromotionGain: params.minPromotionGain
  });

  return {
    evalResult,
    budgetExceeded: false,
    costUsd: invoke.result.usage.costUsd
  };
}
