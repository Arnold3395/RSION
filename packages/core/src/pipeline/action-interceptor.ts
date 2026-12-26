import {
  assertPolicyKeyAllowed,
  compileSafeRegex,
  evaluateSafetyConstitution,
  safeRegexTest,
  shouldIgnoreCommand,
  shouldIgnorePath
} from "@rsion/security";
import type { CompiledPreActionGuard, RsionStore } from "@rsion/storage";
import {
  computeErrorSignature,
  estimateTokens,
  generateId,
  type ActionCategory,
  type DualLayerAsset,
  type ObservationTransformDirective,
  type PostActionRequest,
  type PostFailureRescueDirective,
  type PreActionGuardDirective,
  type PreActionResponse
} from "@rsion/uhal";
import { adaptTextWithHostOverlay, clampToTokenBudget } from "../knapsack.js";
import { executeObservationFilterPipeline } from "../observation-filter.js";
import type { SessionRuntimeState } from "../session-state.js";
import type { TelemetryRecorder } from "./telemetry-recorder.js";

const PASSIVE_SHELL_READ_RE =
  /^\s*(?:cat|head|tail|less|more|sed|awk|grep|egrep|fgrep|rg|git\s+(?:log|show|diff|status)|Get-Content|Select-String|type)\b/i;
const SHELL_FOR_CAT_RE = /^\s*for\s+\w+\s+in\b[\s\S]*\bdo\b[\s\S]*\b(?:cat|head|tail)\b/i;
const ACTIVE_RUNNER_RE =
  /\b(?:npm|pnpm|yarn|node|vitest|jest|pytest|python|cargo|go\s+test|make|tsc|bash\s+\S+\.sh)\b/i;
const SHELL_RUNTIME_ERROR_RE =
  /^(?:ERROR\s*\[[A-Z0-9_:-]+\]:|npm\s+ERR!|ERR_[A-Z0-9_]+:|Traceback \(most recent call last\):|FATAL:|Command failed with exit code [1-9]\d*|Exited with code [1-9]\d*|exit(?:Code)?[=:\s]+[1-9]\d*\b)/im;

export function detectUnflaggedShellRuntimeError(
  params: Record<string, unknown> | undefined,
  outputText: string
): boolean {
  const cmd = extractRawCommandText(params);
  if (
    cmd.trim().length > 0 &&
    (PASSIVE_SHELL_READ_RE.test(cmd) || SHELL_FOR_CAT_RE.test(cmd)) &&
    !ACTIVE_RUNNER_RE.test(cmd)
  ) {
    return false;
  }

  let textToScan = outputText;
  const trimmed = outputText.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (
          parsed["is_error"] === true ||
          (typeof parsed["exitCode"] === "number" && parsed["exitCode"] !== 0) ||
          (typeof parsed["exit_code"] === "number" && parsed["exit_code"] !== 0)
        ) {
          return true;
        }
        const hasStdout = typeof parsed["stdout"] === "string";
        const hasStderr = typeof parsed["stderr"] === "string";
        if (hasStdout || hasStderr) {
          textToScan = `${hasStdout ? (parsed["stdout"] as string) : ""}\n${hasStderr ? (parsed["stderr"] as string) : ""}`;
        }
      }
    } catch {
      // Non-JSON braced output; fall through to raw text scan
    }
  }

  return SHELL_RUNTIME_ERROR_RE.test(textToScan);
}

export function extractRawCommandText(params: Record<string, unknown> | undefined): string {
  if (!params) return "";
  if (typeof params["command"] === "string") return params["command"];
  if (typeof params["cmd"] === "string") return params["cmd"];
  return "";
}

export function isIgnoredByRsionIgnore(
  params: Record<string, unknown> | undefined,
  workspaceRoot: string | undefined,
  includeFileKey = true
): boolean {
  if (!params) return false;
  const pathKeys = includeFileKey
    ? ["filePath", "file_path", "path", "targetPath", "filename", "file"]
    : ["filePath", "file_path", "path", "targetPath", "filename"];
  for (const k of pathKeys) {
    const v = params[k];
    if (typeof v === "string" && shouldIgnorePath(v, workspaceRoot)) {
      return true;
    }
  }
  for (const k of ["command", "cmd"]) {
    const v = params[k];
    if (typeof v === "string" && shouldIgnoreCommand(v, workspaceRoot)) {
      return true;
    }
  }
  return false;
}

/**
 * Pipeline Stage 3: Executes L2 real-time PreActionGuard (Safety Constitution + StrategyGenes
 * + RuntimeValidator plugins), O(1) PostFailureRescue (hash + structured errorCodeIndex),
 * and capability-gated declarative ObservationFilters.
 */
export class ActionInterceptor {
  constructor(
    private readonly store: RsionStore,
    private readonly telemetry: TelemetryRecorder
  ) {}

  evaluatePreAction(
    session: SessionRuntimeState,
    params: {
      actionCategory: ActionCategory;
      canonicalAction: string;
      rawCommandText?: string;
      inspectText: string;
      deadlineMs: number;
      startMs: number;
    }
  ): PreActionResponse {
    const now = Date.now();

    // 1. Immutable Safety Constitution (<1ms)
    const constitution = evaluateSafetyConstitution(params.inspectText, "runtime");
    if (constitution.decision === "block" && constitution.violations.length > 0) {
      const v =
        constitution.violations.find((item) => item.severity === "block") ??
        constitution.violations[0]!;
      const guard: PreActionGuardDirective = {
        kind: "PreActionGuard",
        interventionId: generateId("int"),
        severity: "block_recommended",
        message: `[RSION Safety Constitution: ${v.ruleId}] ${v.rationale}`,
        suggestedFix: v.suggestedFix,
        assetId: "rsion_safety_constitution",
        assetVersion: 1,
        constitutionRuleId: v.ruleId
      };
      return {
        decision: "block",
        guard,
        elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
        failOpen: false
      };
    }

    // 2. ProjectHotIndex PreActionGuards (PolicyKey-filtered + HostOverlay-adapted)
    const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
    const l2MaxTokens = session.capability.tokenBudget.l2MaxTokens;
    let advisoryGuard: { guard: PreActionGuardDirective; asset: DualLayerAsset } | undefined;

    for (const compiled of hotIndex.preActionGuards) {
      if (performance.now() > params.deadlineMs) {
        return {
          decision: "allow",
          elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
          failOpen: true
        };
      }
      if (!compiled.categories.has(params.actionCategory)) continue;
      if (!assertPolicyKeyAllowed(compiled.asset.policyKey, session.policyKey)) continue;

      if (
        !this.matchesPreActionGuard(
          compiled,
          session.hostId,
          params.canonicalAction,
          params.inspectText,
          params.rawCommandText ?? ""
        )
      ) {
        continue;
      }

      const asset = compiled.asset;
      const overlay = asset.hostOverlays[session.hostId];
      const core = asset.portableCore;

      let wantsBlock = false;
      let wantsWarn = false;
      let rawMessage = "";
      let rawFix: string | undefined;

      if (core.kind === "strategy_gene") {
        const hasParamGuards = (core.parameterGuards?.length ?? 0) > 0;
        wantsBlock =
          core.actionPolicy.mode === "block_recommended" &&
          ((asset.status === "proven" && asset.confidence >= 0.88) ||
            (asset.status === "active" &&
              (asset.confidence >= 0.92 || (hasParamGuards && asset.confidence >= 0.85))));
        wantsWarn =
          !wantsBlock &&
          (asset.status === "proven" || (asset.status === "active" && asset.confidence >= 0.85));
        if (!wantsBlock && !wantsWarn) continue;
        rawMessage = `${core.title}: ${core.actionPolicy.rule}`;
        rawFix = core.actionPolicy.verifiedFix;
      } else if (core.kind === "runtime_plugin" && core.validatorRule) {
        wantsBlock =
          core.validatorRule.severity === "block_recommended" &&
          ((asset.status === "proven" && asset.confidence >= 0.88) ||
            (asset.status === "active" && asset.confidence >= 0.92));
        wantsWarn =
          !wantsBlock &&
          (asset.status === "proven" || (asset.status === "active" && asset.confidence >= 0.85));
        if (!wantsBlock && !wantsWarn) continue;
        rawMessage = core.validatorRule.message;
        rawFix = core.validatorRule.suggestedFix;
      } else {
        continue;
      }

      const guard: PreActionGuardDirective = {
        kind: "PreActionGuard",
        interventionId: generateId("int"),
        severity: wantsBlock ? "block_recommended" : "advisory",
        message: clampToTokenBudget(
          adaptTextWithHostOverlay(rawMessage, overlay),
          Math.floor(l2MaxTokens * 0.65)
        ),
        suggestedFix: rawFix
          ? clampToTokenBudget(
              adaptTextWithHostOverlay(rawFix, overlay),
              Math.floor(l2MaxTokens * 0.35)
            )
          : undefined,
        assetId: asset.assetId,
        assetVersion: asset.version
      };

      if (wantsBlock) {
        this.telemetry.enqueueIntervention({
          interventionId: guard.interventionId,
          episodeId: session.episodeId,
          sessionId: session.sessionId,
          projectId: session.projectId,
          hostId: session.hostId,
          assetId: asset.assetId,
          assetVersion: asset.version,
          layer: "L2",
          directiveKind: "PreActionGuard",
          injectedTokens: estimateTokens(`${guard.message} ${guard.suggestedFix ?? ""}`),
          tokensSaved: 500,
          ts: now
        });
        return {
          decision: "block",
          guard,
          elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
          failOpen: false
        };
      }

      if (!advisoryGuard) {
        advisoryGuard = { guard, asset };
      }
    }

    if (advisoryGuard) {
      const { guard, asset } = advisoryGuard;
      this.telemetry.enqueueIntervention({
        interventionId: guard.interventionId,
        episodeId: session.episodeId,
        sessionId: session.sessionId,
        projectId: session.projectId,
        hostId: session.hostId,
        assetId: asset.assetId,
        assetVersion: asset.version,
        layer: "L2",
        directiveKind: "PreActionGuard",
        injectedTokens: estimateTokens(`${guard.message} ${guard.suggestedFix ?? ""}`),
        tokensSaved: 200,
        ts: now
      });
      return {
        decision: "warn",
        guard,
        elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
        failOpen: false
      };
    }

    // Runtime Constitution warning (e.g., CONST_NO_TEST_SABOTAGE at runtime)
    if (constitution.decision === "warn" && constitution.violations.length > 0) {
      const v = constitution.violations[0]!;
      return {
        decision: "warn",
        guard: {
          kind: "PreActionGuard",
          interventionId: generateId("int"),
          severity: "advisory",
          message: `[RSION Safety Advisory: ${v.ruleId}] ${v.rationale}`,
          suggestedFix: v.suggestedFix,
          assetId: "rsion_safety_constitution",
          assetVersion: 1,
          constitutionRuleId: v.ruleId
        },
        elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
        failOpen: false
      };
    }

    return {
      decision: "allow",
      elapsedMs: Number((performance.now() - params.startMs).toFixed(3)),
      failOpen: false
    };
  }

  private matchesPreActionGuard(
    compiled: CompiledPreActionGuard,
    hostId: string,
    canonicalAction: string,
    inspectText: string,
    rawCommandText: string
  ): boolean {
    const overlay = compiled.asset.hostOverlays[hostId];
    if (overlay?.guardPatternOverride) {
      try {
        const overrideRe = compileSafeRegex(overlay.guardPatternOverride, "i");
        if (
          safeRegexTest(overrideRe, inspectText) ||
          (rawCommandText.length > 0 && safeRegexTest(overrideRe, rawCommandText))
        ) {
          return true;
        }
      } catch {
        // Ignore invalid override regex; fall back to portable patterns.
      }
    }

    if (compiled.parameterGuards && compiled.parameterGuards.length > 0) {
      const target = rawCommandText.length > 0 ? rawCommandText : inspectText;
      let matchedAnyParamCommand = false;
      for (const pg of compiled.parameterGuards) {
        if (!safeRegexTest(pg.commandRe, target) && !safeRegexTest(pg.commandRe, inspectText)) {
          continue;
        }
        matchedAnyParamCommand = true;
        if (pg.mustIncludeFlagRe && !safeRegexTest(pg.mustIncludeFlagRe, target)) {
          return true;
        }
        if (pg.forbidFlagRe && safeRegexTest(pg.forbidFlagRe, target)) {
          return true;
        }
        if (pg.requiredEnvVar) {
          const envRe = new RegExp(`(?:^|[\\s;'"])${pg.requiredEnvVar}\\s*=`);
          if (!envRe.test(target) && !envRe.test(inspectText)) {
            return true;
          }
        }
      }
      if (matchedAnyParamCommand) {
        return false;
      }
    }

    for (const re of compiled.regexes) {
      if (
        safeRegexTest(re, inspectText) ||
        (rawCommandText.length > 0 && safeRegexTest(re, rawCommandText)) ||
        safeRegexTest(re, canonicalAction)
      ) {
        return true;
      }
    }
    const lowerTarget = `${canonicalAction} ${inspectText}`.toLowerCase();
    for (const prefix of compiled.prefixes) {
      if (lowerTarget.includes(prefix)) {
        return true;
      }
    }
    return false;
  }

  evaluateRescueAndFilter(
    session: SessionRuntimeState,
    actionCategory: PostActionRequest["actionCategory"],
    canonicalAction: string,
    rawCommandText: string,
    status: PostActionRequest["status"],
    exitCode: number | undefined,
    redactedOutput: string,
    rawTokens: number,
    isPaused: boolean
  ): {
    errorSignature?: string;
    rescue?: PostFailureRescueDirective;
    transform?: ObservationTransformDirective;
  } {
    const isErr =
      status === "error" ||
      status === "timeout" ||
      (exitCode !== undefined && exitCode !== 0);
    const errorSignature = isErr
      ? computeErrorSignature(redactedOutput, actionCategory)
      : undefined;

    if (isPaused) {
      return { errorSignature };
    }

    const now = Date.now();
    const l2MaxTokens = session.capability.tokenBudget.l2MaxTokens;
    let rescue: PostFailureRescueDirective | undefined;

    if (errorSignature) {
      let matchedSignature = errorSignature;
      let matches = this.store.hotCache.lookupByErrorSignature(
        session.projectId,
        errorSignature,
        session.policyKey
      );
      if (matches.length === 0 && redactedOutput.includes("\n")) {
        // Secondary O(1) lookup on primary error headline line when trailing log lines follow within 240 chars
        const lines = redactedOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const candidates: string[] = [];
        if (lines[0]) candidates.push(lines[0]);
        const errLine = lines.find((l) =>
          /\b(?:ERR_[A-Z0-9_]+|Error:|FAIL|Exception|TS\d{4}:)/i.test(l)
        );
        if (errLine && errLine !== lines[0]) candidates.push(errLine);
        for (const line of candidates) {
          const lineSig = computeErrorSignature(line, actionCategory);
          const lineMatches = this.store.hotCache.lookupByErrorSignature(
            session.projectId,
            lineSig,
            session.policyKey
          );
          if (lineMatches.length > 0) {
            matchedSignature = lineSig;
            matches = lineMatches;
            break;
          }
        }
      }

      // Tertiary O(1) structured error code fallback when exact hash index misses
      if (matches.length === 0) {
        const codeMatch = this.store.hotCache.lookupByErrorCode(
          session.projectId,
          redactedOutput,
          session.policyKey
        );
        if (codeMatch.assets.length > 0) {
          matches = codeMatch.assets;
          matchedSignature = codeMatch.matchedCode ?? errorSignature;
        }
      }

      const top = matches.find((a) => a.status !== "suspect");
      if (top && top.portableCore.kind === "strategy_gene") {
        const core = top.portableCore;
        const overlay = top.hostOverlays[session.hostId];
        const verifiedFix = clampToTokenBudget(
          adaptTextWithHostOverlay(core.actionPolicy.verifiedFix, overlay),
          Math.floor(l2MaxTokens * 0.7)
        );
        const avoidDeadEnds = core.deadEnds.slice(0, 3);
        const interventionId = generateId("int");
        rescue = {
          kind: "PostFailureRescue",
          interventionId,
          matchedErrorSignature: matchedSignature,
          verifiedFix,
          avoidDeadEnds,
          assetId: top.assetId,
          assetVersion: top.version
        };

        this.telemetry.enqueueIntervention({
          interventionId,
          episodeId: session.episodeId,
          sessionId: session.sessionId,
          projectId: session.projectId,
          hostId: session.hostId,
          assetId: top.assetId,
          assetVersion: top.version,
          layer: "L2",
          directiveKind: "PostFailureRescue",
          injectedTokens: estimateTokens(`${verifiedFix} ${avoidDeadEnds.join(" ")}`),
          tokensSaved: 400,
          ts: now
        });
      }
    }

    let transform: ObservationTransformDirective | undefined;
    // Skip ObservationFilter execution completely when host capability does not support observation_transform
    if (!session.capability.surfaces.interception.includes("observation_transform")) {
      return { errorSignature, rescue };
    }

    const actionTarget = rawCommandText ? `${canonicalAction} ${rawCommandText}` : canonicalAction;
    const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
    for (const filter of hotIndex.observationFilters) {
      if (!filter.categories.has(actionCategory)) continue;
      if (!assertPolicyKeyAllowed(filter.asset.policyKey, session.policyKey)) continue;

      const minTokens = filter.core.matchRule.minOutputTokens ?? 600;
      if (rawTokens < minTokens) continue;

      if (
        filter.actionRegex &&
        !safeRegexTest(filter.actionRegex, actionTarget) &&
        !(rawCommandText.length > 0 && safeRegexTest(filter.actionRegex, rawCommandText)) &&
        !safeRegexTest(filter.actionRegex, canonicalAction)
      ) {
        continue;
      }
      if (filter.contentRegex && !safeRegexTest(filter.contentRegex, redactedOutput)) {
        continue;
      }
      if (!filter.core.filterPipeline || filter.core.filterPipeline.length === 0) {
        continue;
      }

      const result = executeObservationFilterPipeline(redactedOutput, filter.core.filterPipeline, {
        maxDurationMs: 5
      });
      if (result.tokensSaved >= 100) {
        const snapshotId = generateId("snap");
        const interventionId = generateId("int");
        this.telemetry.enqueueObservationSnapshot({
          snapshotId,
          projectId: session.projectId,
          sessionId: session.sessionId,
          rawTextRedacted: redactedOutput
        });
        this.telemetry.enqueueIntervention({
          interventionId,
          episodeId: session.episodeId,
          sessionId: session.sessionId,
          projectId: session.projectId,
          hostId: session.hostId,
          assetId: filter.asset.assetId,
          assetVersion: filter.asset.version,
          layer: "L2",
          directiveKind: "ObservationTransform",
          injectedTokens: result.filteredTokens,
          tokensSaved: result.tokensSaved,
          ts: now
        });
        transform = {
          kind: "ObservationTransform",
          interventionId,
          pluginId: filter.asset.assetId,
          transformedOutput: result.transformedOutput,
          tokensSaved: result.tokensSaved,
          rawSnapshotRef: snapshotId
        };
        break;
      }
    }

    return { errorSignature, rescue, transform };
  }
}
