import { z } from "zod";

export const AdaptationLevelSchema = z.enum([
  "L1_PROXY",
  "L2_PROJECTED",
  "L3_HOOKS",
  "L4_SUBSTRATE"
]);
export type AdaptationLevel = z.infer<typeof AdaptationLevelSchema>;

export const SensitivityTierSchema = z.enum(["public", "internal", "restricted"]);
export type SensitivityTier = z.infer<typeof SensitivityTierSchema>;

export const ActionCategorySchema = z.enum([
  "shell",
  "file_read",
  "file_write",
  "mcp_tool",
  "http_api",
  "sql",
  "browser_gui",
  "subagent",
  "other"
]);
export type ActionCategory = z.infer<typeof ActionCategorySchema>;

export const AssetTypeSchema = z.enum([
  "strategy_gene",
  "procedural_skill",
  "playbook_delta",
  "runtime_plugin"
]);
export type AssetType = z.infer<typeof AssetTypeSchema>;

export const AssetStatusSchema = z.enum([
  "candidate",
  "shadow",
  "active",
  "proven",
  "scripted_tool",
  "patching",
  "suspect",
  "archived"
]);
export type AssetStatus = z.infer<typeof AssetStatusSchema>;

export const TokenBudgetSchema = z.object({
  l0MaxTokens: z.number().int().min(100).max(4000).default(800),
  l1MaxTokens: z.number().int().min(100).max(6000).default(1200),
  l2MaxTokens: z.number().int().min(50).max(1000).default(200)
});
export type TokenBudget = z.infer<typeof TokenBudgetSchema>;

export const SubstrateCapabilityProfileSchema = z.object({
  hostId: z.string().min(1).max(64),
  hostVersion: z.string().optional(),
  backboneModel: z.string().optional(),
  level: AdaptationLevelSchema,
  surfaces: z.object({
    observation: z.array(z.enum(["native_hook", "llm_proxy", "mcp_proxy", "otel", "sdk_middleware"])),
    injection: z.array(
      z.enum([
        "session_prefix",
        "turn_suffix",
        "tool_pre_hint",
        "tool_post_rescue",
        "workspace_file",
        "mcp_prompt"
      ])
    ),
    interception: z.array(
      z.enum([
        "pre_action_block",
        "pre_action_warn",
        "observation_transform",
        "custom_compaction",
        "none"
      ])
    ),
    toolRegistration: z.array(
      z.enum(["native_register_tool", "dynamic_mcp_tool", "agent_skills_dir", "prompt_only"])
    ),
    verifiers: z.array(
      z.enum(["cli_exit_git", "mcp_api_sql", "browser_dom_gui", "user_steering_rubric"])
    )
  }),
  tokenBudget: TokenBudgetSchema.default({ l0MaxTokens: 800, l1MaxTokens: 1200, l2MaxTokens: 200 })
});
export type SubstrateCapabilityProfile = z.infer<typeof SubstrateCapabilityProfileSchema>;

export const ScopeResolverTypeSchema = z.enum([
  "git_repo",
  "workspace_dir",
  "web_origin",
  "db_schema",
  "explicit_tag",
  "session_cluster"
]);
export type ScopeResolverType = z.infer<typeof ScopeResolverTypeSchema>;

export const ProjectScopeSchema = z.object({
  projectId: z.string().min(1).max(256),
  resolverType: ScopeResolverTypeSchema,
  workspaceRoot: z.string().optional(),
  subScope: z.string().optional(),
  driftAnchors: z.record(z.string(), z.string()).default({})
});
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

export const PolicyKeySchema = z.object({
  projectId: z.string().min(1).max(256),
  authContext: z.string().min(1).max(128).default("local_dev"),
  sensitivityTier: SensitivityTierSchema.default("internal")
});
export type PolicyKey = z.infer<typeof PolicyKeySchema>;

const BaseEventMeta = {
  eventId: z.string().optional(),
  sessionId: z.string().min(1),
  timestamp: z.number().int().nonnegative()
};

export const SessionLifecycleEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("SessionLifecycle"),
  phase: z.enum(["start", "resume", "compact", "end"]),
  scope: ProjectScopeSchema,
  policyKey: PolicyKeySchema,
  capability: SubstrateCapabilityProfileSchema
});
export type SessionLifecycleEvent = z.infer<typeof SessionLifecycleEventSchema>;

export const SteeringSignalSchema = z.enum(["neutral", "correction", "acceptance", "abort_retry"]);
export type SteeringSignal = z.infer<typeof SteeringSignalSchema>;

export const UserIntentOrSteeringEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("UserIntentOrSteering"),
  turnId: z.string().min(1),
  textRedacted: z.string(),
  steeringSignal: SteeringSignalSchema.optional(),
  intentEmbeddingOrTokens: z.array(z.string()).optional()
});
export type UserIntentOrSteeringEvent = z.infer<typeof UserIntentOrSteeringEventSchema>;

export const AgentActionEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("AgentAction"),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  actionCategory: ActionCategorySchema,
  hostToolName: z.string().min(1),
  canonicalAction: z.string().min(1),
  paramsRedacted: z.record(z.string(), z.unknown()).default({})
});
export type AgentActionEvent = z.infer<typeof AgentActionEventSchema>;

export const EnvironmentObservationEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("EnvironmentObservation"),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  status: z.enum(["ok", "error", "timeout", "blocked"]),
  exitCode: z.number().int().optional(),
  httpStatus: z.number().int().optional(),
  errorSignature: z.string().optional(),
  outputSnippetRedacted: z.string(),
  rawTokenCount: z.number().int().nonnegative(),
  filteredTokenCount: z.number().int().nonnegative().optional(),
  domOrStateHash: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
export type EnvironmentObservationEvent = z.infer<typeof EnvironmentObservationEventSchema>;

export const OutcomeStatusSchema = z.enum([
  "verified_pass",
  "verified_fail",
  "reverted",
  "partial",
  "inconclusive"
]);
export type OutcomeStatus = z.infer<typeof OutcomeStatusSchema>;

export const ExternalOutcomeEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("ExternalOutcome"),
  episodeId: z.string().optional(),
  verifierId: z.string().min(1),
  outcome: OutcomeStatusSchema,
  confidence: z.number().min(0).max(1),
  evidence: z.record(z.string(), z.unknown()).default({})
});
export type ExternalOutcomeEvent = z.infer<typeof ExternalOutcomeEventSchema>;

export const CoverageStepRecordSchema = z.object({
  stepId: z.string().min(1),
  state: z.enum(["followed", "skipped", "failed"])
});
export type CoverageStepRecord = z.infer<typeof CoverageStepRecordSchema>;

export const InterventionTelemetryEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("InterventionTelemetry"),
  turnId: z.string().min(1),
  interventionId: z.string().min(1),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive(),
  layer: z.enum(["L0", "L1", "L2"]),
  injectedTokens: z.number().int().nonnegative(),
  coverageSteps: z.array(CoverageStepRecordSchema).optional()
});
export type InterventionTelemetryEvent = z.infer<typeof InterventionTelemetryEventSchema>;

export const CanonicalEventSchema = z.discriminatedUnion("type", [
  SessionLifecycleEventSchema,
  UserIntentOrSteeringEventSchema,
  AgentActionEventSchema,
  EnvironmentObservationEventSchema,
  ExternalOutcomeEventSchema,
  InterventionTelemetryEventSchema
]);
export type CanonicalEvent = z.infer<typeof CanonicalEventSchema>;

export const WarmStartPacketDirectiveSchema = z.object({
  kind: z.literal("WarmStartPacket"),
  interventionId: z.string().min(1),
  layer: z.enum(["L0", "L1"]),
  cachePlacement: z.enum(["session_stable_prefix", "turn_trailing_annotation"]),
  content: z.string(),
  assetIds: z.array(z.string()),
  estimatedTokens: z.number().int().nonnegative()
});
export type WarmStartPacketDirective = z.infer<typeof WarmStartPacketDirectiveSchema>;

export const PreActionGuardDirectiveSchema = z.object({
  kind: z.literal("PreActionGuard"),
  interventionId: z.string().min(1),
  severity: z.enum(["advisory", "block_recommended"]),
  message: z.string(),
  suggestedFix: z.string().optional(),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive(),
  constitutionRuleId: z.string().optional()
});
export type PreActionGuardDirective = z.infer<typeof PreActionGuardDirectiveSchema>;

export const PostFailureRescueDirectiveSchema = z.object({
  kind: z.literal("PostFailureRescue"),
  interventionId: z.string().min(1),
  matchedErrorSignature: z.string(),
  verifiedFix: z.string(),
  avoidDeadEnds: z.array(z.string()),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive()
});
export type PostFailureRescueDirective = z.infer<typeof PostFailureRescueDirectiveSchema>;

export const SkillDispatchDirectiveSchema = z.object({
  kind: z.literal("SkillDispatch"),
  interventionId: z.string().min(1),
  mode: z.enum(["index_only", "full_body"]),
  skillId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  body: z.string().optional(),
  skillFilePath: z.string().optional()
});
export type SkillDispatchDirective = z.infer<typeof SkillDispatchDirectiveSchema>;

export const ObservationTransformDirectiveSchema = z.object({
  kind: z.literal("ObservationTransform"),
  interventionId: z.string().min(1),
  pluginId: z.string().min(1),
  transformedOutput: z.string(),
  tokensSaved: z.number().int().nonnegative(),
  rawSnapshotRef: z.string().optional()
});
export type ObservationTransformDirective = z.infer<typeof ObservationTransformDirectiveSchema>;

export const DynamicToolPublishDirectiveSchema = z.object({
  kind: z.literal("DynamicToolPublish"),
  toolName: z.string().regex(/^rsion_tool_[a-z0-9_]{2,48}$/),
  description: z.string().min(1).max(512),
  inputSchema: z.record(z.string(), z.unknown()),
  execEndpoint: z.string().min(1),
  sourceSkillId: z.string().min(1),
  assetId: z.string().min(1)
});
export type DynamicToolPublishDirective = z.infer<typeof DynamicToolPublishDirectiveSchema>;

export const InterventionDirectiveSchema = z.discriminatedUnion("kind", [
  WarmStartPacketDirectiveSchema,
  PreActionGuardDirectiveSchema,
  PostFailureRescueDirectiveSchema,
  SkillDispatchDirectiveSchema,
  ObservationTransformDirectiveSchema,
  DynamicToolPublishDirectiveSchema
]);
export type InterventionDirective = z.infer<typeof InterventionDirectiveSchema>;
