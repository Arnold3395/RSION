import type {
  ActionCategory,
  AgentActionEvent,
  CanonicalEvent,
  EnvironmentObservationEvent,
  ExternalOutcomeEvent,
  InterventionTelemetryEvent,
  UserIntentOrSteeringEvent
} from "@rsion/uhal";

export type FrictionReason =
  | "error_retry_recovery"
  | "user_correction_steering"
  | "multistep_verified_pass"
  | "skill_coverage_failure"
  | "oversized_noisy_observation";

export interface ErrorRecoveryChain {
  readonly actionCategory: ActionCategory;
  readonly errorSignature: string;
  readonly failedAction: AgentActionEvent;
  readonly failedObservation: EnvironmentObservationEvent;
  readonly recoveredAction?: AgentActionEvent;
  readonly recoveredObservation?: EnvironmentObservationEvent;
  readonly failureDomain: "portable_core" | "host_overlay";
}

export interface FrictionAnalysis {
  readonly score: number;
  readonly reasons: readonly FrictionReason[];
  readonly hasErrorRecovery: boolean;
  readonly hasUserCorrection: boolean;
  readonly isMultiStepVerified: boolean;
  readonly hasSkillCoverageFailure: boolean;
  readonly hasOversizedNoisyOutput: boolean;
  readonly actionCount: number;
  readonly recoveryChains: readonly ErrorRecoveryChain[];
  readonly userCorrections: readonly UserIntentOrSteeringEvent[];
  readonly failingSkillAssetIds: readonly string[];
  readonly noisyObservations: readonly {
    action: AgentActionEvent;
    observation: EnvironmentObservationEvent;
  }[];
}

export interface FrictionThresholds {
  tier1?: number;
  tier2?: number;
}

const HOST_OVERLAY_ERROR_PATTERNS: readonly RegExp[] = [
  /\bunknown\s+tool\b/i,
  /\btool\s+['"`]?[a-z0-9_.-]+['"`]?\s+not\s+found\b/i,
  /\binvalid\s+(tool\s+)?arguments?\b/i,
  /\bmissing\s+required\s+(?:parameter|property|argument|field)\b/i,
  /\bunexpected\s+(?:parameter|property|argument)\b/i,
  /\bjson\s*(?:parse|syntax)\s*error\b/i,
  /\bschema\s+validation\s+failed\s+for\s+tool\b/i
];

/**
 * Failure Decoupler (TECH_SPEC §9.2):
 * Separates host/model tool-calling format mistakes (Layer II HostOverlay)
 * from true project/domain invariants (Layer I PortableCore).
 */
export function factorFailureDomain(
  _action: AgentActionEvent | undefined,
  observation: EnvironmentObservationEvent
): "portable_core" | "host_overlay" {
  const snippet = observation.outputSnippetRedacted ?? "";
  for (const re of HOST_OVERLAY_ERROR_PATTERNS) {
    if (re.test(snippet)) {
      return "host_overlay";
    }
  }
  return "portable_core";
}

function isLowSignalNoisyOutput(obs: EnvironmentObservationEvent): boolean {
  const text = obs.outputSnippetRedacted;
  if (obs.rawTokenCount <= 1200) return false;
  if (!text) return obs.rawTokenCount > 3000;
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 10) return obs.rawTokenCount > 3000;
  const unique = new Set(lines.map((l) => l.trim()));
  const uniqueRatio = unique.size / lines.length;
  // Highly repetitive multi-line trace/log flood (e.g. piped via head/tail): catch from >=1200 tokens
  if (lines.length >= 20 && uniqueRatio < 0.35) {
    return true;
  }
  // General oversized low-signal output threshold (>3000 tokens)
  return obs.rawTokenCount > 3000 && (uniqueRatio < 0.5 || obs.rawTokenCount > 5000);
}

/**
 * Tier 0 ($0 local deterministic) Episode Segmenter & Friction Scorer (TECH_SPEC §9.1).
 * Exact scoring weights:
 * - Error -> retry -> verified_pass: +40
 * - Explicit/implicit user correction (`correction` | `abort_retry`): +50
 * - Multi-step tool sequence (>= 5 actions) with `verified_pass`: +30
 * - Active skill hit with failed step or followedRatio < 0.6: +45
 * - Oversized noisy observation (> 3000 tokens & low signal): +25
 * Clean 1-2 turn Q&A scores 0 -> skipped at $0 cloud cost!
 */
export function analyzeEpisodeFriction(
  events: readonly CanonicalEvent[],
  outcomes: readonly ExternalOutcomeEvent[]
): FrictionAnalysis {
  const actionsById = new Map<string, AgentActionEvent>();
  const paired: Array<{ action?: AgentActionEvent; obs: EnvironmentObservationEvent }> = [];
  const userCorrections: UserIntentOrSteeringEvent[] = [];
  const failingSkillIds = new Set<string>();
  const latestCoverageBySkill = new Map<string, NonNullable<InterventionTelemetryEvent["coverageSteps"]>>();
  const failedSkillSteps = new Set<string>();
  let actionCount = 0;

  for (const ev of events) {
    switch (ev.type) {
      case "AgentAction":
        actionCount++;
        actionsById.set(ev.actionId, ev);
        break;
      case "EnvironmentObservation":
        paired.push({ action: actionsById.get(ev.actionId), obs: ev });
        break;
      case "UserIntentOrSteering":
        if (ev.steeringSignal === "correction" || ev.steeringSignal === "abort_retry") {
          userCorrections.push(ev);
        }
        break;
      case "InterventionTelemetry": {
        const steps = ev.coverageSteps;
        if (steps && steps.length > 0) {
          if (steps.some((s) => s.state === "failed")) {
            failedSkillSteps.add(ev.assetId);
          }
          latestCoverageBySkill.set(ev.assetId, steps);
        }
        break;
      }
      default:
        break;
    }
  }

  for (const assetId of failedSkillSteps) {
    failingSkillIds.add(assetId);
  }
  for (const [assetId, steps] of latestCoverageBySkill.entries()) {
    if (steps.length === 0) continue;
    const followed = steps.filter((s) => s.state === "followed").length;
    if (followed / steps.length < 0.6) {
      failingSkillIds.add(assetId);
    }
  }

  const hasVerifiedPass = outcomes.some(
    (o) => o.outcome === "verified_pass" && o.confidence >= 0.6
  );

  // Extract error -> retry -> recovery chains
  const recoveryChains: ErrorRecoveryChain[] = [];
  const seenErrorSigs = new Set<string>();
  for (let i = 0; i < paired.length; i++) {
    const entry = paired[i]!;
    if (
      (entry.obs.status === "error" || entry.obs.status === "timeout") &&
      entry.action &&
      entry.obs.errorSignature
    ) {
      const sig = entry.obs.errorSignature;
      // Look ahead for a subsequent successful observation in the same category or overall verified_pass
      let recovery: { action?: AgentActionEvent; obs: EnvironmentObservationEvent } | undefined;
      for (let j = i + 1; j < paired.length; j++) {
        const later = paired[j]!;
        if (
          later.obs.status === "ok" &&
          (!later.action || later.action.actionCategory === entry.action.actionCategory)
        ) {
          recovery = later;
          break;
        }
      }
      if ((recovery || hasVerifiedPass) && !seenErrorSigs.has(sig)) {
        seenErrorSigs.add(sig);
        recoveryChains.push({
          actionCategory: entry.action.actionCategory,
          errorSignature: sig,
          failedAction: entry.action,
          failedObservation: entry.obs,
          recoveredAction: recovery?.action,
          recoveredObservation: recovery?.obs,
          failureDomain: factorFailureDomain(entry.action, entry.obs)
        });
      }
    }
  }

  const noisyObservations: Array<{
    action: AgentActionEvent;
    observation: EnvironmentObservationEvent;
  }> = [];
  for (const entry of paired) {
    if (entry.action && isLowSignalNoisyOutput(entry.obs)) {
      noisyObservations.push({ action: entry.action, observation: entry.obs });
    }
  }

  const hasErrorRecovery = recoveryChains.length > 0 && hasVerifiedPass;
  const hasUserCorrection = userCorrections.length > 0;
  const isMultiStepVerified = actionCount >= 5 && hasVerifiedPass;
  const hasSkillCoverageFailure = failingSkillIds.size > 0;
  const hasOversizedNoisyOutput = noisyObservations.length > 0;

  let score = 0;
  const reasons: FrictionReason[] = [];
  if (hasErrorRecovery) {
    score += 40;
    reasons.push("error_retry_recovery");
  }
  if (hasUserCorrection) {
    score += 50;
    reasons.push("user_correction_steering");
  }
  if (isMultiStepVerified) {
    score += 30;
    reasons.push("multistep_verified_pass");
  }
  if (hasSkillCoverageFailure) {
    score += 45;
    reasons.push("skill_coverage_failure");
  }
  if (hasOversizedNoisyOutput) {
    score += 25;
    reasons.push("oversized_noisy_observation");
  }

  return {
    score: Math.min(100, score),
    reasons,
    hasErrorRecovery,
    hasUserCorrection,
    isMultiStepVerified,
    hasSkillCoverageFailure,
    hasOversizedNoisyOutput,
    actionCount,
    recoveryChains,
    userCorrections,
    failingSkillAssetIds: [...failingSkillIds],
    noisyObservations
  };
}

export function selectReflectionTier(
  analysis: FrictionAnalysis,
  thresholds: FrictionThresholds = {}
): "skip" | "tier1" | "tier2" {
  const t1 = thresholds.tier1 ?? 25;
  const t2 = thresholds.tier2 ?? 65;
  if (analysis.score < t1) return "skip";
  if (
    analysis.score >= t2 ||
    analysis.isMultiStepVerified ||
    analysis.hasSkillCoverageFailure
  ) {
    return "tier2";
  }
  return "tier1";
}
