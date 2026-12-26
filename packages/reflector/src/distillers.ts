import type { CloudRouter } from "@rsion/cloud-router";
import {
  MAX_FILTER_PIPELINE_REGEXES,
  validateSafeRegex,
  validateScriptedToolSpec
} from "@rsion/security";
import {
  DualLayerAssetSchema,
  FilterPluginWireSchema,
  GeneWireSchema,
  PlaybookDeltaWireSchema,
  ReflectionPlanWireSchema,
  SkillWireSchema,
  estimateTokens,
  generateId,
  slugify,
  type AgentActionEvent,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type FilterOperation,
  type FilterPluginWire,
  type GeneWire,
  type HostOverlay,
  type PlaybookDeltaWire,
  type PolicyKey,
  type ReflectionPlanWire,
  type ScriptedToolSpec,
  type SkillWire,
  type ParameterGuardRule
} from "@rsion/uhal";
import { extractStructuredErrorCodes } from "@rsion/storage";
import type { EpisodeBundle } from "@rsion/verifiers";
import {
  synthesizeParameterGuardsFromRecovery,
  synthesizeScriptedToolFromEpisode
} from "./command-diff.js";
import { executeObservationFilterReplay } from "./filter-eval.js";
import type { FrictionAnalysis } from "./friction.js";

const ERROR_SIGNAL_RE = /\b(?:ERROR|FAIL(?:ED|URE)?|Exception|FATAL|ERR_)\b/i;
const INCIDENTAL_FILTER_ACTION_RE =
  /^(?:\^)?(?:shell(?:\\\.|\.)exec:)?(?:ls|dir|cd|pwd|echo|cat|head|tail|true|export|set)(?:\s+-[a-z0-9]+)*(?:\$)?$/i;

function makeEmptyFilterOp(
  op: FilterPluginWire["filterPipeline"][number]["op"],
  overrides: Partial<FilterPluginWire["filterPipeline"][number]> = {}
): FilterPluginWire["filterPipeline"][number] {
  return {
    op,
    pattern: null,
    maxRepeat: null,
    contextLines: null,
    head: null,
    tail: null,
    fields: null,
    maxTokens: null,
    ...overrides
  };
}

function clampInt(val: number | null | undefined, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Validates every regex in a `FilterPluginWire` via `validateSafeRegex`,
 * dropping/replacing unsafe regex ops instead of failing Gate 2, and enforcing <= 5 regexes total.
 */
export function sanitizeFilterPluginWire(wire: FilterPluginWire): FilterPluginWire {
  let usedRegexes = 0;

  let canonicalActionRegex = wire.canonicalActionRegex;
  if (canonicalActionRegex !== null) {
    const trimmedRe = canonicalActionRegex.trim();
    if (
      trimmedRe.startsWith("^") &&
      trimmedRe.endsWith("$") &&
      trimmedRe.length > 2 &&
      !/shell(?:\\\.|\.)exec/i.test(trimmedRe)
    ) {
      const unanchored = trimmedRe.slice(1, -1).trim();
      if (unanchored.length > 0) {
        canonicalActionRegex = unanchored;
      }
    }
    if (INCIDENTAL_FILTER_ACTION_RE.test((canonicalActionRegex ?? "").trim())) {
      canonicalActionRegex = null;
    }
    if (
      canonicalActionRegex !== null &&
      validateSafeRegex(canonicalActionRegex).safe &&
      usedRegexes < MAX_FILTER_PIPELINE_REGEXES
    ) {
      usedRegexes++;
    } else {
      canonicalActionRegex = null;
    }
  }

  let contentSignatureRegex = wire.contentSignatureRegex;
  if (contentSignatureRegex !== null) {
    if (validateSafeRegex(contentSignatureRegex).safe && usedRegexes < MAX_FILTER_PIPELINE_REGEXES) {
      usedRegexes++;
    } else {
      contentSignatureRegex = null;
    }
  }

  const sanitizedPipeline: FilterPluginWire["filterPipeline"] = [];
  for (const op of wire.filterPipeline) {
    if (sanitizedPipeline.length >= 5) break;

    if (op.op === "drop_lines_matching" || op.op === "keep_lines_matching") {
      if (
        op.pattern &&
        validateSafeRegex(op.pattern).safe &&
        usedRegexes < MAX_FILTER_PIPELINE_REGEXES
      ) {
        usedRegexes++;
        sanitizedPipeline.push({
          ...op,
          contextLines:
            op.op === "keep_lines_matching" ? clampInt(op.contextLines, 0, 5, 1) : null
        });
      }
      // Unsafe or over-budget regex op is cleanly dropped
      continue;
    }

    if (op.op === "dedupe_consecutive_lines") {
      sanitizedPipeline.push({
        ...op,
        maxRepeat: clampInt(op.maxRepeat, 1, 10, 2)
      });
    } else if (op.op === "keep_head_tail_lines") {
      sanitizedPipeline.push({
        ...op,
        head: clampInt(op.head, 5, 200, 20),
        tail: clampInt(op.tail, 5, 200, 30)
      });
    } else if (op.op === "truncate_max_tokens") {
      sanitizedPipeline.push({
        ...op,
        maxTokens: clampInt(op.maxTokens, 50, 2000, 400)
      });
    } else if (op.op === "json_pick_fields") {
      if (op.fields && op.fields.length > 0) {
        sanitizedPipeline.push({ ...op, fields: op.fields.slice(0, 30) });
      }
    } else if (op.op === "strip_ansi") {
      sanitizedPipeline.push(op);
    }
  }

  if (sanitizedPipeline.length === 0) {
    sanitizedPipeline.push(makeEmptyFilterOp("strip_ansi"));
    if (usedRegexes < MAX_FILTER_PIPELINE_REGEXES) {
      sanitizedPipeline.push(
        makeEmptyFilterOp("keep_lines_matching", {
          pattern: "\\b(?:ERROR|FAIL|Exception)\\b",
          contextLines: 2
        })
      );
    }
    sanitizedPipeline.push(
      makeEmptyFilterOp("dedupe_consecutive_lines", { maxRepeat: 2 }),
      makeEmptyFilterOp("keep_head_tail_lines", { head: 15, tail: 20 })
    );
  }

  return {
    ...wire,
    canonicalActionRegex,
    contentSignatureRegex,
    filterPipeline: sanitizedPipeline
  };
}

function mapFilterWireOps(wireOps: FilterPluginWire["filterPipeline"]): FilterOperation[] {
  const ops: FilterOperation[] = [];
  for (const w of wireOps) {
    switch (w.op) {
      case "strip_ansi":
        ops.push({ op: "strip_ansi" });
        break;
      case "dedupe_consecutive_lines":
        ops.push({ op: "dedupe_consecutive_lines", maxRepeat: w.maxRepeat ?? 2 });
        break;
      case "drop_lines_matching":
        if (w.pattern) ops.push({ op: "drop_lines_matching", pattern: w.pattern });
        break;
      case "keep_lines_matching":
        if (w.pattern) {
          ops.push({
            op: "keep_lines_matching",
            pattern: w.pattern,
            contextLines: w.contextLines ?? 1
          });
        }
        break;
      case "keep_head_tail_lines":
        ops.push({
          op: "keep_head_tail_lines",
          head: w.head ?? 20,
          tail: w.tail ?? 30
        });
        break;
      case "json_pick_fields":
        if (w.fields && w.fields.length > 0) {
          ops.push({ op: "json_pick_fields", fields: w.fields });
        }
        break;
      case "truncate_max_tokens":
        ops.push({ op: "truncate_max_tokens", maxTokens: w.maxTokens ?? 400 });
        break;
    }
  }
  return ops;
}

function extractFailedCommand(action: AgentActionEvent): string | undefined {
  const p = action.paramsRedacted;
  if (typeof p["command"] === "string" && p["command"].trim()) {
    return p["command"].trim().slice(0, 300);
  }
  if (typeof p["cmd"] === "string" && p["cmd"].trim()) {
    return p["cmd"].trim().slice(0, 300);
  }
  if (action.actionCategory === "sql") {
    const sql = p["sql"] ?? p["query"];
    if (typeof sql === "string" && sql.trim()) {
      return sql.trim().slice(0, 300);
    }
  }
  return undefined;
}

function extractCommandParam(action: AgentActionEvent | undefined): string | undefined {
  if (!action) return undefined;
  const cmd = action.paramsRedacted["command"] ?? action.paramsRedacted["cmd"];
  return typeof cmd === "string" && cmd.trim() ? cmd.trim().slice(0, 300) : undefined;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function analyzeNoisyLogSample(text: string): {
  sample: string;
  prefixPattern?: string;
  prefixSafe: boolean;
  hasErrors: boolean;
} {
  const lines = text.split(/\r?\n/);
  const head = lines.slice(0, 15);
  const tail = lines.length > 15 ? lines.slice(-15) : [];

  const templateCounts = new Map<string, number>();
  const prefixMatches = new Map<string, { regex: string; count: number; hasErrorLine: boolean }>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const normalized = trimmed
      .replace(/\b[0-9a-f]{8,}\b/gi, "<HEX>")
      .replace(/\b\d+\b/g, "<N>")
      .slice(0, 120);
    templateCounts.set(normalized, (templateCounts.get(normalized) ?? 0) + 1);

    const bracketMatch = /^(\[[A-Za-z0-9_.:-]{2,20}\])/.exec(trimmed);
    const colonMatch = /^([A-Z]{3,12}:)/.exec(trimmed);
    const prefixToken = bracketMatch?.[1] ?? colonMatch?.[1];
    if (prefixToken) {
      const regex = `^${escapeRegexLiteral(prefixToken)}`;
      const entry = prefixMatches.get(prefixToken) ?? { regex, count: 0, hasErrorLine: false };
      entry.count++;
      if (ERROR_SIGNAL_RE.test(trimmed)) {
        entry.hasErrorLine = true;
      }
      prefixMatches.set(prefixToken, entry);
    }
  }

  const topTemplates = [...templateCounts.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([tpl, count]) => `(${count}x) ${tpl}`);

  let bestPrefix: { regex: string; count: number; hasErrorLine: boolean } | undefined;
  for (const entry of prefixMatches.values()) {
    if (
      entry.count >= 5 &&
      !entry.hasErrorLine &&
      validateSafeRegex(entry.regex).safe &&
      (!bestPrefix || entry.count > bestPrefix.count)
    ) {
      bestPrefix = entry;
    }
  }

  const parts: string[] = [];
  if (head.length > 0) {
    parts.push("[HEAD 15 LINES]", ...head);
  }
  if (topTemplates.length > 0) {
    parts.push("[TOP REPEATED LINE TEMPLATES]", ...topTemplates);
  }
  if (tail.length > 0) {
    parts.push("[TAIL 15 LINES]", ...tail);
  }

  return {
    sample: parts.join("\n").slice(0, 2000),
    prefixPattern: bestPrefix?.regex,
    prefixSafe: Boolean(bestPrefix && !bestPrefix.hasErrorLine),
    hasErrors: ERROR_SIGNAL_RE.test(text)
  };
}

function preserveHeadTail(text: string, maxChars: number, headChars = 350): string {
  if (text.length <= maxChars) return text;
  const head = Math.min(headChars, Math.floor(maxChars * 0.35));
  const tail = Math.max(0, maxChars - head - 5);
  return `${text.slice(0, head)} ... ${text.slice(text.length - tail)}`;
}

function buildCompactEpisodePrompt(
  episode: EpisodeBundle,
  analysis: FrictionAnalysis,
  outcomes: readonly ExternalOutcomeEvent[],
  extraTags: Record<string, string> = {}
): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(extraTags)) {
    if (v) lines.push(`<${k}>${v}</${k}>`);
  }

  const firstChain = analysis.recoveryChains[0];
  if (firstChain) {
    lines.push(`<action_category>${firstChain.actionCategory}</action_category>`);
    lines.push(`<error_signature>${firstChain.errorSignature}</error_signature>`);
    const failedCmd = extractFailedCommand(firstChain.failedAction);
    if (failedCmd) {
      lines.push(`<failed_command>${failedCmd}</failed_command>`);
    }
    if (firstChain.recoveredAction) {
      const cmd = extractCommandParam(firstChain.recoveredAction);
      if (cmd) {
        lines.push(`<suggested_command>${cmd}</suggested_command>`);
        lines.push(`<verified_fix>Use verified command: ${cmd}</verified_fix>`);
      } else {
        lines.push(
          `<verified_fix>Apply verified ${firstChain.recoveredAction.canonicalAction} recovery</verified_fix>`
        );
      }
    }
  }

  if (analysis.userCorrections.length > 0) {
    const corr = analysis.userCorrections
      .map((u) => preserveHeadTail(u.textRedacted, 1200, 350))
      .join(" | ");
    lines.push(`<user_correction>${preserveHeadTail(corr, 1600, 400)}</user_correction>`);
  }

  const noisy = analysis.noisyObservations[0];
  if (noisy) {
    const noisyCmd = extractCommandParam(noisy.action) ?? noisy.action.canonicalAction;
    const preview = analyzeNoisyLogSample(noisy.observation.outputSnippetRedacted);
    lines.push(`<noisy_action_category>${noisy.action.actionCategory}</noisy_action_category>`);
    lines.push(`<noisy_canonical_action>${noisy.action.canonicalAction}</noisy_canonical_action>`);
    lines.push(`<noisy_command>${noisyCmd}</noisy_command>`);
    if (preview.prefixPattern && preview.prefixSafe) {
      lines.push(`<noisy_prefix>${preview.prefixPattern}</noisy_prefix>`);
    }
    lines.push(`<noisy_sample>\n${preview.sample}\n</noisy_sample>`);
  }

  lines.push(`Project: ${episode.projectId} | Host: ${episode.hostId}`);
  lines.push(
    `Outcomes: ${outcomes.map((o) => `${o.verifierId}=${o.outcome}(${o.confidence})`).join(", ")}`
  );
  lines.push("Trajectory (redacted):");
  const tailEvents =
    episode.events.length > 40
      ? [
          ...episode.events.slice(0, 10),
          { type: "OmittedNotice" as const, omittedCount: episode.events.length - 40 },
          ...episode.events.slice(-30)
        ]
      : episode.events;
  for (const ev of tailEvents) {
    if (ev.type === "OmittedNotice") {
      lines.push(`- ... (${ev.omittedCount} middle events omitted) ...`);
      continue;
    }
    if (ev.type === "UserIntentOrSteering") {
      const limit = ev.steeringSignal && ev.steeringSignal !== "neutral" ? 1200 : 200;
      lines.push(
        `- USER[${ev.steeringSignal ?? "neutral"}]: ${preserveHeadTail(ev.textRedacted, limit, 120)}`
      );
    } else if (ev.type === "AgentAction") {
      lines.push(
        `- ACTION[${ev.actionCategory}/${ev.canonicalAction}]: ${JSON.stringify(ev.paramsRedacted).slice(0, 220)}`
      );
    } else if (ev.type === "EnvironmentObservation") {
      const snippet =
        ev.status === "error" && ev.outputSnippetRedacted.length > 260
          ? `${ev.outputSnippetRedacted.slice(0, 100)} ... ${ev.outputSnippetRedacted.slice(-180)}`
          : ev.outputSnippetRedacted.slice(0, 260);
      lines.push(
        `- OBS[${ev.status}${ev.exitCode !== undefined ? ` exit=${ev.exitCode}` : ""}${ev.errorSignature ? ` sig=${ev.errorSignature}` : ""}]: ${snippet}`
      );
    }
  }
  return lines.join("\n");
}

function buildScriptedToolSpecFromWire(
  wire: SkillWire["scriptedTool"],
  allowedBinaries: readonly string[] | undefined,
  workspaceRoot: string | undefined
): ScriptedToolSpec | undefined {
  if (!wire) return undefined;

  const paramNames = new Set<string>();
  for (const arg of wire.argvTemplate) {
    for (const m of arg.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g)) {
      if (m[1]) paramNames.add(m[1]);
    }
  }
  const properties: Record<string, unknown> = {};
  for (const name of paramNames) {
    properties[name] = { type: "string" };
  }

  const candidate: ScriptedToolSpec = {
    toolName: wire.toolName,
    description: wire.description,
    inputSchema: {
      type: "object",
      properties,
      required: [...paramNames],
      additionalProperties: false
    },
    runnerType: "argv_command",
    argvTemplate: [...wire.argvTemplate],
    timeoutMs: clampInt(wire.timeoutMs, 500, 30_000, 10_000)
  };

  const verdict = validateScriptedToolSpec(candidate, {
    allowedBinaries,
    workspaceRoot
  });
  return verdict.valid ? candidate : undefined;
}

function materializeGeneFromWire(params: {
  wire: GeneWire;
  episode: EpisodeBundle;
  chain: FrictionAnalysis["recoveryChains"][number] | undefined;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  costUsd: number;
}): { asset?: DualLayerAsset; hostOverlayUpdate?: HostOverlayUpdate } {
  const { wire: w, episode, chain, outcomes, policyKey, driftAnchors, costUsd } = params;
  const now = Date.now();

  if (w.isHostOverlayOnly) {
    const overlay: HostOverlay = {
      hostId: episode.hostId,
      toolNameMap: chain
        ? { [chain.failedAction.canonicalAction]: chain.failedAction.hostToolName }
        : {},
      paramNameMap: {},
      formatGuardrails:
        w.hostOverlayGuardrails.length > 0 ? w.hostOverlayGuardrails : [w.rule || w.summary],
      updatedAt: now
    };
    return {
      hostOverlayUpdate: {
        targetSlug: slugify(w.slug, 64),
        hostId: episode.hostId,
        overlay
      }
    };
  }

  const mergedErrorSigs = [
    ...new Set([...w.errorSignatures, ...(chain ? [chain.errorSignature] : [])])
  ];

  const overlays: Record<string, HostOverlay> = {};
  if (chain || w.hostOverlayGuardrails.length > 0) {
    overlays[episode.hostId] = {
      hostId: episode.hostId,
      toolNameMap: chain
        ? { [chain.failedAction.canonicalAction]: chain.failedAction.hostToolName }
        : {},
      paramNameMap: {},
      formatGuardrails: w.hostOverlayGuardrails,
      updatedAt: now
    };
  }

  const safePatterns = w.commandOrActionPatterns.filter(
    (p) => p.trim().length > 0 && validateSafeRegex(p).safe
  );
  const failedCmd = chain ? extractFailedCommand(chain.failedAction) : undefined;
  const recoveredCmd = chain?.recoveredAction ? extractCommandParam(chain.recoveredAction) : undefined;
  const parameterGuards: ParameterGuardRule[] =
    chain?.failedAction.actionCategory === "shell" && failedCmd && recoveredCmd
      ? synthesizeParameterGuardsFromRecovery(failedCmd, recoveredCmd)
      : [];
  const filteredSafePatterns =
    parameterGuards.length > 0 && recoveredCmd
      ? safePatterns.filter((p) => {
          try {
            return !new RegExp(p, "i").test(recoveredCmd);
          } catch {
            return false;
          }
        })
      : safePatterns;
  const preserveBlockRecommended =
    w.confidence >= 0.85 &&
    ((w.actionMode === "block_recommended" && filteredSafePatterns.length > 0) ||
      parameterGuards.length > 0);

  const verifiedIds = outcomes
    .filter((o) => o.outcome === "verified_pass")
    .map((o) => o.verifierId);

  let enrichedSymptom = w.symptom;
  if (chain) {
    const obsCodes = extractStructuredErrorCodes(chain.failedObservation.outputSnippetRedacted);
    const missingCodes = obsCodes.filter(
      (code) => !enrichedSymptom.toUpperCase().includes(code.toUpperCase())
    );
    if (missingCodes.length > 0) {
      const suffix = ` [${missingCodes.join(", ")}]`;
      enrichedSymptom =
        enrichedSymptom.length + suffix.length <= 300
          ? `${enrichedSymptom}${suffix}`
          : `${enrichedSymptom.slice(0, Math.max(0, 300 - suffix.length)).trimEnd()}${suffix}`;
    }
  }

  const asset = DualLayerAssetSchema.parse({
    assetId: generateId("gene"),
    projectId: episode.projectId,
    assetType: "strategy_gene",
    slug: slugify(w.slug, 64),
    nicheBucket: `${w.triggerCategories[0] ?? "shell"}:${slugify(w.nicheDomainTag, 40)}`,
    status: "candidate",
    version: 1,
    policyKey,
    portableCore: {
      kind: "strategy_gene",
      title: w.title,
      summary: w.summary,
      triggerCategories: w.triggerCategories,
      triggerKeywords: w.triggerKeywords,
      commandOrActionPatterns: filteredSafePatterns,
      parameterGuards,
      errorSignatures: mergedErrorSigs,
      failureHistory: mergedErrorSigs.slice(0, 3).map((sig) => ({
        errorSignature: sig,
        symptom: enrichedSymptom,
        rootCause: w.rootCause,
        episodeId: episode.episodeId
      })),
      deadEnds: w.deadEnds.slice(0, 8),
      actionPolicy: {
        mode: preserveBlockRecommended ? "block_recommended" : "advise",
        rule: w.rule,
        verifiedFix: w.verifiedFix,
        suggestedCommand: w.suggestedCommand ?? undefined
      },
      verificationContract: {
        verifierIds: verifiedIds.length > 0 ? verifiedIds : ["cli_code_git"],
        expectedSignal: w.expectedSignal
      },
      scopePathPatterns: w.scopePathPatterns
    },
    hostOverlays: overlays,
    confidence: w.confidence,
    evidenceEpisodeIds: [episode.episodeId],
    externalEvidenceCount: verifiedIds.length,
    roiCostUsd: costUsd,
    driftAnchorSnapshot: driftAnchors,
    createdAt: now,
    updatedAt: now
  });

  return { asset };
}

function materializePlaybookFromWire(params: {
  entries: PlaybookDeltaWire["entries"];
  episode: EpisodeBundle;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  existingPlaybookStatements: readonly string[];
  totalCostUsd: number;
}): DualLayerAsset[] {
  const now = Date.now();
  const verifiedPass = params.outcomes.find(
    (o) => o.outcome === "verified_pass" && o.confidence >= 0.6
  );
  const existingNorm = new Set(
    params.existingPlaybookStatements.map((s) => s.trim().toLowerCase())
  );

  const candidates: DualLayerAsset[] = [];
  for (const entry of params.entries) {
    if (existingNorm.has(entry.statement.trim().toLowerCase())) {
      continue;
    }
    const isEmpirical = entry.entryKind === "empirical_invariant";
    if (isEmpirical && !verifiedPass) {
      continue;
    }

    const asset = DualLayerAssetSchema.parse({
      assetId: generateId("pb"),
      projectId: params.episode.projectId,
      assetType: "playbook_delta",
      slug: slugify(entry.slug, 64),
      nicheBucket: `playbook:${entry.section}`,
      status: "candidate",
      version: 1,
      policyKey: params.policyKey,
      portableCore: {
        kind: "playbook_delta",
        entryKind: entry.entryKind,
        section: entry.section,
        statement: entry.statement,
        rationale: entry.rationale,
        priority: entry.priority,
        tokenEstimate: Math.min(250, Math.max(8, estimateTokens(entry.statement))),
        supersedesAssetId: entry.supersedesAssetId ?? undefined,
        verifiedEvidenceRef:
          isEmpirical && verifiedPass
            ? {
                episodeId: params.episode.episodeId,
                verifierId: verifiedPass.verifierId,
                outcome: "verified_pass"
              }
            : undefined
      },
      hostOverlays: {},
      confidence: entry.confidence,
      evidenceEpisodeIds: [params.episode.episodeId],
      externalEvidenceCount: verifiedPass ? 1 : 0,
      roiCostUsd: params.totalCostUsd / Math.max(1, params.entries.length),
      driftAnchorSnapshot: params.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    candidates.push(asset);
  }
  return candidates;
}

function buildSafeFallbackPipeline(sampleText: string): FilterOperation[] {
  const preview = analyzeNoisyLogSample(sampleText);
  const pipeline: FilterOperation[] = [
    { op: "strip_ansi" },
    { op: "dedupe_consecutive_lines", maxRepeat: 2 }
  ];
  if (preview.prefixPattern && preview.prefixSafe) {
    pipeline.push({ op: "drop_lines_matching", pattern: preview.prefixPattern });
  } else if (preview.hasErrors) {
    pipeline.push({
      op: "keep_lines_matching",
      pattern: "\\b(?:ERROR|FAIL|Exception)\\b",
      contextLines: 2
    });
  }
  pipeline.push({ op: "keep_head_tail_lines", head: 15, tail: 20 });
  return pipeline;
}

function materializeFilterFromWire(params: {
  wire: FilterPluginWire;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  costUsd: number;
}): DualLayerAsset {
  const sanitized = sanitizeFilterPluginWire(params.wire);
  const now = Date.now();
  const noisyObsList = params.analysis.noisyObservations;
  const noisy = noisyObsList[0];
  const verifiedPassCount = params.outcomes.filter((o) => o.outcome === "verified_pass").length;

  let canonicalActionRegex = sanitized.canonicalActionRegex ?? undefined;
  let contentSignatureRegex = sanitized.contentSignatureRegex ?? undefined;
  let pipeline: FilterOperation[] = mapFilterWireOps(sanitized.filterPipeline);

  // Real-sample replay self-check & deterministic repair on episode noisy observations
  if (noisyObsList.length > 0) {
    if (canonicalActionRegex) {
      try {
        const re = new RegExp(canonicalActionRegex, "im");
        const anyMatched = noisyObsList.some((obs) => {
          const cmd = extractCommandParam(obs.action) ?? "";
          const target = cmd ? `${obs.action.canonicalAction} ${cmd}` : obs.action.canonicalAction;
          return re.test(target) || (cmd.length > 0 && re.test(cmd)) || re.test(obs.action.canonicalAction);
        });
        if (!anyMatched) canonicalActionRegex = undefined;
      } catch {
        canonicalActionRegex = undefined;
      }
    }

    if (contentSignatureRegex) {
      try {
        const re = new RegExp(contentSignatureRegex, "im");
        const anyMatched = noisyObsList.some((obs) => re.test(obs.observation.outputSnippetRedacted));
        if (!anyMatched) {
          const preview = analyzeNoisyLogSample(noisy!.observation.outputSnippetRedacted);
          contentSignatureRegex =
            preview.prefixPattern && preview.prefixSafe ? preview.prefixPattern : undefined;
        }
      } catch {
        contentSignatureRegex = undefined;
      }
    }

    let maxScaledSaved = 0;
    let strippedErrors = false;
    for (const obs of noisyObsList) {
      const snippet = obs.observation.outputSnippetRedacted;
      const rawSnippetTok = Math.max(1, estimateTokens(snippet));
      const res = executeObservationFilterReplay(snippet, pipeline, { maxDurationMs: 15 });
      if (ERROR_SIGNAL_RE.test(snippet) && !ERROR_SIGNAL_RE.test(res.transformedOutput)) {
        strippedErrors = true;
      }
      const scaled =
        obs.observation.rawTokenCount > rawSnippetTok
          ? Math.round(res.tokensSaved * (obs.observation.rawTokenCount / rawSnippetTok))
          : res.tokensSaved;
      maxScaledSaved = Math.max(maxScaledSaved, res.tokensSaved >= 30 ? scaled : res.tokensSaved);
    }

    if (strippedErrors || maxScaledSaved < 100) {
      pipeline = buildSafeFallbackPipeline(noisy!.observation.outputSnippetRedacted);
    }
  }

  return DualLayerAssetSchema.parse({
    assetId: generateId("plug"),
    projectId: params.episode.projectId,
    assetType: "runtime_plugin",
    slug: slugify(sanitized.slug, 64),
    nicheBucket: `plugin:${sanitized.targetActionCategories[0] ?? "shell"}`,
    status: "candidate",
    version: 1,
    policyKey: params.policyKey,
    portableCore: {
      kind: "runtime_plugin",
      pluginKind: "observation_filter",
      title: sanitized.title,
      description: sanitized.description,
      targetActionCategories: sanitized.targetActionCategories,
      matchRule: {
        canonicalActionRegex,
        minOutputTokens: sanitized.minOutputTokens ?? 600,
        contentSignatureRegex
      },
      filterPipeline: pipeline,
      avgTokensSaved: noisy ? Math.floor(noisy.observation.rawTokenCount * 0.6) : 500,
      falsePositiveCount: 0
    },
    hostOverlays: {},
    confidence: sanitized.confidence,
    evidenceEpisodeIds: [params.episode.episodeId],
    externalEvidenceCount: verifiedPassCount,
    roiCostUsd: params.costUsd,
    driftAnchorSnapshot: params.driftAnchors,
    createdAt: now,
    updatedAt: now
  });
}

/**
 * Deterministic fallback `ObservationFilter` builder when `analysis.hasOversizedNoisyOutput` is true
 * (detecting repetitive log prefixes like `[TRACE]` appearing >= 5 times while preserving error lines).
 */
export function buildFallbackObservationFilter(params: {
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  costUsd?: number;
}): DualLayerAsset | undefined {
  const noisy = params.analysis.noisyObservations[0];
  if (!noisy) return undefined;

  const pipeline = buildSafeFallbackPipeline(noisy.observation.outputSnippetRedacted);

  const now = Date.now();
  const category = noisy.action.actionCategory;
  const cmdHint = extractCommandParam(noisy.action) ?? noisy.action.canonicalAction;
  const verifiedPassCount = params.outcomes.filter((o) => o.outcome === "verified_pass").length;

  return DualLayerAssetSchema.parse({
    assetId: generateId("plug"),
    projectId: params.episode.projectId,
    assetType: "runtime_plugin",
    slug: slugify(`filter-${category}-${cmdHint}`, 64),
    nicheBucket: `plugin:${category}`,
    status: "candidate",
    version: 1,
    policyKey: params.policyKey,
    portableCore: {
      kind: "runtime_plugin",
      pluginKind: "observation_filter",
      title: `Compact noisy ${category} output`,
      description: `Deterministic fallback ObservationFilter trimming repetitive ${category} noise while preserving errors.`,
      targetActionCategories: [category],
      matchRule: {
        minOutputTokens: 600
      },
      filterPipeline: pipeline,
      avgTokensSaved: Math.floor(noisy.observation.rawTokenCount * 0.6),
      falsePositiveCount: 0
    },
    hostOverlays: {},
    confidence: 0.85,
    evidenceEpisodeIds: [params.episode.episodeId],
    externalEvidenceCount: verifiedPassCount,
    roiCostUsd: params.costUsd ?? 0,
    driftAnchorSnapshot: params.driftAnchors,
    createdAt: now,
    updatedAt: now
  });
}

export interface HostOverlayUpdate {
  readonly targetSlug: string;
  readonly hostId: string;
  readonly overlay: HostOverlay;
}

export interface DistillResult {
  candidates: DualLayerAsset[];
  hostOverlayUpdates?: HostOverlayUpdate[];
  costUsd: number;
  budgetExceeded: boolean;
}

export interface ReflectionPlanResult {
  readonly plan?: ReflectionPlanWire;
  readonly candidates: DualLayerAsset[];
  readonly hostOverlayUpdates: HostOverlayUpdate[];
  readonly skillAction: ReflectionPlanWire["skillAction"];
  readonly targetSkillSlug: string | null;
  readonly skillRationale: string;
  readonly costUsd: number;
  readonly budgetExceeded: boolean;
}

const DELTA_RULES_SHARED =
  "STRICT DELTA-ONLY RULES: Emit ONLY non-obvious, project-specific deltas learned from failures or explicit corrections. " +
  "Copy filenames, paths, and extensions verbatim (e.g. keep .mjs in 'node tools/env/rebuild-manifest.mjs'); " +
  "copy exact environment variable assignments (e.g. WORKSPACE_ENV=ci, V2_MIGRATION_TOKEN=active), CLI flags (--apply, --strict), and runnable script commands verbatim; NEVER paraphrase concrete env vars or commands into vague prose like 'explicit workspace test environment'. " +
  "parameterize entity names using placeholders (<name>, <op>, <rule>, <service>) instead of hardcoding single-episode names (like 'refund' or 'csv'). " +
  "NEVER put valid recovery/verification commands or flags (like LEDGER_TEST_MODE=isolated or init-ledger-sandbox.mjs) in commandOrActionPatterns. " +
  "NEVER include generic LLM common-sense or exploratory read/discovery steps (e.g. 'ls', 'find', 'cat README', 'git status', 'read existing files to check conventions') — state any exact required export signature/format inline instead. " +
  "Never include secrets, ephemeral /tmp paths, or safety-check bypasses.";

/**
 * Stage 1 Single-Pass Unified Reflection Planner:
 * Invokes ONE Tier 1 `reflect_plan` call outputting genes, playbook deltas, optional ObservationFilter,
 * and whether Stage 2 Tier 2 skill distillation/patching is warranted.
 */
export async function planEpisodeReflection(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  existingPlaybookStatements: readonly string[];
  existingSkills?: readonly { slug: string; name: string; description: string }[];
  shouldRunSkillDistill?: boolean;
  failingSkillSlug?: string;
  hasUncoveredNoisyOutput?: boolean;
}): Promise<ReflectionPlanResult> {
  const portableChains = params.analysis.recoveryChains.filter(
    (c) => c.failureDomain === "portable_core"
  );
  const hostOverlayUpdates: HostOverlayUpdate[] = [];

  if (params.analysis.recoveryChains.length > 0 && portableChains.length === 0) {
    const now = Date.now();
    const overlayChain = params.analysis.recoveryChains[0]!;
    hostOverlayUpdates.push({
      targetSlug: slugify(overlayChain.failedAction.canonicalAction, 64),
      hostId: params.episode.hostId,
      overlay: {
        hostId: params.episode.hostId,
        toolNameMap: {
          [overlayChain.failedAction.canonicalAction]: overlayChain.failedAction.hostToolName
        },
        paramNameMap: {},
        formatGuardrails: [
          `Avoid host tool format error (${overlayChain.errorSignature}): ${overlayChain.failedObservation.outputSnippetRedacted.slice(0, 160)}`
        ],
        updatedAt: now
      }
    });
  }

  const needGene = params.analysis.hasErrorRecovery && portableChains.length > 0;
  const needPlaybook =
    params.analysis.hasUserCorrection ||
    (params.analysis.hasErrorRecovery && portableChains.length > 0) ||
    Boolean(params.shouldRunSkillDistill) ||
    params.analysis.isMultiStepVerified;
  const needFilter =
    (params.hasUncoveredNoisyOutput ?? params.analysis.hasOversizedNoisyOutput) &&
    params.analysis.hasOversizedNoisyOutput;
  const needSkill = Boolean(params.shouldRunSkillDistill);
  const hasCoverageFailure = params.analysis.hasSkillCoverageFailure;

  if (!needGene && !needPlaybook && !needFilter && !needSkill && !hasCoverageFailure) {
    return {
      candidates: [],
      hostOverlayUpdates,
      skillAction: "none",
      targetSkillSlug: null,
      skillRationale: "No portable reflection deltas warranted.",
      costUsd: 0,
      budgetExceeded: false
    };
  }

  const portableAnalysis: FrictionAnalysis = {
    ...params.analysis,
    recoveryChains: portableChains
  };

  const extraTags: Record<string, string> = {
    niche_domain: portableChains[0]?.actionCategory === "browser_gui" ? "ui_flow" : "build_test",
    need_gene: String(needGene),
    need_playbook: String(needPlaybook),
    need_filter: String(needFilter),
    need_skill: String(needSkill),
    has_coverage_failure: String(hasCoverageFailure)
  };
  if (params.failingSkillSlug) {
    extraTags["failing_skill_slug"] = params.failingSkillSlug;
  }
  if (params.existingSkills && params.existingSkills.length > 0) {
    extraTags["existing_skills"] = `\n${params.existingSkills
      .slice(0, 15)
      .map((s) => `- ${s.slug}: ${s.name} — ${s.description}`)
      .join("\n")}\n`;
  }
  if (params.existingPlaybookStatements.length > 0) {
    extraTags["existing_playbooks"] = `\n${params.existingPlaybookStatements
      .slice(0, 20)
      .map((s) => `- ${s}`)
      .join("\n")}\n`;
  }

  const userPrompt = buildCompactEpisodePrompt(
    params.episode,
    portableAnalysis,
    params.outcomes,
    extraTags
  );

  const systemPrompt =
    "You are RSION's Unified Reflection Planner. Produce one concise delta plan covering genes, playbookEntries, filterPlugin, and skillAction. " +
    DELTA_RULES_SHARED +
    " RULES PER TYPE: " +
    "1) strategy_gene.commandOrActionPatterns MUST be concise, unanchored ReDoS-safe regexes matching ONLY the failing command/flag anti-pattern from <failed_command> while clearly distinguishing it from the verified fix (NEVER overly rigid full-line '^...$' patterns and NEVER positive workflow steps like 'Create src/handlers/<op>.mjs'); set actionMode='block_recommended' only for high-confidence (>=0.85) failing patterns. " +
    "2) playbookEntries statements MUST be <= 180 chars and strictly non-duplicate deltas vs <existing_playbooks>. Whenever <user_correction> contains permanent user/team preferences (code headers, exports, reply formatting), emit dedicated playbookEntries with entryKind='user_preference' preserving every exact literal string verbatim. NEVER store ephemeral per-task identifiers (Docker container IDs, single GitHub issue/PR/ticket IDs) or one-off harness instructions as user_preference. On verified multi-step codebase tasks (even with zero errors), emit <= 1 concise empirical_invariant (section='architecture' or 'domain_rules' or 'commands') capturing a non-obvious reusable repo invariant: exact subsystem source file path -> class/function responsibility & matching test file/command (skip if trivial or already in <existing_playbooks>). " +
    "3) filterPlugin (only when <need_filter>true</need_filter>) must use <= 5 safe regexes, preserve ERROR/FAIL/Exception signals, match the noisy log prefix in contentSignatureRegex (e.g. '\\[TRACE\\]'), and either set canonicalActionRegex=null when contentSignatureRegex is specific OR use an unanchored noisy subcommand substring (e.g. 'diagnose', NEVER '^...$' and NEVER incidental commands like 'ls' or 'cd'). " +
    "4) Set skillAction='pin_patch' if <has_coverage_failure>true</has_coverage_failure>. Pick skillAction='create' or 'update_existing' ONLY when <need_skill>true</need_skill> (or when replacing a suspect skill in <existing_skills>) for a multi-task reusable workflow (build, scaffold, deploy, test harness — NEVER for one-off single-issue bugfixes); when <need_skill>false</need_skill> or <existing_skills> already covers the subsystem cleanly, ALWAYS set skillAction='none'.";

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier1",
    operation: "reflect_plan",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt,
    userPrompt,
    wireSchema: ReflectionPlanWireSchema,
    schemaName: "rsion_reflect_plan"
  });

  if (!invoke.ok) {
    return {
      candidates: [],
      hostOverlayUpdates,
      skillAction: "none",
      targetSkillSlug: null,
      skillRationale: "",
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  const plan = invoke.result.data;
  const costUsd = invoke.result.usage.costUsd;
  const candidates: DualLayerAsset[] = [];

  if (needGene) {
    const chain = portableChains[0];
    for (const geneWire of plan.genes) {
      const mat = materializeGeneFromWire({
        wire: geneWire,
        episode: params.episode,
        chain,
        outcomes: params.outcomes,
        policyKey: params.policyKey,
        driftAnchors: params.driftAnchors,
        costUsd: costUsd / Math.max(1, plan.genes.length)
      });
      if (mat.hostOverlayUpdate) hostOverlayUpdates.push(mat.hostOverlayUpdate);
      if (mat.asset) candidates.push(mat.asset);
    }
  }

  if (needPlaybook && plan.playbookEntries.length > 0) {
    candidates.push(
      ...materializePlaybookFromWire({
        entries: plan.playbookEntries,
        episode: params.episode,
        outcomes: params.outcomes,
        policyKey: params.policyKey,
        driftAnchors: params.driftAnchors,
        existingPlaybookStatements: params.existingPlaybookStatements,
        totalCostUsd: costUsd
      })
    );
  }

  if (needFilter) {
    if (plan.filterPlugin) {
      candidates.push(
        materializeFilterFromWire({
          wire: plan.filterPlugin,
          episode: params.episode,
          analysis: params.analysis,
          outcomes: params.outcomes,
          policyKey: params.policyKey,
          driftAnchors: params.driftAnchors,
          costUsd
        })
      );
    } else {
      const fallback = buildFallbackObservationFilter({
        episode: params.episode,
        analysis: params.analysis,
        outcomes: params.outcomes,
        policyKey: params.policyKey,
        driftAnchors: params.driftAnchors,
        costUsd
      });
      if (fallback) candidates.push(fallback);
    }
  }

  return {
    plan,
    candidates,
    hostOverlayUpdates,
    skillAction: plan.skillAction,
    targetSkillSlug: plan.targetSkillSlug,
    skillRationale: plan.skillRationale,
    costUsd,
    budgetExceeded: false
  };
}

export async function distillStrategyGene(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
}): Promise<DistillResult> {
  // TECH_SPEC §9.2 Failure Decoupler:
  // Host/model format mistakes (`host_overlay`) must NEVER create or pollute Layer I `portableCore`.
  const portableChains = params.analysis.recoveryChains.filter(
    (c) => c.failureDomain === "portable_core"
  );
  if (params.analysis.recoveryChains.length > 0 && portableChains.length === 0) {
    const now = Date.now();
    const overlayChain = params.analysis.recoveryChains[0]!;
    return {
      candidates: [],
      hostOverlayUpdates: [
        {
          targetSlug: slugify(overlayChain.failedAction.canonicalAction, 64),
          hostId: params.episode.hostId,
          overlay: {
            hostId: params.episode.hostId,
            toolNameMap: {
              [overlayChain.failedAction.canonicalAction]: overlayChain.failedAction.hostToolName
            },
            paramNameMap: {},
            formatGuardrails: [
              `Avoid host tool format error (${overlayChain.errorSignature}): ${overlayChain.failedObservation.outputSnippetRedacted.slice(0, 160)}`
            ],
            updatedAt: now
          }
        }
      ],
      costUsd: 0,
      budgetExceeded: false
    };
  }

  const portableAnalysis: FrictionAnalysis = {
    ...params.analysis,
    recoveryChains: portableChains
  };
  const userPrompt = buildCompactEpisodePrompt(params.episode, portableAnalysis, params.outcomes, {
    niche_domain: portableChains[0]?.actionCategory === "browser_gui" ? "ui_flow" : "build_test"
  });

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier1",
    operation: "distill_gene",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt:
      "You are RSION's Strategy Gene distiller. Extract one concise pitfall antibody with verified fix and dead ends. " +
      DELTA_RULES_SHARED +
      " strategy_gene.commandOrActionPatterns MUST be ReDoS-safe regexes matching ONLY the FAILING/ANTI-PATTERN command or parameter from <failed_command> (NEVER positive workflow steps like 'Create src/handlers/<op>.mjs').",
    userPrompt,
    wireSchema: GeneWireSchema,
    schemaName: "rsion_distill_gene"
  });

  if (!invoke.ok) {
    return {
      candidates: [],
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  const mat = materializeGeneFromWire({
    wire: invoke.result.data,
    episode: params.episode,
    chain: portableChains[0],
    outcomes: params.outcomes,
    policyKey: params.policyKey,
    driftAnchors: params.driftAnchors,
    costUsd: invoke.result.usage.costUsd
  });

  return {
    candidates: mat.asset ? [mat.asset] : [],
    hostOverlayUpdates: mat.hostOverlayUpdate ? [mat.hostOverlayUpdate] : undefined,
    costUsd: invoke.result.usage.costUsd,
    budgetExceeded: false
  };
}

export async function distillContrastiveSkill(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  existingSkills?: readonly { slug: string; name: string; description: string }[];
  targetSkillSlug?: string;
  allowedScriptedToolBinaries?: readonly string[];
  tier?: "tier1" | "tier2";
}): Promise<DistillResult> {
  const existingSkillsTag =
    params.existingSkills && params.existingSkills.length > 0
      ? params.existingSkills
          .slice(0, 15)
          .map((s) => `- ${s.slug}: ${s.name} — ${s.description}`)
          .join("\n")
      : "";
  const extraTags: Record<string, string> = {};
  if (existingSkillsTag) {
    extraTags["existing_skills"] = `\n${existingSkillsTag}\n`;
  }
  if (params.targetSkillSlug) {
    extraTags["skill_slug"] = params.targetSkillSlug;
  }

  const userPrompt = buildCompactEpisodePrompt(
    params.episode,
    params.analysis,
    params.outcomes,
    extraTags
  );
  const systemPrompt =
    "You are RSION's Contrastive Skill Distiller (SKILL-KD). Contrast failed attempts against the verified successful path to produce <= 4 concise, high-leverage action-delta steps (<= 160 chars per instruction, compact total <= 240 tokens). " +
    DELTA_RULES_SHARED +
    " When the workflow already passed external verification cleanly, calibrate confidence in 0.80-0.95 (do not emit under-confident 0.50-0.65 scores). Preserve exact file paths and extensions verbatim (.mjs/.ts/.sh) while parameterizing target names (<name>/<op>/<service>). Populate scriptedTool ONLY when the workflow's core verification or rebuild step uses a deterministic allowlisted binary (node, pnpm, npm, git, vitest, pytest, cargo, go), with timeoutMs MUST be an integer between 500 and 30000; otherwise set scriptedTool=null." +
    (existingSkillsTag
      ? " If this episode refines one of <existing_skills>, reuse its exact slug so RSION updates it in place instead of duplicating."
      : "");

  const invoke = await params.router.tryInvokeStructured({
    tier: params.tier ?? "tier1",
    operation: "distill_skill",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt,
    userPrompt,
    wireSchema: SkillWireSchema,
    schemaName: "rsion_distill_skill"
  });

  if (!invoke.ok) {
    return {
      candidates: [],
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  const w: SkillWire = invoke.result.data;
  const now = Date.now();
  const verifiedPassCount = params.outcomes.filter((o) => o.outcome === "verified_pass").length;
  const validatedScriptedTool = w.scriptedTool
    ? buildScriptedToolSpecFromWire(
        w.scriptedTool,
        params.allowedScriptedToolBinaries,
        params.episode.scope.workspaceRoot
      )
    : synthesizeScriptedToolFromEpisode(
        params.episode,
        w.slug,
        params.allowedScriptedToolBinaries,
        params.episode.scope.workspaceRoot
      );

  const asset = DualLayerAssetSchema.parse({
    assetId: generateId("skill"),
    projectId: params.episode.projectId,
    assetType: "procedural_skill",
    slug: slugify(w.slug, 48),
    nicheBucket: `skill:${slugify(w.nicheDomainTag, 40)}`,
    status: "candidate",
    version: 1,
    policyKey: params.policyKey,
    portableCore: {
      kind: "procedural_skill",
      name: w.name,
      slug: slugify(w.slug, 48),
      description: w.description,
      whenToUse: w.whenToUse,
      preconditions: w.preconditions,
      steps: w.steps.map((s) => ({
        stepId: s.stepId,
        order: s.order,
        title: s.title,
        instruction: s.instruction,
        expectedCheck: s.expectedCheck ?? undefined,
        matchHints: s.matchHints,
        required: s.required
      })),
      antiPatterns: w.antiPatterns,
      verificationChecklist: w.verificationChecklist,
      coverageStats: { totalRuns: 0, stepMetrics: {} },
      ...(validatedScriptedTool ? { scriptedToolSpec: validatedScriptedTool } : {})
    },
    hostOverlays: {},
    confidence: w.confidence,
    evidenceEpisodeIds: [params.episode.episodeId],
    externalEvidenceCount: verifiedPassCount,
    roiCostUsd: invoke.result.usage.costUsd,
    driftAnchorSnapshot: params.driftAnchors,
    createdAt: now,
    updatedAt: now
  });

  return {
    candidates: [asset],
    costUsd: invoke.result.usage.costUsd,
    budgetExceeded: false
  };
}

export async function curatePlaybookDeltas(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
  existingPlaybookStatements: readonly string[];
}): Promise<DistillResult> {
  const existingSummary =
    params.existingPlaybookStatements.length > 0
      ? `Existing playbook entries (emit ONLY incremental non-duplicate deltas <= 180 chars, NEVER rewrite existing entries):\n${params.existingPlaybookStatements
          .slice(0, 20)
          .map((s) => `- ${s}`)
          .join("\n")}\n\n`
      : "";

  const userPrompt =
    existingSummary +
    buildCompactEpisodePrompt(params.episode, params.analysis, params.outcomes);

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier1",
    operation: "curate_playbook",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt:
      "You are RSION's ACE Playbook Delta curator. Emit compact incremental deltas (statements <= 180 chars) separating subjective user_preference from externally-verified empirical_invariant entries. NEVER store ephemeral per-task identifiers (Docker container IDs, single GitHub issue/PR/ticket IDs) or one-off harness instructions as user_preference. " +
      DELTA_RULES_SHARED +
      " Never rewrite the full playbook.",
    userPrompt,
    wireSchema: PlaybookDeltaWireSchema,
    schemaName: "rsion_curate_playbook"
  });

  if (!invoke.ok) {
    return {
      candidates: [],
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  const w: PlaybookDeltaWire = invoke.result.data;
  const candidates = materializePlaybookFromWire({
    entries: w.entries,
    episode: params.episode,
    outcomes: params.outcomes,
    policyKey: params.policyKey,
    driftAnchors: params.driftAnchors,
    existingPlaybookStatements: params.existingPlaybookStatements,
    totalCostUsd: invoke.result.usage.costUsd
  });

  return {
    candidates,
    costUsd: invoke.result.usage.costUsd,
    budgetExceeded: false
  };
}

export async function synthesizeObservationFilter(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
}): Promise<DistillResult> {
  const noisy = params.analysis.noisyObservations[0];
  const userPrompt = buildCompactEpisodePrompt(params.episode, params.analysis, params.outcomes, {
    action_category: noisy?.action.actionCategory ?? "shell"
  });

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier1",
    operation: "synthesize_filter",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt:
      "You are RSION's ObservationFilter synthesizer. Produce a purely declarative pipeline (<= 5 ReDoS-safe regexes total, zero executable code) matching the noisy log prefix in contentSignatureRegex (e.g. '\\[TRACE\\]') and setting canonicalActionRegex=null when contentSignatureRegex is specific OR matching only the noisy subcommand substring (e.g. 'diagnose', NOT '^...$' and NEVER 'ls'/'cd'/'cat') that trims repetitive noise from <noisy_sample> while preserving ERROR/FAIL/Exception signals. " +
      DELTA_RULES_SHARED,
    userPrompt,
    wireSchema: FilterPluginWireSchema,
    schemaName: "rsion_synthesize_filter"
  });

  if (!invoke.ok) {
    if (invoke.reason === "budget_exceeded") {
      return {
        candidates: [],
        costUsd: 0,
        budgetExceeded: true
      };
    }
    const fallback = buildFallbackObservationFilter({
      episode: params.episode,
      analysis: params.analysis,
      outcomes: params.outcomes,
      policyKey: params.policyKey,
      driftAnchors: params.driftAnchors
    });
    return {
      candidates: fallback ? [fallback] : [],
      costUsd: 0,
      budgetExceeded: false
    };
  }

  const asset = materializeFilterFromWire({
    wire: invoke.result.data,
    episode: params.episode,
    analysis: params.analysis,
    outcomes: params.outcomes,
    policyKey: params.policyKey,
    driftAnchors: params.driftAnchors,
    costUsd: invoke.result.usage.costUsd
  });

  return {
    candidates: [asset],
    costUsd: invoke.result.usage.costUsd,
    budgetExceeded: false
  };
}
