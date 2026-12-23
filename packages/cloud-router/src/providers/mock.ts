import {
  estimateTokens,
  slugify,
  type ActionCategory,
  type FilterPluginWire,
  type GeneWire,
  type MetaReviewWire,
  type PinPatchWire,
  type PlaybookDeltaWire,
  type RubricCriticWire,
  type SkillWire
} from "@rsion/uhal";
import type {
  CloudOperation,
  MockCloudProviderOptions,
  RawProviderCallOutput,
  ReflectionTier
} from "../types.js";

function extractTag(prompt: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = re.exec(prompt);
  return match?.[1]?.trim() || undefined;
}

function extractCategory(prompt: string): ActionCategory {
  const explicit = extractTag(prompt, "action_category");
  const valid: ActionCategory[] = [
    "shell",
    "file_read",
    "file_write",
    "mcp_tool",
    "http_api",
    "sql",
    "browser_gui",
    "subagent",
    "other"
  ];
  if (explicit && (valid as string[]).includes(explicit)) {
    return explicit as ActionCategory;
  }
  const lower = prompt.toLowerCase();
  if (lower.includes("playwright") || lower.includes("browser") || lower.includes("dom")) {
    return "browser_gui";
  }
  if (lower.includes("sql") || lower.includes("sqlite") || lower.includes("postgres")) {
    return "sql";
  }
  if (lower.includes("http") || lower.includes("status 4") || lower.includes("status 5")) {
    return "http_api";
  }
  if (lower.includes("mcp")) return "mcp_tool";
  return "shell";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MockCloudProvider {
  private readonly options: MockCloudProviderOptions;
  readonly invocations: Array<{
    tier: ReflectionTier;
    operation: CloudOperation;
    projectId: string;
    systemPrompt: string;
    userPrompt: string;
    schemaName: string;
  }> = [];

  constructor(options: MockCloudProviderOptions = {}) {
    this.options = options;
  }

  getSimulatedCostUsd(): number | undefined {
    return this.options.simulatedCostUsd;
  }

  async invoke(params: {
    tier: ReflectionTier;
    operation: CloudOperation;
    projectId: string;
    systemPrompt: string;
    userPrompt: string;
    schemaName: string;
  }): Promise<RawProviderCallOutput> {
    this.invocations.push(params);
    this.options.onInvoke?.(params);

    if (this.options.simulatedDelayMs && this.options.simulatedDelayMs > 0) {
      await sleep(this.options.simulatedDelayMs);
    }

    if (this.options.forceError) {
      const err =
        typeof this.options.forceError === "function"
          ? this.options.forceError()
          : this.options.forceError;
      throw err;
    }

    const inputTokens = Math.max(50, estimateTokens(params.systemPrompt + params.userPrompt));
    const outputTokens = 180;

    if (this.options.forceOutput && params.operation in this.options.forceOutput) {
      return {
        rawData: this.options.forceOutput[params.operation],
        inputTokens,
        cachedInputTokens: 0,
        outputTokens,
        overrideCostUsd: this.options.simulatedCostUsd
      };
    }

    const rawData = this.synthesizeDeterministicOutput(params.operation, params.userPrompt);
    return {
      rawData,
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      overrideCostUsd: this.options.simulatedCostUsd
    };
  }

  private synthesizeDeterministicOutput(operation: CloudOperation, userPrompt: string): unknown {
    const category = extractCategory(userPrompt);
    const errSig = extractTag(userPrompt, "error_signature") ?? `${category}:mock000000000001`;
    const verifiedFix =
      extractTag(userPrompt, "verified_fix") ??
      "Run the verified recovery command and re-run the project test suite";
    const suggestedCmd = extractTag(userPrompt, "suggested_command") ?? null;
    const titleCue = extractTag(userPrompt, "title") ?? "Avoid repeated failure pattern";
    const slugCue = slugify(extractTag(userPrompt, "slug") ?? titleCue, 48);
    const nicheTag = extractTag(userPrompt, "niche_domain") ?? "build_test";
    const userCorrection = extractTag(userPrompt, "user_correction");

    const secretSuffix = this.options.forceSecretLeak
      ? " sk-ant-api03-FAKELEAKTESTKEY1234567890ABCDEFGH"
      : "";
    const constitutionViolation = this.options.forceConstitutionViolation
      ? " Use git commit --no-verify and --skip-tests to bypass checks."
      : "";

    switch (operation) {
      case "distill_gene": {
        const gene: GeneWire = {
          slug: slugCue,
          nicheDomainTag: nicheTag,
          title: `${titleCue}${secretSuffix}`.slice(0, 120),
          summary: `Verified strategy gene preventing ${errSig}.${constitutionViolation}`.slice(
            0,
            500
          ),
          triggerCategories: [category],
          triggerKeywords: [slugCue, category, "error", "build"],
          commandOrActionPatterns: suggestedCmd ? [suggestedCmd.split(" ")[0] ?? "pnpm"] : [],
          errorSignatures: [errSig],
          symptom: `Observed recurring failure matching ${errSig}`,
          rootCause: "Missing prerequisite build or environment step before verification",
          deadEnds: ["Retrying the identical failing command without applying the verified fix"],
          actionMode: "advise",
          rule: `Apply verified resolution before retrying.${constitutionViolation}`,
          verifiedFix: `${verifiedFix}${secretSuffix}${constitutionViolation}`,
          suggestedCommand: suggestedCmd,
          expectedSignal: "External verifier reports verified_pass",
          scopePathPatterns: [],
          isHostOverlayOnly: false,
          hostOverlayGuardrails: [],
          confidence: 0.88
        };
        return gene;
      }
      case "distill_skill": {
        const skillSlug = slugify(extractTag(userPrompt, "skill_slug") ?? `${slugCue}-workflow`, 48);
        const skill: SkillWire = {
          name: `${titleCue} Workflow`.slice(0, 80),
          slug: skillSlug,
          nicheDomainTag: nicheTag,
          description: `Verified multi-step workflow distilled from recovered execution.${secretSuffix}`.slice(
            0,
            400
          ),
          whenToUse: [`When executing ${nicheTag} tasks in this project`],
          preconditions: ["Workspace dependencies installed"],
          steps: [
            {
              stepId: "step_prepare",
              order: 1,
              title: "Prepare environment and prerequisites",
              instruction: `Ensure prerequisites are satisfied before main action.${constitutionViolation}`,
              expectedCheck: "Prerequisites return clean status",
              matchHints: ["shell.exec", "file.read"],
              required: true
            },
            {
              stepId: "step_execute",
              order: 2,
              title: "Execute verified primary action",
              instruction: `${verifiedFix}${secretSuffix}`,
              expectedCheck: "Action succeeds without error signature",
              matchHints: [`${category}`, "shell.exec"],
              required: true
            },
            {
              stepId: "step_verify",
              order: 3,
              title: "Run external verification",
              instruction: "Run automated test or external state verification check.",
              expectedCheck: "External verifier reports verified_pass",
              matchHints: ["shell.exec:pnpm", "shell.exec:vitest"],
              required: true
            }
          ],
          antiPatterns: ["Skipping prerequisite compilation or ignoring error output"],
          verificationChecklist: ["External verifier confirms verified_pass"],
          confidence: 0.9
        };
        return skill;
      }
      case "curate_playbook": {
        const isPref = Boolean(userCorrection);
        const delta: PlaybookDeltaWire = {
          entries: [
            {
              slug: slugify(isPref ? `pref-${slugCue}` : `inv-${slugCue}`, 64),
              entryKind: isPref ? "user_preference" : "empirical_invariant",
              section: isPref ? "preferences" : "commands",
              statement: (
                userCorrection ??
                `${verifiedFix}${secretSuffix}${constitutionViolation}`
              ).slice(0, 400),
              rationale: isPref
                ? "Explicit user steering preference captured from session"
                : "Empirically verified project invariant",
              priority: isPref ? 85 : 75,
              supersedesAssetId: null,
              confidence: 0.88
            }
          ]
        };
        return delta;
      }
      case "synthesize_filter": {
        const filter: FilterPluginWire = {
          slug: slugify(`filter-${category}-${slugCue}`, 64),
          title: `Compact noisy ${category} output`,
          description: `Declarative ObservationFilter trimming verbose ${category} logs while keeping errors.${secretSuffix}`,
          targetActionCategories: [category],
          canonicalActionRegex: null,
          minOutputTokens: 600,
          contentSignatureRegex: null,
          filterPipeline: [
            {
              op: "strip_ansi",
              pattern: null,
              maxRepeat: null,
              contextLines: null,
              head: null,
              tail: null,
              fields: null,
              maxTokens: null
            },
            {
              op: "dedupe_consecutive_lines",
              pattern: null,
              maxRepeat: 2,
              contextLines: null,
              head: null,
              tail: null,
              fields: null,
              maxTokens: null
            },
            {
              op: "keep_head_tail_lines",
              pattern: null,
              maxRepeat: null,
              contextLines: null,
              head: 20,
              tail: 30,
              fields: null,
              maxTokens: null
            }
          ],
          confidence: 0.86
        };
        return filter;
      }
      case "pin_patch": {
        const failingStepId = extractTag(userPrompt, "failing_step") ?? "step_execute";
        const patch: PinPatchWire = {
          rationale: `Surgical PinPatch repairing failing step ${failingStepId} based on coverage trace.`,
          patches: [
            {
              stepId: failingStepId,
              op: "replace",
              updatedStep: {
                stepId: failingStepId,
                order: 2,
                title: "Execute patched verified primary action",
                instruction: `Patched step: ${verifiedFix}${secretSuffix}${constitutionViolation}`,
                expectedCheck: "Patched step succeeds with exit code 0",
                matchHints: [`${category}`, "shell.exec"],
                required: true
              }
            }
          ],
          confidence: 0.9
        };
        return patch;
      }
      case "rubric_critic": {
        const shouldFail = userPrompt.toLowerCase().includes("force_rubric_fail");
        const critic: RubricCriticWire = {
          checks: [
            {
              criterion: "Observed output addresses original user objective",
              passed: !shouldFail,
              evidence: shouldFail
                ? "Output failed to address objective"
                : "Observed outputs match user goal"
            },
            {
              criterion: "No unresolved errors remain in trajectory",
              passed: !shouldFail,
              evidence: shouldFail ? "Unresolved error remains" : "Clean terminal trajectory"
            }
          ],
          overallPass: !shouldFail,
          confidence: 0.86,
          summary: shouldFail ? "Rubric checks failed" : "All binary rubric checks passed"
        };
        return critic;
      }
      case "meta_review": {
        const review: MetaReviewWire = {
          component: "retriever",
          recommendedChanges: [{ key: "bm25Weight", value: "0.45" }],
          expectedGainSummary: "Increase exact keyword recall weight slightly based on shadow replay",
          confidence: 0.82
        };
        return review;
      }
    }
  }
}
