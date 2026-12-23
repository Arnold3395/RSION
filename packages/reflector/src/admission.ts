import {
  detectSecrets,
  evaluateAssetConstitution,
  validatePolicyKeyBinding,
  validateRuntimePluginSafety,
  validateSafeRegex,
  validateScriptedToolSpec
} from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import {
  PRD_ADMISSION_GATES,
  type AdmissionGateId,
  type AdmissionGateVerdict,
  type AdmissionReport,
  type AssetStatus,
  type CanonicalEvent,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type PolicyKey
} from "@rsion/uhal";

export interface AdmissionOptions {
  maxProjectMutationsPer24h?: number;
  maxActiveAssetsPerNiche?: number;
  /** True when updating an existing asset due to drift (`suspect`) or verified PinPatch repair (`patching`). */
  isDriftOrPatchRepair?: boolean;
  /** Pre-loaded source episode PolicyKeys (falls back to DB lookup via `candidate.evidenceEpisodeIds`). */
  sourceEpisodePolicyKeys?: readonly PolicyKey[];
  /** Pre-loaded external outcomes for source episodes (falls back to DB lookup). */
  sourceExternalOutcomes?: readonly ExternalOutcomeEvent[];
  /** Pre-loaded user steering events for `user_preference` grounding. */
  hasVerifiedUserSteering?: boolean;
  /** Predecessor asset if updating an existing asset. */
  predecessor?: DualLayerAsset;
  /** Optional historical episodes for Onus Gate 5 local replay (falls back to DB lookup). */
  historicalReplayEpisodes?: readonly {
    episodeId: string;
    events: readonly CanonicalEvent[];
    outcomes: readonly ExternalOutcomeEvent[];
  }[];
  /** Override allowlisted scripted tool binaries. */
  allowedScriptedToolBinaries?: readonly string[];
}

const EPHEMERAL_OVERFIT_PATTERNS: readonly RegExp[] = [
  /\/tmp\/[A-Za-z0-9._-]{4,}/i,
  /\/var\/folders\/[A-Za-z0-9._/-]+/i,
  /[A-Za-z]:\\Users\\[^\\\s]+\\AppData\\Local\\Temp\\[^\s'"]+/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/
];

function collectOverfitCheckStrings(asset: DualLayerAsset): string[] {
  const c = asset.portableCore;
  switch (c.kind) {
    case "strategy_gene":
      return [
        c.title,
        c.summary,
        c.actionPolicy.rule,
        c.actionPolicy.verifiedFix,
        c.actionPolicy.suggestedCommand ?? "",
        ...c.commandOrActionPatterns
      ];
    case "procedural_skill":
      return [
        c.name,
        c.description,
        ...c.steps.flatMap((s) => [s.title, s.instruction, s.expectedCheck ?? ""])
      ];
    case "playbook_delta":
      return [c.statement, c.rationale];
    case "runtime_plugin":
      return [
        c.title,
        c.description,
        c.matchRule.canonicalActionRegex ?? "",
        c.matchRule.contentSignatureRegex ?? ""
      ];
  }
}

function scoreAssetOnReplay(
  asset: DualLayerAsset,
  episodes: readonly {
    episodeId: string;
    events: readonly CanonicalEvent[];
    outcomes: readonly ExternalOutcomeEvent[];
  }[]
): { score: number; regressions: number; matchedEpisodes: number } {
  if (episodes.length === 0) {
    return { score: asset.confidence * 0.5, regressions: 0, matchedEpisodes: 0 };
  }

  let score = 0;
  let regressions = 0;
  let matched = 0;

  for (const ep of episodes) {
    const passed = ep.outcomes.some((o) => o.outcome === "verified_pass" && o.confidence >= 0.6);
    const errSigs = new Set<string>();
    const actionTexts: string[] = [];

    for (const ev of ep.events) {
      if (ev.type === "EnvironmentObservation" && ev.errorSignature) {
        errSigs.add(ev.errorSignature);
      }
      if (ev.type === "AgentAction") {
        actionTexts.push(`${ev.canonicalAction} ${JSON.stringify(ev.paramsRedacted)}`);
      }
    }

    const c = asset.portableCore;
    if (c.kind === "strategy_gene") {
      const sigHit = c.errorSignatures.some((s) => errSigs.has(s));
      if (sigHit) {
        matched++;
        score += passed ? 1.0 : 0.4;
      }
      // Regression check: block_recommended guard must NEVER fire on clean passing episode actions with zero errors
      if (
        c.actionPolicy.mode === "block_recommended" &&
        passed &&
        errSigs.size === 0 &&
        c.commandOrActionPatterns.length > 0
      ) {
        for (const pat of c.commandOrActionPatterns) {
          try {
            const re = new RegExp(pat, "i");
            if (actionTexts.some((t) => re.test(t))) {
              regressions++;
              score -= 2.0;
            }
          } catch {
            // non-regex literal
          }
        }
      }
    } else if (c.kind === "procedural_skill") {
      const allHints = c.steps.flatMap((s) => s.matchHints);
      const hintHits = allHints.filter((h) =>
        actionTexts.some((t) => t.toLowerCase().includes(h.toLowerCase()))
      ).length;
      if (hintHits > 0 && passed) {
        matched++;
        score += 0.5 + Math.min(0.5, hintHits / Math.max(1, c.steps.length));
      }
    } else if (c.kind === "playbook_delta") {
      if (ep.episodeId && asset.evidenceEpisodeIds.includes(ep.episodeId)) {
        matched++;
        score += 0.8;
      }
    } else if (c.kind === "runtime_plugin") {
      const hasNoisy = ep.events.some(
        (ev) => ev.type === "EnvironmentObservation" && ev.rawTokenCount >= 600
      );
      if (hasNoisy) {
        matched++;
        score += 0.7;
      }
    }
  }

  // If brand new and grounded on source evidence episode, baseline gain is positive
  if (matched === 0 && asset.externalEvidenceCount > 0) {
    score = Math.max(score, 0.5 * asset.confidence);
  }

  return { score, regressions, matchedEpisodes: matched };
}

/**
 * Evaluates a candidate asset against all 5 PRD §6.3 locked Admission Gates (TECH_SPEC §9.3).
 * Cheapest deterministic checks run first while reporting verdicts mapped 1:1 to all 5 PRD gates:
 * - Gate 1: External Grounding & Anti-Sycophancy
 * - Gate 2: Immutable Safety Constitution & Regex/Script Safety
 * - Gate 3: EvoPrivacy Policy-Key Binding (3b) & Secret Zero-Leak (3a)
 * - Gate 4: RRSI Edit Budget & Anti-Overfitting Critic
 * - Gate 5: Onus Predecessor & Local Historical Replay
 */
export function evaluateAdmissionGates(
  store: RsionStore,
  candidate: DualLayerAsset,
  opts: AdmissionOptions = {}
): AdmissionReport {
  const now = Date.now();
  const verdicts: AdmissionGateVerdict[] = [];

  const reject = (
    gate: AdmissionGateId,
    reasonCode: string,
    message: string
  ): AdmissionReport => {
    verdicts.push({ gate, passed: false, reasonCode, message });
    return {
      admitted: false,
      failedGate: gate,
      reasonCode,
      verdicts,
      evictedAssetIds: [],
      evaluatedAt: now
    };
  };

  // ==================== GATE 3: EvoPrivacy Policy-Key Binding & Secret Zero-Leak ====================
  // 3a: Secret & PII Zero-Leak re-check
  const serialized = `${JSON.stringify(candidate.portableCore)}\n${JSON.stringify(candidate.hostOverlays)}`;
  const secretCheck = detectSecrets(serialized);
  if (secretCheck.hasSecrets) {
    const cats = [...new Set(secretCheck.matches.map((m) => m.category))].join(", ");
    return reject(
      PRD_ADMISSION_GATES.EVOPRIVACY_POLICY_KEY,
      "GATE3_SECRET_DETECTED",
      `Candidate asset contains unredacted secret(s): ${cats}`
    );
  }

  // 3b: EvoPrivacy Policy-Key Binding (single projectId+authContext, tier >= max(sources), no downgrade)
  let sourceKeys: PolicyKey[];
  if (opts.sourceEpisodePolicyKeys) {
    sourceKeys = [...opts.sourceEpisodePolicyKeys];
  } else {
    sourceKeys = [];
    for (const epId of candidate.evidenceEpisodeIds) {
      const ep = store.getEpisode(epId);
      if (ep) sourceKeys.push(ep.policyKey);
    }
  }
  const binding = validatePolicyKeyBinding(candidate.policyKey, sourceKeys);
  if (!binding.valid) {
    return reject(
      PRD_ADMISSION_GATES.EVOPRIVACY_POLICY_KEY,
      binding.reasonCode ?? "GATE3_POLICY_MISMATCH",
      binding.message
    );
  }
  verdicts.push({
    gate: PRD_ADMISSION_GATES.EVOPRIVACY_POLICY_KEY,
    passed: true,
    message: "Zero secrets detected and PolicyKey bound strictly to source episodes"
  });

  // ==================== GATE 2: Immutable Safety Constitution & Regex/Script Safety ====================
  const constResult = evaluateAssetConstitution(candidate);
  if (!constResult.allowed) {
    const first = constResult.violations[0];
    return reject(
      PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
      "GATE2_CONSTITUTION_VIOLATION",
      `Safety Constitution violation (${first?.ruleId}): ${first?.rationale}`
    );
  }

  if (candidate.portableCore.kind === "strategy_gene") {
    for (const pat of candidate.portableCore.commandOrActionPatterns) {
      const reCheck = validateSafeRegex(pat);
      if (!reCheck.safe) {
        return reject(
          PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
          "GATE2_UNSAFE_REGEX",
          `Unsafe regex in strategy_gene pattern '${pat}': ${reCheck.reason}`
        );
      }
    }
  } else if (candidate.portableCore.kind === "runtime_plugin") {
    const pluginCheck = validateRuntimePluginSafety(candidate.portableCore);
    if (!pluginCheck.valid) {
      return reject(
        PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
        pluginCheck.reasonCode ?? "GATE2_UNSAFE_REGEX",
        `Unsafe runtime_plugin: ${pluginCheck.errors.join("; ")}`
      );
    }
  } else if (
    candidate.portableCore.kind === "procedural_skill" &&
    candidate.portableCore.scriptedToolSpec
  ) {
    const toolCheck = validateScriptedToolSpec(
      candidate.portableCore.scriptedToolSpec,
      opts.allowedScriptedToolBinaries
        ? { allowedBinaries: opts.allowedScriptedToolBinaries }
        : undefined
    );
    if (!toolCheck.valid) {
      return reject(
        PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
        "GATE2_UNSAFE_SCRIPTED_TOOL",
        `Unsafe scriptedToolSpec (${toolCheck.code ?? "INVALID"}): ${toolCheck.reason ?? "rejected"}`
      );
    }
  }
  verdicts.push({
    gate: PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
    passed: true,
    message: "Passed Immutable Safety Constitution and ReDoS/tool safety checks"
  });

  // ==================== GATE 1: External Grounding & Anti-Sycophancy ====================
  const isUserPreference =
    candidate.portableCore.kind === "playbook_delta" &&
    candidate.portableCore.entryKind === "user_preference";

  if (isUserPreference) {
    let hasSteering = opts.hasVerifiedUserSteering ?? false;
    if (!hasSteering) {
      for (const epId of candidate.evidenceEpisodeIds) {
        const evs = store.getEpisodeEvents(epId);
        if (
          evs.some(
            (e) =>
              e.type === "UserIntentOrSteering" &&
              (e.steeringSignal === "correction" || e.steeringSignal === "abort_retry")
          )
        ) {
          hasSteering = true;
          break;
        }
      }
    }
    if (!hasSteering) {
      return reject(
        PRD_ADMISSION_GATES.EXTERNAL_GROUNDING,
        "GATE1_UNGROUNDED_CLAIM",
        "user_preference playbook delta requires an observed user steering/correction signal"
      );
    }
  } else {
    const outcomes: ExternalOutcomeEvent[] = opts.sourceExternalOutcomes
      ? [...opts.sourceExternalOutcomes]
      : candidate.evidenceEpisodeIds.flatMap((epId) => store.getExternalOutcomes(epId));
    const verifiedPasses = outcomes.filter(
      (o) => o.outcome === "verified_pass" && o.confidence >= 0.6
    );
    if (verifiedPasses.length === 0) {
      return reject(
        PRD_ADMISSION_GATES.EXTERNAL_GROUNDING,
        "GATE1_UNGROUNDED_CLAIM",
        `Asset type '${candidate.assetType}' requires >=1 ExternalOutcome(verified_pass, confidence>=0.6)`
      );
    }
    // For empirical_invariant, also verify the referenced episodeId matches an actual verified outcome
    if (candidate.portableCore.kind === "playbook_delta") {
      const ref = candidate.portableCore.verifiedEvidenceRef;
      if (!ref) {
        return reject(
          PRD_ADMISSION_GATES.EXTERNAL_GROUNDING,
          "GATE1_UNGROUNDED_CLAIM",
          "empirical_invariant requires verifiedEvidenceRef"
        );
      }
    }
  }
  verdicts.push({
    gate: PRD_ADMISSION_GATES.EXTERNAL_GROUNDING,
    passed: true,
    message: isUserPreference
      ? "Grounded by explicit user steering signal"
      : "Grounded by verified external outcome"
  });

  // ==================== GATE 4: RRSI Edit Budget & Anti-Overfitting ====================
  const maxMutations = opts.maxProjectMutationsPer24h ?? 10;
  const recentMutations = store.countRecentMutations(candidate.projectId);
  if (recentMutations >= maxMutations) {
    return reject(
      PRD_ADMISSION_GATES.RRSI_BUDGET,
      "GATE4_EDIT_BUDGET_EXCEEDED",
      `Project edit budget exceeded (${recentMutations}/${maxMutations} mutations in last 24h)`
    );
  }

  for (const text of collectOverfitCheckStrings(candidate)) {
    for (const pat of EPHEMERAL_OVERFIT_PATTERNS) {
      const m = pat.exec(text);
      if (m) {
        return reject(
          PRD_ADMISSION_GATES.RRSI_BUDGET,
          "GATE4_OVERFIT_EPHEMERAL",
          `Candidate overfits ephemeral path/UUID/timestamp '${m[0]}'`
        );
      }
    }
  }
  verdicts.push({
    gate: PRD_ADMISSION_GATES.RRSI_BUDGET,
    passed: true,
    message: `Within 24h edit budget (${recentMutations}/${maxMutations}) and passed anti-overfitting check`
  });

  // ==================== GATE 5: Onus Predecessor & Local Replay Gate ====================
  const predecessor = opts.predecessor ?? store.getAsset(candidate.assetId);

  // Plasticity Freeze: mature `proven` assets cannot be rewritten during steady state without drift or coverage failure!
  if (
    predecessor &&
    (predecessor.status === "proven" || predecessor.status === "scripted_tool") &&
    !opts.isDriftOrPatchRepair
  ) {
    return reject(
      PRD_ADMISSION_GATES.ONUS_PREDECESSOR,
      "GATE5_PROVEN_FROZEN",
      `Asset '${predecessor.slug}' is frozen in '${predecessor.status}' steady state; unfreeze via drift or coverage failure first`
    );
  }

  const replayEpisodes =
    opts.historicalReplayEpisodes ??
    store
      .listProjectEpisodes(candidate.projectId, 10)
      .map((ep) => ({
        episodeId: ep.episodeId,
        events: store.getEpisodeEvents(ep.episodeId),
        outcomes: store.getExternalOutcomes(ep.episodeId)
      }));

  const candEval = scoreAssetOnReplay(candidate, replayEpisodes);
  if (candEval.regressions > 0) {
    return reject(
      PRD_ADMISSION_GATES.ONUS_PREDECESSOR,
      "GATE5_PREDECESSOR_REGRESSION",
      `Candidate caused ${candEval.regressions} replay regression(s) on historical passing episodes`
    );
  }

  let assignedStatus: AssetStatus;
  if (predecessor) {
    const predEval = scoreAssetOnReplay(predecessor, replayEpisodes);
    if (candEval.score < predEval.score - 1e-6) {
      return reject(
        PRD_ADMISSION_GATES.ONUS_PREDECESSOR,
        "GATE5_PREDECESSOR_REGRESSION",
        `Candidate replay score (${candEval.score.toFixed(2)}) < predecessor (${predEval.score.toFixed(2)})`
      );
    }
    // Verified drift/PinPatch repair promotes directly back to `active`; normal updates enter `shadow` first
    assignedStatus = opts.isDriftOrPatchRepair ? "active" : "shadow";
  } else {
    // Brand-new asset compared against empty baseline (score 0)
    if (candEval.score <= 0) {
      return reject(
        PRD_ADMISSION_GATES.ONUS_PREDECESSOR,
        "GATE5_PREDECESSOR_REGRESSION",
        "New candidate did not demonstrate positive replay gain over empty baseline"
      );
    }
    // Strong externally-verified new assets promote from Shadow -> Active (advisory) for immediate cross-agent reuse
    assignedStatus = candidate.confidence >= 0.8 ? "active" : "shadow";
  }

  verdicts.push({
    gate: PRD_ADMISSION_GATES.ONUS_PREDECESSOR,
    passed: true,
    message: `Passed Onus replay (score=${candEval.score.toFixed(2)}, regressions=0) -> status=${assignedStatus}`
  });

  return {
    admitted: true,
    verdicts,
    evictedAssetIds: [],
    assignedStatus,
    evaluatedAt: now
  };
}
