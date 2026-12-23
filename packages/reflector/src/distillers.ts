import type { CloudRouter } from "@rsion/cloud-router";
import {
  DualLayerAssetSchema,
  FilterPluginWireSchema,
  GeneWireSchema,
  PlaybookDeltaWireSchema,
  SkillWireSchema,
  estimateTokens,
  generateId,
  slugify,
  type DualLayerAsset,
  type ExternalOutcomeEvent,
  type FilterOperation,
  type FilterPluginWire,
  type GeneWire,
  type HostOverlay,
  type PlaybookDeltaWire,
  type PolicyKey,
  type SkillWire
} from "@rsion/uhal";
import type { EpisodeBundle } from "@rsion/verifiers";
import type { FrictionAnalysis } from "./friction.js";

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
    if (firstChain.recoveredAction) {
      const cmd = firstChain.recoveredAction.paramsRedacted["command"];
      if (typeof cmd === "string" && cmd.trim()) {
        lines.push(`<suggested_command>${cmd.trim().slice(0, 300)}</suggested_command>`);
        lines.push(`<verified_fix>Use verified command: ${cmd.trim().slice(0, 300)}</verified_fix>`);
      } else {
        lines.push(
          `<verified_fix>Apply verified ${firstChain.recoveredAction.canonicalAction} recovery</verified_fix>`
        );
      }
    }
  }

  if (analysis.userCorrections.length > 0) {
    const corr = analysis.userCorrections.map((u) => u.textRedacted).join(" | ").slice(0, 350);
    lines.push(`<user_correction>${corr}</user_correction>`);
  }

  lines.push(`Project: ${episode.projectId} | Host: ${episode.hostId}`);
  lines.push(
    `Outcomes: ${outcomes.map((o) => `${o.verifierId}=${o.outcome}(${o.confidence})`).join(", ")}`
  );
  lines.push("Trajectory (redacted):");
  for (const ev of episode.events.slice(0, 40)) {
    if (ev.type === "UserIntentOrSteering") {
      lines.push(`- USER[${ev.steeringSignal ?? "neutral"}]: ${ev.textRedacted.slice(0, 200)}`);
    } else if (ev.type === "AgentAction") {
      lines.push(
        `- ACTION[${ev.actionCategory}/${ev.canonicalAction}]: ${JSON.stringify(ev.paramsRedacted).slice(0, 220)}`
      );
    } else if (ev.type === "EnvironmentObservation") {
      lines.push(
        `- OBS[${ev.status}${ev.exitCode !== undefined ? ` exit=${ev.exitCode}` : ""}${ev.errorSignature ? ` sig=${ev.errorSignature}` : ""}]: ${ev.outputSnippetRedacted.slice(0, 260)}`
      );
    }
  }
  return lines.join("\n");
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
      "You are RSION's Strategy Gene distiller. Extract one compact, project-invariant pitfall antibody with verified fix and dead ends. Never include secrets or unsafe shortcuts.",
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

  const w: GeneWire = invoke.result.data;
  const now = Date.now();
  const chain = portableChains[0];

  // If the cloud distiller itself classified this as host/model-overlay only,
  // NEVER emit a new cross-host Layer I portableCore asset — emit only a Layer II HostOverlay update.
  if (w.isHostOverlayOnly) {
    const overlay: HostOverlay = {
      hostId: params.episode.hostId,
      toolNameMap: chain
        ? { [chain.failedAction.canonicalAction]: chain.failedAction.hostToolName }
        : {},
      paramNameMap: {},
      formatGuardrails:
        w.hostOverlayGuardrails.length > 0 ? w.hostOverlayGuardrails : [w.actionMode ? w.rule : w.summary],
      updatedAt: now
    };
    return {
      candidates: [],
      hostOverlayUpdates: [
        {
          targetSlug: slugify(w.slug, 64),
          hostId: params.episode.hostId,
          overlay
        }
      ],
      costUsd: invoke.result.usage.costUsd,
      budgetExceeded: false
    };
  }

  const mergedErrorSigs = [
    ...new Set([
      ...w.errorSignatures,
      ...(chain ? [chain.errorSignature] : [])
    ])
  ];

  const overlays: Record<string, HostOverlay> = {};
  if (chain || w.hostOverlayGuardrails.length > 0) {
    overlays[params.episode.hostId] = {
      hostId: params.episode.hostId,
      toolNameMap: chain
        ? { [chain.failedAction.canonicalAction]: chain.failedAction.hostToolName }
        : {},
      paramNameMap: {},
      formatGuardrails: w.hostOverlayGuardrails,
      updatedAt: now
    };
  }

  const verifiedIds = params.outcomes
    .filter((o) => o.outcome === "verified_pass")
    .map((o) => o.verifierId);

  const asset = DualLayerAssetSchema.parse({
    assetId: generateId("gene"),
    projectId: params.episode.projectId,
    assetType: "strategy_gene",
    slug: slugify(w.slug, 64),
    nicheBucket: `${w.triggerCategories[0] ?? "shell"}:${slugify(w.nicheDomainTag, 40)}`,
    status: "candidate",
    version: 1,
    policyKey: params.policyKey,
    portableCore: {
      kind: "strategy_gene",
      title: w.title,
      summary: w.summary,
      triggerCategories: w.triggerCategories,
      triggerKeywords: w.triggerKeywords,
      commandOrActionPatterns: w.commandOrActionPatterns,
      errorSignatures: mergedErrorSigs,
      failureHistory: mergedErrorSigs.slice(0, 3).map((sig) => ({
        errorSignature: sig,
        symptom: w.symptom,
        rootCause: w.rootCause,
        episodeId: params.episode.episodeId
      })),
      deadEnds: w.deadEnds.slice(0, 8),
      actionPolicy: {
        // Brand-new genes start conservative (`advise`) unless promoted to Proven later
        mode: w.actionMode === "block_recommended" ? "advise" : w.actionMode,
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
    evidenceEpisodeIds: [params.episode.episodeId],
    externalEvidenceCount: verifiedIds.length,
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

export async function distillContrastiveSkill(params: {
  router: CloudRouter;
  episode: EpisodeBundle;
  analysis: FrictionAnalysis;
  outcomes: readonly ExternalOutcomeEvent[];
  policyKey: PolicyKey;
  driftAnchors: Record<string, string>;
}): Promise<DistillResult> {
  const userPrompt = buildCompactEpisodePrompt(params.episode, params.analysis, params.outcomes);

  const invoke = await params.router.tryInvokeStructured({
    tier: "tier2",
    operation: "distill_skill",
    projectId: params.episode.projectId,
    episodeId: params.episode.episodeId,
    systemPrompt:
      "You are RSION's Contrastive Skill Distiller (SKILL-KD). Contrast failed attempts against the verified successful path to produce a concise, step-tracked procedural SKILL.md.",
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
      coverageStats: { totalRuns: 0, stepMetrics: {} }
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
      ? `Existing playbook entries (emit ONLY incremental non-duplicate deltas, NEVER rewrite existing entries):\n${params.existingPlaybookStatements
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
      "You are RSION's ACE Playbook Delta curator. Emit compact incremental deltas separating subjective user_preference from externally-verified empirical_invariant entries. Never rewrite the full playbook.",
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
  const now = Date.now();
  const verifiedPass = params.outcomes.find(
    (o) => o.outcome === "verified_pass" && o.confidence >= 0.6
  );

  // Deduplicate against existing playbook statements to prevent Context Collapse / bloat
  const existingNorm = new Set(
    params.existingPlaybookStatements.map((s) => s.trim().toLowerCase())
  );

  const candidates: DualLayerAsset[] = [];
  for (const entry of w.entries) {
    if (existingNorm.has(entry.statement.trim().toLowerCase())) {
      continue;
    }
    const isEmpirical = entry.entryKind === "empirical_invariant";
    // Skip empirical_invariant if no verified_pass outcome exists (also enforced by Gate 1!)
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
      roiCostUsd: invoke.result.usage.costUsd / Math.max(1, w.entries.length),
      driftAnchorSnapshot: params.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    candidates.push(asset);
  }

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
      "You are RSION's Runtime Plugin synthesizer. Produce a purely declarative ObservationFilter pipeline (zero executable code, bounded safe regexes) that trims repetitive noise while preserving errors.",
    userPrompt,
    wireSchema: FilterPluginWireSchema,
    schemaName: "rsion_synthesize_filter"
  });

  if (!invoke.ok) {
    return {
      candidates: [],
      costUsd: 0,
      budgetExceeded: invoke.reason === "budget_exceeded"
    };
  }

  const w: FilterPluginWire = invoke.result.data;
  const now = Date.now();
  const verifiedPassCount = params.outcomes.filter((o) => o.outcome === "verified_pass").length;

  const asset = DualLayerAssetSchema.parse({
    assetId: generateId("plug"),
    projectId: params.episode.projectId,
    assetType: "runtime_plugin",
    slug: slugify(w.slug, 64),
    nicheBucket: `plugin:${w.targetActionCategories[0] ?? "shell"}`,
    status: "candidate",
    version: 1,
    policyKey: params.policyKey,
    portableCore: {
      kind: "runtime_plugin",
      pluginKind: "observation_filter",
      title: w.title,
      description: w.description,
      targetActionCategories: w.targetActionCategories,
      matchRule: {
        canonicalActionRegex: w.canonicalActionRegex ?? undefined,
        minOutputTokens: w.minOutputTokens ?? 600,
        contentSignatureRegex: w.contentSignatureRegex ?? undefined
      },
      filterPipeline: mapFilterWireOps(w.filterPipeline),
      avgTokensSaved: noisy ? Math.floor(noisy.observation.rawTokenCount * 0.6) : 500,
      falsePositiveCount: 0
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
