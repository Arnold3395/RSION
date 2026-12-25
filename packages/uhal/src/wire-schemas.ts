import { z } from "zod";
import { ActionCategorySchema } from "./protocol.js";
import {
  CanonicalEventSchema,
  InterventionDirectiveSchema,
  PolicyKeySchema,
  ProjectScopeSchema,
  SubstrateCapabilityProfileSchema
} from "./protocol.js";
import { DualLayerAssetSchema } from "./assets.js";

/**
 * OpenAI `response_format.json_schema.strict = true` compatible wire schemas.
 * Rules enforced on every schema here:
 * - Every property is REQUIRED (no `.optional()`, no `.default()`).
 * - Optional semantics use `.nullable()`.
 * - No free-form `z.record(...)` (`additionalProperties` object); use key-value arrays.
 * - Every object uses `.strict()` (`additionalProperties: false`).
 */

export const KeyValuePairWireSchema = z
  .object({
    key: z.string(),
    value: z.string()
  })
  .strict();

export const GeneWireSchema = z
  .object({
    slug: z.string().min(2).max(64),
    nicheDomainTag: z.string().min(2).max(48),
    title: z.string().min(3).max(120),
    summary: z.string().min(10).max(500),
    triggerCategories: z.array(ActionCategorySchema).min(1),
    triggerKeywords: z.array(z.string()),
    commandOrActionPatterns: z.array(z.string()),
    errorSignatures: z.array(z.string()),
    symptom: z.string().max(300),
    rootCause: z.string().max(300),
    deadEnds: z.array(z.string().max(240)),
    actionMode: z.enum(["advise", "block_recommended"]),
    rule: z.string().min(5).max(500),
    verifiedFix: z.string().min(5).max(800),
    suggestedCommand: z.string().max(400).nullable(),
    expectedSignal: z.string().min(3).max(300),
    scopePathPatterns: z.array(z.string()),
    isHostOverlayOnly: z.boolean(),
    hostOverlayGuardrails: z.array(z.string()),
    confidence: z.number().min(0).max(1)
  })
  .strict();
export type GeneWire = z.infer<typeof GeneWireSchema>;

export const SkillStepWireSchema = z
  .object({
    stepId: z.string().regex(/^step_[a-z0-9_]{1,32}$/),
    order: z.number().int().positive(),
    title: z.string().min(2).max(120),
    instruction: z.string().min(5).max(800),
    expectedCheck: z.string().max(300).nullable(),
    matchHints: z.array(z.string()),
    required: z.boolean()
  })
  .strict();

export const ScriptedToolWireSchema = z
  .object({
    toolName: z.string().regex(/^rsion_tool_[a-z0-9_]{2,48}$/),
    description: z.string().min(5).max(512),
    argvTemplate: z.array(z.string()).min(1).max(16),
    timeoutMs: z.number().int().min(100).max(600000)
  })
  .strict();
export type ScriptedToolWire = z.infer<typeof ScriptedToolWireSchema>;

export const SkillWireSchema = z
  .object({
    name: z.string().min(3).max(80),
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/),
    nicheDomainTag: z.string().min(2).max(48),
    description: z.string().min(10).max(400),
    whenToUse: z.array(z.string()).min(1).max(10),
    preconditions: z.array(z.string()),
    steps: z.array(SkillStepWireSchema).min(2).max(20),
    antiPatterns: z.array(z.string()).max(10),
    verificationChecklist: z.array(z.string()).min(1).max(10),
    scriptedTool: ScriptedToolWireSchema.nullable(),
    confidence: z.number().min(0).max(1)
  })
  .strict();
export type SkillWire = z.infer<typeof SkillWireSchema>;

export const PlaybookDeltaWireSchema = z
  .object({
    entries: z.array(
      z
        .object({
          slug: z.string().min(2).max(64),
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
          priority: z.number().int().min(1).max(100),
          supersedesAssetId: z.string().nullable(),
          confidence: z.number().min(0).max(1)
        })
        .strict()
    )
  })
  .strict();
export type PlaybookDeltaWire = z.infer<typeof PlaybookDeltaWireSchema>;

export const FilterOperationWireSchema = z
  .object({
    op: z.enum([
      "strip_ansi",
      "dedupe_consecutive_lines",
      "drop_lines_matching",
      "keep_lines_matching",
      "keep_head_tail_lines",
      "json_pick_fields",
      "truncate_max_tokens"
    ]),
    pattern: z.string().max(200).nullable(),
    maxRepeat: z.number().int().min(1).max(10).nullable(),
    contextLines: z.number().int().min(0).max(5).nullable(),
    head: z.number().int().min(5).max(200).nullable(),
    tail: z.number().int().min(5).max(200).nullable(),
    fields: z.array(z.string()).nullable(),
    maxTokens: z.number().int().min(50).max(2000).nullable()
  })
  .strict();

export const FilterPluginWireSchema = z
  .object({
    slug: z.string().min(2).max(64),
    title: z.string().min(3).max(120),
    description: z.string().min(5).max(400),
    targetActionCategories: z.array(ActionCategorySchema).min(1),
    canonicalActionRegex: z.string().max(200).nullable(),
    minOutputTokens: z.number().int().nonnegative().nullable(),
    contentSignatureRegex: z.string().max(200).nullable(),
    filterPipeline: z.array(FilterOperationWireSchema).min(1).max(5),
    confidence: z.number().min(0).max(1)
  })
  .strict();
export type FilterPluginWire = z.infer<typeof FilterPluginWireSchema>;

export const PinPatchWireSchema = z
  .object({
    rationale: z.string().min(5).max(400),
    patches: z
      .array(
        z
          .object({
            stepId: z.string().regex(/^step_[a-z0-9_]{1,32}$/),
            op: z.enum(["replace", "insert_after"]),
            updatedStep: SkillStepWireSchema
          })
          .strict()
      )
      .min(1)
      .max(5),
    confidence: z.number().min(0).max(1)
  })
  .strict();
export type PinPatchWire = z.infer<typeof PinPatchWireSchema>;

export const RubricCriticWireSchema = z
  .object({
    checks: z
      .array(
        z
          .object({
            criterion: z.string().min(5).max(200),
            passed: z.boolean(),
            evidence: z.string().max(300)
          })
          .strict()
      )
      .min(1)
      .max(5),
    overallPass: z.boolean(),
    confidence: z.number().min(0).max(1),
    summary: z.string().max(300)
  })
  .strict();
export type RubricCriticWire = z.infer<typeof RubricCriticWireSchema>;

export const MetaReviewWireSchema = z
  .object({
    component: z.enum(["analyzer", "distiller", "retriever", "verifier", "patcher"]),
    recommendedChanges: z.array(KeyValuePairWireSchema),
    expectedGainSummary: z.string().max(400),
    confidence: z.number().min(0).max(1)
  })
  .strict();
export type MetaReviewWire = z.infer<typeof MetaReviewWireSchema>;

export const ReflectionPlanWireSchema = z
  .object({
    genes: z.array(GeneWireSchema).max(2),
    playbookEntries: PlaybookDeltaWireSchema.shape.entries,
    filterPlugin: FilterPluginWireSchema.nullable(),
    skillAction: z.enum(["none", "create", "update_existing", "pin_patch"]),
    targetSkillSlug: z.string().max(64).nullable(),
    skillRationale: z.string().max(300)
  })
  .strict();
export type ReflectionPlanWire = z.infer<typeof ReflectionPlanWireSchema>;

function normalizeOpenAIStrictNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeOpenAIStrictNode);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "$schema") continue;
    out[k] = normalizeOpenAIStrictNode(v);
  }
  if (out["type"] === "object" && out["properties"] && typeof out["properties"] === "object") {
    out["additionalProperties"] = false;
    out["required"] = Object.keys(out["properties"] as Record<string, unknown>);
  }
  return out;
}

function normalizeGeminiNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeGeminiNode);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "$schema" || k === "additionalProperties") continue;
    out[k] = normalizeGeminiNode(v);
  }
  return out;
}

/** Converts a Zod v4 wire schema into an OpenAI strict-mode JSON Schema. */
export function toOpenAIStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: "draft-2020-12" });
  return normalizeOpenAIStrictNode(raw) as Record<string, unknown>;
}

/** Converts a Zod v4 wire schema into a Gemini `responseJsonSchema`-compatible JSON Schema. */
export function toGeminiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: "draft-2020-12" });
  return normalizeGeminiNode(raw) as Record<string, unknown>;
}

/** Exports JSON Schemas for cross-language consumers (e.g. sdk-py, external tooling). */
export function exportJsonSchemas(): Record<string, Record<string, unknown>> {
  return {
    SubstrateCapabilityProfile: z.toJSONSchema(SubstrateCapabilityProfileSchema) as Record<
      string,
      unknown
    >,
    ProjectScope: z.toJSONSchema(ProjectScopeSchema) as Record<string, unknown>,
    PolicyKey: z.toJSONSchema(PolicyKeySchema) as Record<string, unknown>,
    CanonicalEvent: z.toJSONSchema(CanonicalEventSchema) as Record<string, unknown>,
    InterventionDirective: z.toJSONSchema(InterventionDirectiveSchema) as Record<string, unknown>,
    DualLayerAsset: z.toJSONSchema(DualLayerAssetSchema) as Record<string, unknown>,
    GeneWire: toOpenAIStrictJsonSchema(GeneWireSchema),
    SkillWire: toOpenAIStrictJsonSchema(SkillWireSchema),
    PlaybookDeltaWire: toOpenAIStrictJsonSchema(PlaybookDeltaWireSchema),
    FilterPluginWire: toOpenAIStrictJsonSchema(FilterPluginWireSchema),
    PinPatchWire: toOpenAIStrictJsonSchema(PinPatchWireSchema),
    RubricCriticWire: toOpenAIStrictJsonSchema(RubricCriticWireSchema),
    MetaReviewWire: toOpenAIStrictJsonSchema(MetaReviewWireSchema),
    ScriptedToolWire: toOpenAIStrictJsonSchema(ScriptedToolWireSchema),
    ReflectionPlanWire: toOpenAIStrictJsonSchema(ReflectionPlanWireSchema)
  };
}
