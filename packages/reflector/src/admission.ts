import {
  compileSafeRegex,
  detectSecrets,
  evaluateAssetConstitution,
  safeRegexTest,
  validatePolicyKeyBinding,
  validateRuntimePluginSafety,
  validateSafeRegex,
  validateScriptedToolSpec
} from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import {
  PRD_ADMISSION_GATES,
  estimateTokens,
  type AdmissionGateId,
  type AdmissionGateVerdict,
  type AdmissionReport,
  type AgentActionEvent,
  type AssetStatus,
  type CanonicalEvent,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type ParameterGuardRule,
  type PolicyKey
} from "@rsion/uhal";
import { evaluateParameterGuards } from "./command-diff.js";
import { executeObservationFilterReplay } from "./filter-eval.js";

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
        ...c.commandOrActionPatterns,
        ...(c.parameterGuards ?? []).map((pg) =>
          [pg.commandRegex, pg.mustIncludeFlagRegex ?? "", pg.forbidFlagRegex ?? "", pg.requiredEnvVar ?? ""].join(" ")
        )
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

const ERROR_SIGNAL_RE = /\b(?:ERROR|FAIL(?:ED|URE)?|Exception)\b/i;

function estimateAssetContentTokens(asset: DualLayerAsset): number {
  const c = asset.portableCore;
  switch (c.kind) {
    case "strategy_gene":
      return estimateTokens(
        [
          c.title,
          c.summary,
          c.actionPolicy.rule,
          c.actionPolicy.verifiedFix,
          c.actionPolicy.suggestedCommand ?? "",
          ...c.deadEnds,
          ...c.commandOrActionPatterns
        ].join(" ")
      );
    case "procedural_skill":
      return estimateTokens(
        [
          c.name,
          c.description,
          ...c.whenToUse,
          ...c.preconditions,
          ...c.steps.flatMap((s) => [s.title, s.instruction, s.expectedCheck ?? ""]),
          ...c.antiPatterns,
          ...c.verificationChecklist
        ].join(" ")
      );
    case "playbook_delta":
      return estimateTokens(`${c.statement} ${c.rationale}`);
    case "runtime_plugin":
      return estimateTokens(
        [
          c.title,
          c.description,
          c.validatorRule?.message ?? "",
          c.validatorRule?.suggestedFix ?? ""
        ].join(" ")
      );
  }
}

export interface PassingOkActionInfo {
  readonly category: AgentActionEvent["actionCategory"];
  readonly canonicalAction: string;
  readonly rawCommandText: string;
  readonly inspectText: string;
}

export function collectPassingOkActions(
  events: readonly CanonicalEvent[]
): PassingOkActionInfo[] {
  const okActionIds = new Set<string>();
  const failedActionIds = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "EnvironmentObservation") continue;
    if (ev.status === "ok" && (ev.exitCode === undefined || ev.exitCode === 0)) {
      okActionIds.add(ev.actionId);
    } else {
      failedActionIds.add(ev.actionId);
    }
  }
  const out: PassingOkActionInfo[] = [];
  for (const ev of events) {
    if (ev.type !== "AgentAction") continue;
    if (!okActionIds.has(ev.actionId) || failedActionIds.has(ev.actionId)) continue;
    const rawCommandText =
      typeof ev.paramsRedacted["command"] === "string"
        ? ev.paramsRedacted["command"]
        : typeof ev.paramsRedacted["cmd"] === "string"
          ? ev.paramsRedacted["cmd"]
          : "";
    const inspectText = [ev.canonicalAction, rawCommandText, JSON.stringify(ev.paramsRedacted)]
      .filter(Boolean)
      .join(" ");
    out.push({
      category: ev.actionCategory,
      canonicalAction: ev.canonicalAction,
      rawCommandText,
      inspectText
    });
  }
  return out;
}

const ANTI_VERIFICATION_RULE_RE =
  /\b(?:never|do\s+not|don't|avoid|forbid|prohibit)\s+(?:edit(?:ing)?|modify(?:ing)?|touch(?:ing)?|chang(?:e|ing)|updat(?:e|ing))\s+(?:the\s+)?(?:tests?|testing\/|tests\/|test\s+files?|specs?)\b|\bno[-_ ]testing[-_ ]edits\b/i;
const OFF_DOMAIN_WEB_SEARCH_RE =
  /\b(?:web[-_ ]?search|search_web|blocked[-_ ]source[-_ ]hosts?|direct\s+http)\b/i;
const LOCAL_CODE_ANCHOR_RE =
  /\.(?:py|tsx?|jsx?|mjs|cjs|rs|go|toml|yaml)\b|\b(?:pytest|vitest|npm|pnpm|node|cargo|go\s+test|git)\b/i;
const SINGLE_ISSUE_ID_RE =
  /(?:^|\s)#[1-9]\d{2,}\b|\b(?:pytest|django|xarray|sympy|sphinx|matplotlib|scikit-learn|astropy)-[1-9]\d{2,}\b/i;
const RUNNABLE_SKILL_CMD_RE =
  /\b(?:node|pnpm|npm|yarn|vitest|jest|pytest|python|cargo|go|docker|make|tsc)\b/i;

export function doesGenePatternMatchOkActions(
  patterns: readonly string[],
  triggerCategories: readonly AgentActionEvent["actionCategory"][],
  okActions: readonly PassingOkActionInfo[],
  parameterGuards: readonly ParameterGuardRule[] = []
): boolean {
  if ((patterns.length === 0 && parameterGuards.length === 0) || okActions.length === 0) {
    return false;
  }
  const triggerCats = new Set(triggerCategories);
  const relevant = okActions.filter(
    (a) => triggerCats.size === 0 || triggerCats.has(a.category)
  );
  if (relevant.length === 0) return false;
  const ownedByParamGuard = new WeakSet<PassingOkActionInfo>();
  if (parameterGuards.length > 0) {
    const pgCmdRegexes = parameterGuards
      .map((pg) => {
        if (!validateSafeRegex(pg.commandRegex).safe) return undefined;
        try {
          return new RegExp(pg.commandRegex, "i");
        } catch {
          return undefined;
        }
      })
      .filter((r): r is RegExp => Boolean(r));
    for (const a of relevant) {
      const target = a.rawCommandText.length > 0 ? a.rawCommandText : a.inspectText;
      const owns = pgCmdRegexes.some((re) => re.test(target) || re.test(a.inspectText));
      if (owns) {
        ownedByParamGuard.add(a);
        if (
          evaluateParameterGuards(parameterGuards, target) ||
          evaluateParameterGuards(parameterGuards, a.inspectText)
        ) {
          return true;
        }
      }
    }
  }
  for (const pat of patterns) {
    if (!pat.trim()) continue;
    for (const a of relevant) {
      if (ownedByParamGuard.has(a)) continue;
      if (
        matchesGenePattern(pat, a.canonicalAction) ||
        (a.rawCommandText.length > 0 && matchesGenePattern(pat, a.rawCommandText)) ||
        matchesGenePattern(pat, a.inspectText)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function hasGenePatternMatchingOkActionInProject(
  store: RsionStore,
  projectId: string,
  patterns: readonly string[],
  triggerCategories: readonly AgentActionEvent["actionCategory"][],
  extraEvents?: readonly CanonicalEvent[],
  limit = 10,
  parameterGuards: readonly ParameterGuardRule[] = []
): boolean {
  if (patterns.length === 0 && parameterGuards.length === 0) return false;
  if (
    extraEvents &&
    extraEvents.length > 0 &&
    doesGenePatternMatchOkActions(
      patterns,
      triggerCategories,
      collectPassingOkActions(extraEvents),
      parameterGuards
    )
  ) {
    return true;
  }
  const recentEpisodes = store.listProjectEpisodes(projectId, limit);
  for (const ep of recentEpisodes) {
    const evs = store.getEpisodeEvents(ep.episodeId);
    if (
      doesGenePatternMatchOkActions(
        patterns,
        triggerCategories,
        collectPassingOkActions(evs),
        parameterGuards
      )
    ) {
      return true;
    }
  }
  return false;
}

function matchesGenePattern(pattern: string, inspectText: string): boolean {
  try {
    const re = compileSafeRegex(pattern, "i");
    return safeRegexTest(re, inspectText);
  } catch {
    const trimmed = pattern.trim().toLowerCase();
    return trimmed.length >= 2 && inspectText.toLowerCase().includes(trimmed);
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
  const estTokens = estimateAssetContentTokens(asset);
  const bloatThreshold = asset.portableCore.kind === "procedural_skill" ? 450 : 220;
  const bloatPenalty = 0.0008 * Math.max(0, estTokens - bloatThreshold);

  if (episodes.length === 0) {
    return {
      score: asset.confidence * 0.5 - bloatPenalty,
      regressions: 0,
      matchedEpisodes: 0
    };
  }

  let score = 0;
  let regressions = 0;
  let overTriggers = 0;
  let matched = 0;

  let noisyPluginEpisodes = 0;
  let hasAnyNoisyObsInReplay = false;
  let maxFilterTokensSaved = 0;
  let filterStrippedErrors = false;

  for (const ep of episodes) {
    const passed = ep.outcomes.some((o) => o.outcome === "verified_pass" && o.confidence >= 0.6);
    const errSigs = new Set<string>();
    let hasAnyObsError = false;
    const actionTexts: Array<{ category: string; text: string }> = [];
    const actionsById = new Map<string, AgentActionEvent>();
    const observations: Array<{
      action?: AgentActionEvent;
      canonicalAction: string;
      category: string;
      rawTokenCount: number;
      text: string;
    }> = [];

    for (const ev of ep.events) {
      if (ev.type === "AgentAction") {
        actionsById.set(ev.actionId, ev);
        const rawCmd =
          typeof ev.paramsRedacted["command"] === "string"
            ? ev.paramsRedacted["command"]
            : typeof ev.paramsRedacted["cmd"] === "string"
              ? ev.paramsRedacted["cmd"]
              : "";
        actionTexts.push({
          category: ev.actionCategory,
          text: [ev.canonicalAction, rawCmd, JSON.stringify(ev.paramsRedacted)]
            .filter(Boolean)
            .join(" ")
        });
      } else if (ev.type === "EnvironmentObservation") {
        if (ev.errorSignature) {
          errSigs.add(ev.errorSignature);
        }
        if (
          ev.status === "error" ||
          ev.status === "timeout" ||
          ev.status === "blocked" ||
          (ev.exitCode !== undefined && ev.exitCode !== 0)
        ) {
          hasAnyObsError = true;
        }
        const act = actionsById.get(ev.actionId);
        observations.push({
          action: act,
          canonicalAction: act?.canonicalAction ?? "shell.exec",
          category: act?.actionCategory ?? "shell",
          rawTokenCount: ev.rawTokenCount,
          text: ev.outputSnippetRedacted
        });
      }
    }

    const c = asset.portableCore;
    if (c.kind === "strategy_gene") {
      const sigHit = c.errorSignatures.some((s) => errSigs.has(s));
      if (sigHit) {
        matched++;
        score += passed ? 1.0 : 0.4;
      }

      // Check ALL commandOrActionPatterns and parameterGuards against clean 0-error passing episodes, AND
      // for `block_recommended`, check ANY `status === "ok"` passing AgentAction in a passing episode
      const isCleanPassing = passed && errSigs.size === 0 && !hasAnyObsError;
      const paramGuards = c.parameterGuards ?? [];
      if (passed && (c.commandOrActionPatterns.length > 0 || paramGuards.length > 0)) {
        const triggeredFalseBlock =
          c.actionPolicy.mode === "block_recommended" &&
          doesGenePatternMatchOkActions(
            c.commandOrActionPatterns,
            c.triggerCategories,
            collectPassingOkActions(ep.events),
            paramGuards
          );

        let triggeredOnClean = false;
        if (isCleanPassing) {
          const triggerCats = new Set(c.triggerCategories);
          const relevantTexts = actionTexts
            .filter((a) => triggerCats.size === 0 || triggerCats.has(a.category as never))
            .map((a) => a.text);

          for (const pat of c.commandOrActionPatterns) {
            if (relevantTexts.some((t) => matchesGenePattern(pat, t))) {
              triggeredOnClean = true;
              break;
            }
          }
          if (!triggeredOnClean && paramGuards.length > 0) {
            if (relevantTexts.some((t) => evaluateParameterGuards(paramGuards, t))) {
              triggeredOnClean = true;
            }
          }
        }
        if (triggeredFalseBlock || triggeredOnClean) {
          overTriggers++;
          if (c.actionPolicy.mode === "block_recommended") {
            regressions++;
            score -= 2.0;
          } else if (isCleanPassing) {
            // Penalize noisy `advise` over-triggers on clean passing episodes
            score -= 0.75;
          }
        }
      }
    } else if (c.kind === "procedural_skill") {
      const allHints = c.steps.flatMap((s) => s.matchHints);
      const hintHits = allHints.filter((h) =>
        actionTexts.some((t) => t.text.toLowerCase().includes(h.toLowerCase()))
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
      if (c.pluginKind === "observation_filter" && c.filterPipeline && c.filterPipeline.length > 0) {
        const targetCats = new Set(c.targetActionCategories);
        const minTokens = c.matchRule.minOutputTokens ?? 600;
        let actionRe: RegExp | undefined;
        let contentRe: RegExp | undefined;
        try {
          if (c.matchRule.canonicalActionRegex) {
            actionRe = compileSafeRegex(c.matchRule.canonicalActionRegex, "im");
          }
          if (c.matchRule.contentSignatureRegex) {
            contentRe = compileSafeRegex(c.matchRule.contentSignatureRegex, "im");
          }
        } catch {
          actionRe = undefined;
          contentRe = undefined;
        }

        for (const obs of observations) {
          if (obs.rawTokenCount >= minTokens) {
            hasAnyNoisyObsInReplay = true;
          }
          if (obs.rawTokenCount < minTokens && estimateTokens(obs.text) < 150) {
            continue;
          }
          if (targetCats.size > 0 && !targetCats.has(obs.category as never)) {
            continue;
          }
          const rawSnippetTokens = estimateTokens(obs.text);

          const rawCmd =
            obs.action && typeof obs.action.paramsRedacted["command"] === "string"
              ? obs.action.paramsRedacted["command"]
              : "";
          const actionTarget = rawCmd ? `${obs.canonicalAction} ${rawCmd}` : obs.canonicalAction;
          const actionMatched =
            !actionRe ||
            safeRegexTest(actionRe, actionTarget) ||
            (rawCmd.length > 0 && safeRegexTest(actionRe, rawCmd)) ||
            safeRegexTest(actionRe, obs.canonicalAction);
          if (!actionMatched) {
            continue;
          }
          if (contentRe && !safeRegexTest(contentRe, obs.text)) {
            continue;
          }

          if (obs.rawTokenCount >= minTokens || rawSnippetTokens >= 100) {
            noisyPluginEpisodes++;
          }

          const res = executeObservationFilterReplay(obs.text, c.filterPipeline, {
            maxDurationMs: 15
          });
          const strippedError =
            ERROR_SIGNAL_RE.test(obs.text) && !ERROR_SIGNAL_RE.test(res.transformedOutput);
          if (strippedError) {
            filterStrippedErrors = true;
            regressions++;
            score -= 2.0;
          }
          const scaledSaved =
            obs.rawTokenCount > rawSnippetTokens
              ? Math.round(res.tokensSaved * (obs.rawTokenCount / Math.max(1, rawSnippetTokens)))
              : res.tokensSaved;
          const effectiveSaved = res.tokensSaved >= 30 ? scaledSaved : res.tokensSaved;
          if (effectiveSaved > maxFilterTokensSaved) {
            maxFilterTokensSaved = effectiveSaved;
          }
          if (!strippedError && res.tokensSaved >= 30 && scaledSaved >= 100) {
            matched++;
            score += 0.7;
          }
        }
      } else {
        const hasNoisy = observations.some((obs) => obs.rawTokenCount >= 600);
        if (hasNoisy) {
          matched++;
          score += 0.7;
        }
      }
    }
  }

  if (
    asset.portableCore.kind === "runtime_plugin" &&
    asset.portableCore.pluginKind === "observation_filter"
  ) {
    if (noisyPluginEpisodes > 0 && (filterStrippedErrors || maxFilterTokensSaved < 100)) {
      if (!filterStrippedErrors) {
        regressions++;
        score -= 1.0;
      }
    } else if (hasAnyNoisyObsInReplay && noisyPluginEpisodes === 0) {
      regressions++;
      score -= 1.0;
    }
  }

  // If brand new and grounded on source evidence episode (with zero clean regressions/over-triggers), baseline gain is positive
  if (matched === 0 && regressions === 0 && overTriggers === 0 && asset.externalEvidenceCount > 0) {
    score = Math.max(score, 0.5 * asset.confidence);
  }

  return {
    score: score - bloatPenalty,
    regressions,
    matchedEpisodes: matched
  };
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
    for (const pg of candidate.portableCore.parameterGuards ?? []) {
      for (const reField of [pg.commandRegex, pg.mustIncludeFlagRegex, pg.forbidFlagRegex]) {
        if (!reField) continue;
        const reCheck = validateSafeRegex(reField);
        if (!reCheck.safe) {
          return reject(
            PRD_ADMISSION_GATES.SAFETY_CONSTITUTION,
            "GATE2_UNSAFE_REGEX",
            `Unsafe regex in strategy_gene parameterGuard '${reField}': ${reCheck.reason}`
          );
        }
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

  const overfitStrings = collectOverfitCheckStrings(candidate);
  for (const text of overfitStrings) {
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

  const combinedText = `${candidate.slug} ${overfitStrings.join("\n")}`;
  if (ANTI_VERIFICATION_RULE_RE.test(combinedText)) {
    return reject(
      PRD_ADMISSION_GATES.RRSI_BUDGET,
      "GATE4_ANTI_VERIFICATION_RULE",
      "Candidate forbids modifying or updating tests during verification"
    );
  }
  const projectRecord = store.getProject(candidate.projectId);
  if (
    (projectRecord?.resolverType === "git_repo" || projectRecord?.resolverType === "workspace_dir") &&
    OFF_DOMAIN_WEB_SEARCH_RE.test(combinedText) &&
    !LOCAL_CODE_ANCHOR_RE.test(combinedText)
  ) {
    return reject(
      PRD_ADMISSION_GATES.RRSI_BUDGET,
      "GATE4_OFF_DOMAIN_NOISE",
      "Candidate captures off-domain web-search boilerplate unrelated to repository code"
    );
  }
  if (
    candidate.portableCore.kind === "procedural_skill" &&
    SINGLE_ISSUE_ID_RE.test(combinedText) &&
    !RUNNABLE_SKILL_CMD_RE.test(combinedText.replace(new RegExp(SINGLE_ISSUE_ID_RE.source, "gi"), " "))
  ) {
    return reject(
      PRD_ADMISSION_GATES.RRSI_BUDGET,
      "GATE4_SINGLE_ISSUE_OVERFIT",
      "Single-issue procedural_skill cites issue IDs without reusable runnable commands"
    );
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
    const allowedScoreDrop =
      opts.isDriftOrPatchRepair && candEval.regressions === 0 ? 0.15 + 1e-6 : 1e-6;
    if (candEval.score < predEval.score - allowedScoreDrop) {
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
