import { z } from "zod";
import {
  ActionCategorySchema,
  AssetStatusSchema,
  AssetTypeSchema,
  PolicyKeySchema
} from "./protocol.js";

/** Layer II: Host & Model Adaptation Overlay (never contaminates Layer I PortableCore) */
export const HostOverlaySchema = z.object({
  hostId: z.string().min(1),
  backboneModelPattern: z.string().optional(),
  toolNameMap: z.record(z.string(), z.string()).default({}),
  paramNameMap: z.record(z.string(), z.string()).default({}),
  guardPatternOverride: z.string().optional(),
  injectionChannelOverride: z
    .enum(["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue", "workspace_file"])
    .optional(),
  formatGuardrails: z.array(z.string()).default([]),
  updatedAt: z.number().int().nonnegative()
});
export type HostOverlay = z.infer<typeof HostOverlaySchema>;

/** Declarative parameterized pre-action rule synthesized from failed -> recovered shell diffs */
export const ParameterGuardRuleSchema = z.object({
  commandRegex: z.string().min(2).max(200),
  mustIncludeFlagRegex: z.string().min(1).max(200).optional(),
  forbidFlagRegex: z.string().min(1).max(200).optional(),
  requiredEnvVar: z.string().regex(/^[A-Z_][A-Z0-9_]{1,63}$/).optional(),
  reason: z.string().min(3).max(240).optional()
});
export type ParameterGuardRule = z.infer<typeof ParameterGuardRuleSchema>;

/** Asset Type 1: Atomic Strategy Genes & Pitfall Antibodies */
export const StrategyGeneCoreSchema = z.object({
  kind: z.literal("strategy_gene"),
  title: z.string().min(3).max(120),
  summary: z.string().min(10).max(500),
  triggerCategories: z.array(ActionCategorySchema).min(1),
  triggerKeywords: z.array(z.string()).default([]),
  commandOrActionPatterns: z.array(z.string()).default([]),
  parameterGuards: z.array(ParameterGuardRuleSchema).max(6).default([]),
  errorSignatures: z.array(z.string()).default([]),
  failureHistory: z
    .array(
      z.object({
        errorSignature: z.string(),
        symptom: z.string().max(300),
        rootCause: z.string().max(300),
        episodeId: z.string()
      })
    )
    .default([]),
  deadEnds: z.array(z.string().max(240)).max(8).default([]),
  actionPolicy: z.object({
    mode: z.enum(["advise", "block_recommended"]).default("advise"),
    rule: z.string().min(5).max(500),
    verifiedFix: z.string().min(5).max(800),
    suggestedCommand: z.string().max(400).optional()
  }),
  verificationContract: z.object({
    verifierIds: z.array(z.string()).min(1),
    expectedSignal: z.string().min(3).max(300)
  }),
  scopePathPatterns: z.array(z.string()).default([])
});
export type StrategyGeneCore = z.infer<typeof StrategyGeneCoreSchema>;

/** Asset Type 2: Coverage-Tracked Procedural Skills & Scripted Tools */
export const SkillStepSchema = z.object({
  stepId: z.string().regex(/^step_[a-z0-9_]{1,32}$/),
  order: z.number().int().positive(),
  title: z.string().min(2).max(120),
  instruction: z.string().min(5).max(800),
  expectedCheck: z.string().max(300).optional(),
  matchHints: z.array(z.string()).default([]),
  required: z.boolean().default(true)
});
export type SkillStep = z.infer<typeof SkillStepSchema>;

export const ScriptedToolSpecSchema = z.object({
  toolName: z.string().regex(/^rsion_tool_[a-z0-9_]{2,48}$/),
  description: z.string().min(5).max(512),
  inputSchema: z.record(z.string(), z.unknown()),
  runnerType: z.enum(["argv_command", "http_template"]),
  argvTemplate: z.array(z.string()).optional(),
  httpTemplate: z
    .object({
      method: z.enum(["GET", "POST", "PUT", "PATCH"]),
      urlTemplate: z.string(),
      headers: z.record(z.string(), z.string()).default({})
    })
    .optional(),
  timeoutMs: z.number().int().min(500).max(30_000).default(10_000)
});
export type ScriptedToolSpec = z.infer<typeof ScriptedToolSpecSchema>;

export const ProceduralSkillCoreSchema = z.object({
  kind: z.literal("procedural_skill"),
  name: z.string().min(3).max(80),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/),
  description: z.string().min(10).max(400),
  whenToUse: z.array(z.string()).min(1).max(10),
  preconditions: z.array(z.string()).default([]),
  steps: z.array(SkillStepSchema).min(2).max(20),
  antiPatterns: z.array(z.string()).max(10).default([]),
  verificationChecklist: z.array(z.string()).min(1).max(10),
  coverageStats: z
    .object({
      totalRuns: z.number().int().nonnegative().default(0),
      stepMetrics: z
        .record(
          z.string(),
          z.object({
            followed: z.number().int().nonnegative(),
            skipped: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative()
          })
        )
        .default({})
    })
    .default({ totalRuns: 0, stepMetrics: {} }),
  scriptedToolSpec: ScriptedToolSpecSchema.optional()
});
export type ProceduralSkillCore = z.infer<typeof ProceduralSkillCoreSchema>;

/** Asset Type 3: ACE Incremental Project Playbook & Preference Model */
export const PlaybookDeltaCoreBaseSchema = z.object({
  kind: z.literal("playbook_delta"),
  entryKind: z.enum(["user_preference", "empirical_invariant"]),
  section: z.enum([
    "architecture",
    "conventions",
    "commands",
    "pitfalls",
    "preferences",
    "domain_rules"
  ]),
  statement: z.string().min(5).max(400),
  rationale: z.string().min(3).max(400),
  priority: z.number().int().min(1).max(100).default(50),
  tokenEstimate: z.number().int().positive().max(250),
  supersedesAssetId: z.string().optional(),
  verifiedEvidenceRef: z
    .object({
      episodeId: z.string().min(1),
      verifierId: z.string().min(1),
      outcome: z.literal("verified_pass")
    })
    .optional()
});

export const PlaybookDeltaCoreSchema = PlaybookDeltaCoreBaseSchema.superRefine((val, ctx) => {
  if (val.entryKind === "empirical_invariant" && !val.verifiedEvidenceRef) {
    ctx.addIssue({
      code: "custom",
      path: ["verifiedEvidenceRef"],
      message:
        "empirical_invariant playbook entries require a verified_pass external evidence reference"
    });
  }
});
export type PlaybookDeltaCore = z.infer<typeof PlaybookDeltaCoreSchema>;

/** Asset Type 4: Modular Runtime Harness Plugins (100% Declarative — Zero eval()) */
export const FilterOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("strip_ansi") }),
  z.object({
    op: z.literal("dedupe_consecutive_lines"),
    maxRepeat: z.number().int().min(1).max(10).default(2)
  }),
  z.object({ op: z.literal("drop_lines_matching"), pattern: z.string().max(200) }),
  z.object({
    op: z.literal("keep_lines_matching"),
    pattern: z.string().max(200),
    contextLines: z.number().int().min(0).max(5).default(1)
  }),
  z.object({
    op: z.literal("keep_head_tail_lines"),
    head: z.number().int().min(5).max(200),
    tail: z.number().int().min(5).max(200)
  }),
  z.object({ op: z.literal("json_pick_fields"), fields: z.array(z.string()).min(1).max(30) }),
  z.object({ op: z.literal("truncate_max_tokens"), maxTokens: z.number().int().min(50).max(2000) })
]);
export type FilterOperation = z.infer<typeof FilterOperationSchema>;

export const RuntimePluginCoreSchema = z.object({
  kind: z.literal("runtime_plugin"),
  pluginKind: z.enum(["observation_filter", "pre_action_validator", "delegated_reading_policy"]),
  title: z.string().min(3).max(120),
  description: z.string().min(5).max(400),
  targetActionCategories: z.array(ActionCategorySchema).min(1),
  matchRule: z.object({
    canonicalActionRegex: z.string().max(200).optional(),
    minOutputTokens: z.number().int().nonnegative().optional(),
    contentSignatureRegex: z.string().max(200).optional()
  }),
  filterPipeline: z.array(FilterOperationSchema).max(8).optional(),
  validatorRule: z
    .object({
      disallowedParamRegex: z.string().max(200),
      severity: z.enum(["advisory", "block_recommended"]),
      message: z.string().max(300),
      suggestedFix: z.string().max(400).optional()
    })
    .optional(),
  avgTokensSaved: z.number().nonnegative().default(0),
  falsePositiveCount: z.number().int().nonnegative().default(0)
});
export type RuntimePluginCore = z.infer<typeof RuntimePluginCoreSchema>;

export const PortableCoreSchema = z
  .discriminatedUnion("kind", [
    StrategyGeneCoreSchema,
    ProceduralSkillCoreSchema,
    PlaybookDeltaCoreBaseSchema,
    RuntimePluginCoreSchema
  ])
  .superRefine((val, ctx) => {
    if (
      val.kind === "playbook_delta" &&
      val.entryKind === "empirical_invariant" &&
      !val.verifiedEvidenceRef
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedEvidenceRef"],
        message:
          "empirical_invariant playbook entries require a verified_pass external evidence reference"
      });
    }
  });
export type PortableCore = z.infer<typeof PortableCoreSchema>;

export const DualLayerAssetSchema = z.object({
  assetId: z.string().min(1),
  projectId: z.string().min(1),
  assetType: AssetTypeSchema,
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,64}$/),
  nicheBucket: z.string().min(1).max(96),
  status: AssetStatusSchema,
  version: z.number().int().positive(),
  parentAssetId: z.string().optional(),
  policyKey: PolicyKeySchema,
  portableCore: PortableCoreSchema,
  hostOverlays: z.record(z.string(), HostOverlaySchema).default({}),
  confidence: z.number().min(0).max(1),
  evidenceEpisodeIds: z.array(z.string()).default([]),
  externalEvidenceCount: z.number().int().nonnegative().default(0),
  hitCount: z.number().int().nonnegative().default(0),
  successCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  negativeTransferCount: z.number().int().nonnegative().default(0),
  breakEvenRatio: z.number().nonnegative().default(0),
  roiTokensSaved: z.number().int().nonnegative().default(0),
  roiCostUsd: z.number().nonnegative().default(0),
  pinned: z.boolean().default(false),
  muted: z.boolean().default(false),
  driftAnchorSnapshot: z.record(z.string(), z.string()).default({}),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastHitAt: z.number().int().nonnegative().optional()
});
export type DualLayerAsset = z.infer<typeof DualLayerAssetSchema>;

export const AdmissionGateIdSchema = z.enum([
  "external_grounding",
  "safety_constitution",
  "evoprivacy_policy_key",
  "rrsi_budget",
  "onus_predecessor"
]);
export type AdmissionGateId = z.infer<typeof AdmissionGateIdSchema>;

export const AdmissionGateVerdictSchema = z.object({
  gate: AdmissionGateIdSchema,
  passed: z.boolean(),
  reasonCode: z.string().optional(),
  message: z.string()
});
export type AdmissionGateVerdict = z.infer<typeof AdmissionGateVerdictSchema>;

export const AdmissionReportSchema = z.object({
  admitted: z.boolean(),
  failedGate: AdmissionGateIdSchema.optional(),
  reasonCode: z.string().optional(),
  verdicts: z.array(AdmissionGateVerdictSchema),
  evictedAssetIds: z.array(z.string()).default([]),
  assignedStatus: AssetStatusSchema.optional(),
  evaluatedAt: z.number().int().nonnegative()
});
export type AdmissionReport = z.infer<typeof AdmissionReportSchema>;

export const AssetRevisionSchema = z.object({
  revId: z.string().min(1),
  assetId: z.string().min(1),
  parentRevId: z.string().optional(),
  version: z.number().int().positive(),
  changeReason: z.string(),
  diff: z.record(z.string(), z.unknown()),
  fullSnapshot: DualLayerAssetSchema,
  predecessorEval: z.record(z.string(), z.unknown()).default({}),
  admissionReport: AdmissionReportSchema.optional(),
  createdAt: z.number().int().nonnegative()
});
export type AssetRevision = z.infer<typeof AssetRevisionSchema>;

export const MetaPolicyComponentSchema = z.enum([
  "analyzer",
  "distiller",
  "retriever",
  "verifier",
  "patcher"
]);
export type MetaPolicyComponent = z.infer<typeof MetaPolicyComponentSchema>;

export const MetaPolicySchema = z.object({
  policyId: z.string().min(1),
  component: MetaPolicyComponentSchema,
  version: z.number().int().positive(),
  status: z.enum(["active", "candidate", "archived"]),
  config: z.record(z.string(), z.unknown()),
  evalSummary: z.record(z.string(), z.unknown()).default({}),
  improverGain: z.number().default(0),
  createdAt: z.number().int().nonnegative()
});
export type MetaPolicy = z.infer<typeof MetaPolicySchema>;
