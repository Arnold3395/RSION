import { z } from "zod";
import {
  ActionCategorySchema,
  AssetStatusSchema,
  CanonicalEventSchema,
  DynamicToolPublishDirectiveSchema,
  InterventionDirectiveSchema,
  ObservationTransformDirectiveSchema,
  PolicyKeySchema,
  PostFailureRescueDirectiveSchema,
  PreActionGuardDirectiveSchema,
  ProjectScopeSchema,
  SensitivityTierSchema,
  SteeringSignalSchema,
  SubstrateCapabilityProfileSchema,
  WarmStartPacketDirectiveSchema
} from "./protocol.js";

export const CloudProviderKindSchema = z.enum(["openai", "anthropic", "gemini", "mock"]);
export type CloudProviderKind = z.infer<typeof CloudProviderKindSchema>;

export const PolicyRuleSchema = z.object({
  matchProjectGlob: z.string().optional(),
  matchHostId: z.string().optional(),
  matchWebOrigin: z.string().optional(),
  authContext: z.string().min(1).max(128),
  sensitivityTier: SensitivityTierSchema
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const CloudTierConfigSchema = z.object({
  provider: CloudProviderKindSchema,
  model: z.string().min(1),
  apiKeyEnv: z.string().default(""),
  baseUrl: z.string().default(""),
  maxInputTokens: z.number().int().min(500).max(200_000).default(8000),
  maxOutputTokens: z.number().int().min(256).max(32_000).default(2048),
  pricePer1MInputUsd: z.number().nonnegative().default(0.15),
  pricePer1MOutputUsd: z.number().nonnegative().default(0.6)
});
export type CloudTierConfig = z.infer<typeof CloudTierConfigSchema>;

export const RsionConfigSchema = z.object({
  version: z.literal(1).default(1),
  daemon: z
    .object({
      host: z.literal("127.0.0.1").default("127.0.0.1"),
      port: z.number().int().min(0).max(65535).default(19421),
      otlpPort: z.number().int().min(0).max(65535).default(43180),
      fastPathTimeoutMs: z.number().int().min(5).max(500).default(45)
    })
    .default({ host: "127.0.0.1", port: 19421, otlpPort: 43180, fastPathTimeoutMs: 45 }),
  proxy: z
    .object({
      llmPort: z.number().int().min(0).max(65535).default(19420),
      mcpHttpPort: z.number().int().min(0).max(65535).default(19422),
      upstreams: z
        .object({
          openai: z.string().url().default("https://api.openai.com/v1"),
          anthropic: z.string().url().default("https://api.anthropic.com"),
          gemini: z.string().url().default("https://generativelanguage.googleapis.com")
        })
        .default({
          openai: "https://api.openai.com/v1",
          anthropic: "https://api.anthropic.com",
          gemini: "https://generativelanguage.googleapis.com"
        })
    })
    .default({
      llmPort: 19420,
      mcpHttpPort: 19422,
      upstreams: {
        openai: "https://api.openai.com/v1",
        anthropic: "https://api.anthropic.com",
        gemini: "https://generativelanguage.googleapis.com"
      }
    }),
  policies: z
    .object({
      defaultAuthContext: z.string().min(1).max(128).default("local_dev"),
      defaultSensitivityTier: SensitivityTierSchema.default("internal"),
      allowHeaderPolicyOverride: z.boolean().default(false),
      rules: z.array(PolicyRuleSchema).default([])
    })
    .default({
      defaultAuthContext: "local_dev",
      defaultSensitivityTier: "internal",
      allowHeaderPolicyOverride: false,
      rules: []
    }),
  budget: z
    .object({
      dailyUsdCap: z.number().nonnegative().default(1.0),
      monthlyUsdCap: z.number().nonnegative().default(15.0),
      maxProjectMutationsPer24h: z.number().int().positive().default(10),
      maxActiveAssetsPerNiche: z.number().int().positive().default(8)
    })
    .default({
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      maxProjectMutationsPer24h: 10,
      maxActiveAssetsPerNiche: 8
    }),
  reflection: z
    .object({
      allowCloudForRestricted: z.boolean().default(false),
      frictionThresholdTier1: z.number().int().min(1).max(100).default(25),
      frictionThresholdTier2: z.number().int().min(1).max(100).default(65),
      skillDistillMinOccurrences: z.number().int().min(1).max(5).default(2),
      skillDistillTier: z.enum(["tier1", "tier2"]).default("tier1"),
      pinPatchTier: z.enum(["tier1", "tier2"]).default("tier1"),
      pinPatchMinFailures: z.number().int().min(1).max(5).default(2),
      pinPatchCooldownMs: z.number().int().min(0).default(60_000),
      metaRsiEveryNEpisodes: z.number().int().min(0).default(10),
      tier1: CloudTierConfigSchema.default({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "OPENAI_API_KEY",
        baseUrl: "",
        maxInputTokens: 8000,
        maxOutputTokens: 2048,
        pricePer1MInputUsd: 0.15,
        pricePer1MOutputUsd: 0.6
      }),
      tier2: CloudTierConfigSchema.default({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: "",
        maxInputTokens: 16000,
        maxOutputTokens: 4096,
        pricePer1MInputUsd: 3.0,
        pricePer1MOutputUsd: 15.0
      })
    })
    .default({
      allowCloudForRestricted: false,
      frictionThresholdTier1: 25,
      frictionThresholdTier2: 65,
      skillDistillMinOccurrences: 2,
      skillDistillTier: "tier1",
      pinPatchTier: "tier1",
      pinPatchMinFailures: 2,
      pinPatchCooldownMs: 60_000,
      metaRsiEveryNEpisodes: 10,
      tier1: {
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "OPENAI_API_KEY",
        baseUrl: "",
        maxInputTokens: 8000,
        maxOutputTokens: 2048,
        pricePer1MInputUsd: 0.15,
        pricePer1MOutputUsd: 0.6
      },
      tier2: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: "",
        maxInputTokens: 16000,
        maxOutputTokens: 4096,
        pricePer1MInputUsd: 3.0,
        pricePer1MOutputUsd: 15.0
      }
    }),
  security: z
    .object({
      entropyThresholdShort: z.number().min(3.0).max(6.0).default(4.2),
      entropyThresholdLong: z.number().min(3.0).max(6.0).default(4.5),
      minEntropyTokenLength: z.number().int().min(16).max(64).default(24),
      allowedScriptedToolBinaries: z
        .array(z.string())
        .default(["node", "pnpm", "npm", "git", "vitest", "pytest", "cargo", "go"]),
      allowProxyUpstreamHeaderOverride: z.boolean().default(false)
    })
    .default({
      entropyThresholdShort: 4.2,
      entropyThresholdLong: 4.5,
      minEntropyTokenLength: 24,
      allowedScriptedToolBinaries: ["node", "pnpm", "npm", "git", "vitest", "pytest", "cargo", "go"],
      allowProxyUpstreamHeaderOverride: false
    })
});
export type RsionConfig = z.infer<typeof RsionConfigSchema>;

export const ScopeResolveInputSchema = z.object({
  explicitProjectId: z.string().optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  dbDsnOrMeta: z
    .object({
      dialect: z.string().optional(),
      host: z.string().optional(),
      database: z.string().optional(),
      schema: z.string().optional()
    })
    .optional(),
  intentText: z.string().optional(),
  backboneModel: z.string().optional()
});
export type ScopeResolveInput = z.infer<typeof ScopeResolveInputSchema>;

export const PolicyHintsSchema = z.object({
  authContext: z.string().optional(),
  sensitivityTier: SensitivityTierSchema.optional(),
  fromHeader: z.boolean().optional()
});
export type PolicyHints = z.infer<typeof PolicyHintsSchema>;

export const SessionStartRequestSchema = z.object({
  sessionId: z.string().min(1),
  scopeInput: ScopeResolveInputSchema,
  policyHints: PolicyHintsSchema.optional(),
  policyKey: PolicyKeySchema.optional(),
  capability: SubstrateCapabilityProfileSchema
});
export type SessionStartRequest = z.infer<typeof SessionStartRequestSchema>;

export const SessionStartResponseSchema = z.object({
  sessionId: z.string(),
  episodeId: z.string(),
  scope: ProjectScopeSchema,
  policyKey: PolicyKeySchema,
  warmStart: WarmStartPacketDirectiveSchema.optional(),
  dynamicTools: z.array(DynamicToolPublishDirectiveSchema).default([]),
  elapsedMs: z.number(),
  failOpen: z.boolean()
});
export type SessionStartResponse = z.infer<typeof SessionStartResponseSchema>;

export const IntentRequestSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  text: z.string(),
  scopeInput: ScopeResolveInputSchema.optional(),
  hostId: z.string().optional(),
  dedupPerSession: z.boolean().default(true)
});
export type IntentRequest = z.infer<typeof IntentRequestSchema>;

export const IntentResponseSchema = z.object({
  steeringSignal: SteeringSignalSchema,
  directives: z.array(InterventionDirectiveSchema),
  elapsedMs: z.number(),
  failOpen: z.boolean()
});
export type IntentResponse = z.infer<typeof IntentResponseSchema>;

export const PreActionRequestSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  actionCategory: ActionCategorySchema,
  hostToolName: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  scopeInput: ScopeResolveInputSchema.optional(),
  hostId: z.string().optional()
});
export type PreActionRequest = z.infer<typeof PreActionRequestSchema>;

export const PreActionResponseSchema = z.object({
  decision: z.enum(["allow", "warn", "block"]),
  guard: PreActionGuardDirectiveSchema.optional(),
  elapsedMs: z.number(),
  failOpen: z.boolean()
});
export type PreActionResponse = z.infer<typeof PreActionResponseSchema>;

export const PostActionRequestSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  actionCategory: ActionCategorySchema,
  hostToolName: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["ok", "error", "timeout", "blocked"]),
  exitCode: z.number().int().optional(),
  httpStatus: z.number().int().optional(),
  outputText: z.string(),
  domOrStateHash: z.string().optional(),
  scopeInput: ScopeResolveInputSchema.optional(),
  hostId: z.string().optional()
});
export type PostActionRequest = z.infer<typeof PostActionRequestSchema>;

export const PostActionResponseSchema = z.object({
  errorSignature: z.string().optional(),
  rescue: PostFailureRescueDirectiveSchema.optional(),
  transform: ObservationTransformDirectiveSchema.optional(),
  elapsedMs: z.number(),
  failOpen: z.boolean()
});
export type PostActionResponse = z.infer<typeof PostActionResponseSchema>;

export const ProxyDecorateRequestSchema = z.object({
  sessionId: z.string().min(1),
  provider: z.enum(["openai", "anthropic", "gemini"]),
  scopeInput: ScopeResolveInputSchema,
  policyHints: PolicyHintsSchema.optional(),
  backboneModel: z.string().optional(),
  historicalFingerprints: z.array(z.string()).default([]),
  latestUserText: z.string().optional(),
  latestToolResults: z
    .array(
      z.object({
        fingerprint: z.string(),
        actionCategory: ActionCategorySchema,
        hostToolName: z.string(),
        status: z.enum(["ok", "error", "timeout", "blocked"]),
        outputText: z.string()
      })
    )
    .default([])
});
export type ProxyDecorateRequest = z.infer<typeof ProxyDecorateRequestSchema>;

export const ProxyDecorateResponseSchema = z.object({
  sessionId: z.string(),
  episodeId: z.string(),
  l0Locked: z.string().optional(),
  ledgerReplays: z.record(z.string(), z.string()).default({}),
  l1Context: z.string().optional(),
  toolDecorations: z
    .record(
      z.string(),
      z.object({
        rescue: PostFailureRescueDirectiveSchema.optional(),
        transform: ObservationTransformDirectiveSchema.optional()
      })
    )
    .default({}),
  elapsedMs: z.number(),
  failOpen: z.boolean()
});
export type ProxyDecorateResponse = z.infer<typeof ProxyDecorateResponseSchema>;

export const ProxyLedgerRequestSchema = z.object({
  sessionId: z.string().min(1),
  entries: z.array(
    z.object({
      fingerprint: z.string().min(1),
      decoratedJson: z.string()
    })
  )
});
export type ProxyLedgerRequest = z.infer<typeof ProxyLedgerRequestSchema>;

export const CompactRequestSchema = z.object({
  sessionId: z.string().min(1)
});
export type CompactRequest = z.infer<typeof CompactRequestSchema>;

export const CompactResponseSchema = z.object({
  ok: z.boolean(),
  l0AnchorText: z.string(),
  clearedL1DedupCount: z.number().int().nonnegative()
});
export type CompactResponse = z.infer<typeof CompactResponseSchema>;

export const EventsIngestRequestSchema = z.object({
  projectId: z.string().optional(),
  sessionId: z.string().min(1),
  hostId: z.string().optional(),
  scopeInput: ScopeResolveInputSchema.optional(),
  events: z.array(CanonicalEventSchema)
});
export type EventsIngestRequest = z.infer<typeof EventsIngestRequestSchema>;

export const EpisodeCloseRequestSchema = z.object({
  sessionId: z.string().min(1),
  episodeId: z.string().optional()
});
export type EpisodeCloseRequest = z.infer<typeof EpisodeCloseRequestSchema>;

export const EpisodeCloseResponseSchema = z.object({
  episodeId: z.string(),
  frictionScore: z.number().int().min(0).max(100),
  queued: z.boolean(),
  reflectionState: z.string()
});
export type EpisodeCloseResponse = z.infer<typeof EpisodeCloseResponseSchema>;

export const StatsResponseSchema = z.object({
  totalSessions: z.number().int().nonnegative(),
  repeatPitfallBlocks: z.number().int().nonnegative(),
  rescuesDelivered: z.number().int().nonnegative(),
  crossAgentTransfers: z.number().int().nonnegative(),
  tokensSaved: z.number().int().nonnegative(),
  cloudSpendUsd: z.number().nonnegative(),
  netTokenRoi: z.number().nonnegative(),
  dailySpendUsd: z.number().nonnegative(),
  monthlySpendUsd: z.number().nonnegative(),
  dailyCapUsd: z.number().nonnegative(),
  monthlyCapUsd: z.number().nonnegative(),
  assetsByStatus: z.record(AssetStatusSchema, z.number().int().nonnegative())
});
export type StatsResponse = z.infer<typeof StatsResponseSchema>;

export const StatusResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  pid: z.number().int(),
  uptimeMs: z.number().nonnegative(),
  paused: z.boolean(),
  queuePending: z.number().int().nonnegative(),
  budget: z.object({
    todayUsd: z.number().nonnegative(),
    monthUsd: z.number().nonnegative(),
    dailyCap: z.number().nonnegative(),
    monthlyCap: z.number().nonnegative(),
    circuitOpen: z.boolean()
  }),
  projectCount: z.number().int().nonnegative(),
  assetCount: z.number().int().nonnegative()
});
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

export const ScriptedToolExecuteRequestSchema = z.object({
  sessionId: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({})
});
export type ScriptedToolExecuteRequest = z.infer<typeof ScriptedToolExecuteRequestSchema>;

export const ScriptedToolExecuteResponseSchema = z.object({
  ok: z.boolean(),
  output: z.string(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative()
});
export type ScriptedToolExecuteResponse = z.infer<typeof ScriptedToolExecuteResponseSchema>;
