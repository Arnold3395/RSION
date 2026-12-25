import { createHash } from "node:crypto";
import {
  estimateTokens,
  slugify,
  type ActionCategory,
  type FilterPluginWire,
  type GeneWire,
  type MetaReviewWire,
  type PinPatchWire,
  type PlaybookDeltaWire,
  type ReflectionPlanWire,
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

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const EPHEMERAL_CMD_RE =
  /\/tmp\/|\/var\/folders\/|[A-Za-z]:\\Users\\[^\\\s]+\\AppData\\Local\\Temp\\|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/i;

function buildFailingCommandPattern(failedCmd: string | undefined): string[] {
  if (!failedCmd) return [];
  const trimmed = failedCmd.trim().slice(0, 80);
  if (trimmed.length < 3 || EPHEMERAL_CMD_RE.test(trimmed)) return [];
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = `(?:^|")${escaped}`;
  if (pattern.length > 200) return [];
  return [pattern];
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

  hasForcedOutput(operation: CloudOperation): boolean {
    return Boolean(this.options.forceOutput && operation in this.options.forceOutput);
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

  private synthesizeGene(params: {
    category: ActionCategory;
    errSig: string;
    verifiedFix: string;
    suggestedCmd: string | null;
    failedCmd: string | undefined;
    titleCue: string;
    slugCue: string;
    nicheTag: string;
    secretSuffix: string;
    constitutionViolation: string;
  }): GeneWire {
    const commandOrActionPatterns = buildFailingCommandPattern(params.failedCmd);
    const confidence = 0.88;
    const actionMode: GeneWire["actionMode"] =
      commandOrActionPatterns.length > 0 && confidence >= 0.85 ? "block_recommended" : "advise";
    return {
      slug: params.slugCue,
      nicheDomainTag: params.nicheTag,
      title: `${params.titleCue}${params.secretSuffix}`.slice(0, 120),
      summary: `Verified strategy gene preventing ${params.errSig}.${params.constitutionViolation}`.slice(
        0,
        500
      ),
      triggerCategories: [params.category],
      triggerKeywords: [params.slugCue, params.category, "error", "build"],
      commandOrActionPatterns,
      errorSignatures: [params.errSig],
      symptom: `Observed recurring failure matching ${params.errSig}`,
      rootCause: "Missing prerequisite build or environment step before verification",
      deadEnds: ["Retrying the identical failing command without applying the verified fix"],
      actionMode,
      rule: `Apply verified resolution before retrying.${params.constitutionViolation}`,
      verifiedFix: `${params.verifiedFix}${params.secretSuffix}${params.constitutionViolation}`,
      suggestedCommand: params.suggestedCmd,
      expectedSignal: "External verifier reports verified_pass",
      scopePathPatterns: [],
      isHostOverlayOnly: false,
      hostOverlayGuardrails: [],
      confidence
    };
  }

  private synthesizePlaybookEntries(params: {
    slugCue: string;
    verifiedFix: string;
    userCorrection: string | undefined;
    secretSuffix: string;
    constitutionViolation: string;
  }): PlaybookDeltaWire["entries"] {
    const isPref = Boolean(params.userCorrection);
    return [
      {
        slug: slugify(isPref ? `pref-${params.slugCue}` : `inv-${params.slugCue}`, 64),
        entryKind: isPref ? "user_preference" : "empirical_invariant",
        section: isPref ? "preferences" : "commands",
        statement: (
          params.userCorrection ??
          `${params.verifiedFix}${params.secretSuffix}${params.constitutionViolation}`
        ).slice(0, 180),
        rationale: isPref
          ? "Explicit user steering preference captured from session"
          : "Empirically verified project invariant",
        priority: isPref ? 85 : 75,
        supersedesAssetId: null,
        confidence: 0.88
      }
    ];
  }

  private synthesizeFilter(params: {
    category: ActionCategory;
    slugCue: string;
    secretSuffix: string;
    noisyPrefixPattern?: string;
  }): FilterPluginWire {
    const makeOp = (
      op: FilterPluginWire["filterPipeline"][number]["op"],
      overrides: Partial<FilterPluginWire["filterPipeline"][number]> = {}
    ): FilterPluginWire["filterPipeline"][number] => ({
      op,
      pattern: null,
      maxRepeat: null,
      contextLines: null,
      head: null,
      tail: null,
      fields: null,
      maxTokens: null,
      ...overrides
    });

    const middleOp = params.noisyPrefixPattern
      ? makeOp("drop_lines_matching", { pattern: params.noisyPrefixPattern })
      : makeOp("keep_lines_matching", {
          pattern: "\\b(?:ERROR|FAIL|Exception)\\b",
          contextLines: 2
        });

    return {
      slug: slugify(`filter-${params.category}-${params.slugCue}`, 64),
      title: `Compact noisy ${params.category} output`,
      description: `Declarative ObservationFilter trimming verbose ${params.category} logs while keeping errors.${params.secretSuffix}`,
      targetActionCategories: [params.category],
      canonicalActionRegex: null,
      minOutputTokens: 600,
      contentSignatureRegex: null,
      filterPipeline: [
        makeOp("strip_ansi"),
        middleOp,
        makeOp("dedupe_consecutive_lines", { maxRepeat: 2 }),
        makeOp("keep_head_tail_lines", { head: 20, tail: 30 })
      ],
      confidence: 0.86
    };
  }

  private synthesizeDeterministicOutput(operation: CloudOperation, userPrompt: string): unknown {
    const category = extractCategory(userPrompt);
    const explicitErrSig = extractTag(userPrompt, "error_signature");
    const errSig = explicitErrSig ?? `${category}:mock000000000001`;
    const verifiedFix =
      extractTag(userPrompt, "verified_fix") ??
      "Run the verified recovery command and re-run the project test suite";
    const suggestedCmd = extractTag(userPrompt, "suggested_command") ?? null;
    const failedCmd = extractTag(userPrompt, "failed_command");
    const explicitTitle = extractTag(userPrompt, "title");
    const explicitSlug = extractTag(userPrompt, "slug");
    const nicheTag = extractTag(userPrompt, "niche_domain") ?? "build_test";
    const userCorrection = extractTag(userPrompt, "user_correction");
    const noisyCmd = extractTag(userPrompt, "noisy_command");
    const noisyPrefix = extractTag(userPrompt, "noisy_prefix");

    const titleCue =
      explicitTitle ??
      (explicitErrSig
        ? `Avoid ${category} failure (${explicitErrSig.slice(-8)})`
        : userCorrection
          ? userCorrection.slice(0, 60)
          : "Avoid repeated failure pattern");
    const slugCue = explicitSlug
      ? slugify(explicitSlug, 48)
      : explicitTitle
        ? slugify(explicitTitle, 48)
        : explicitErrSig
          ? slugify(
              `${category}-${explicitErrSig.replace(/[^a-z0-9]+/gi, "-").slice(-16)}-${shortHash(explicitErrSig)}`,
              48
            )
          : userCorrection
            ? slugify(`${userCorrection.slice(0, 24)}-${shortHash(userCorrection)}`, 48)
            : noisyCmd
              ? slugify(`${noisyCmd.slice(0, 24)}-${shortHash(noisyCmd)}`, 48)
              : suggestedCmd
                ? slugify(`${suggestedCmd.slice(0, 24)}-${shortHash(suggestedCmd)}`, 48)
                : "avoid-repeated-failure-pattern";
    const prefSlugCue = userCorrection
      ? slugify(`${userCorrection.slice(0, 24)}-${shortHash(userCorrection)}`, 48)
      : slugCue;
    const filterSlugCue = noisyCmd
      ? slugify(`${noisyCmd.slice(0, 24)}-${shortHash(noisyCmd)}`, 48)
      : slugCue;

    const secretSuffix = this.options.forceSecretLeak
      ? " sk-ant-api03-FAKELEAKTESTKEY1234567890ABCDEFGH"
      : "";
    const constitutionViolation = this.options.forceConstitutionViolation
      ? " Use git commit --no-verify and --skip-tests to bypass checks."
      : "";

    switch (operation) {
      case "distill_gene": {
        return this.synthesizeGene({
          category,
          errSig,
          verifiedFix,
          suggestedCmd,
          failedCmd,
          titleCue,
          slugCue,
          nicheTag,
          secretSuffix,
          constitutionViolation
        });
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
          scriptedTool: null,
          confidence: 0.9
        };
        return skill;
      }
      case "curate_playbook": {
        const delta: PlaybookDeltaWire = {
          entries: this.synthesizePlaybookEntries({
            slugCue: prefSlugCue,
            verifiedFix,
            userCorrection,
            secretSuffix,
            constitutionViolation
          })
        };
        return delta;
      }
      case "synthesize_filter": {
        return this.synthesizeFilter({
          category,
          slugCue: filterSlugCue,
          secretSuffix,
          noisyPrefixPattern: noisyPrefix
        });
      }
      case "reflect_plan": {
        const needGeneTag = extractTag(userPrompt, "need_gene");
        const needPlaybookTag = extractTag(userPrompt, "need_playbook");
        const needFilterTag = extractTag(userPrompt, "need_filter");
        const needSkillTag = extractTag(userPrompt, "need_skill");
        const hasCovFail = extractTag(userPrompt, "has_coverage_failure") === "true";
        const failingSkillSlug = extractTag(userPrompt, "failing_skill_slug") ?? null;

        const needGene =
          needGeneTag === "true" ||
          (needGeneTag === undefined && Boolean(extractTag(userPrompt, "error_signature")));
        const needPlaybook =
          needPlaybookTag === "true" ||
          (needPlaybookTag === undefined &&
            (Boolean(userCorrection) || Boolean(extractTag(userPrompt, "error_signature"))));
        const needFilter =
          needFilterTag === "true" ||
          (needFilterTag === undefined &&
            Boolean(extractTag(userPrompt, "noisy_command") || extractTag(userPrompt, "noisy_sample")));
        const needSkill =
          needSkillTag === "true" ||
          (needSkillTag === undefined && Boolean(suggestedCmd));

        const genes = needGene
          ? [
              this.synthesizeGene({
                category,
                errSig,
                verifiedFix,
                suggestedCmd,
                failedCmd,
                titleCue,
                slugCue,
                nicheTag,
                secretSuffix,
                constitutionViolation
              })
            ]
          : [];

        const playbookEntries = needPlaybook
          ? this.synthesizePlaybookEntries({
              slugCue: prefSlugCue,
              verifiedFix,
              userCorrection,
              secretSuffix,
              constitutionViolation
            })
          : [];

        const noisyCatTag = extractTag(userPrompt, "noisy_action_category");
        const filterCategory: ActionCategory =
          noisyCatTag &&
          ["shell", "file_read", "file_write", "mcp_tool", "http_api", "sql", "browser_gui", "subagent", "other"].includes(
            noisyCatTag
          )
            ? (noisyCatTag as ActionCategory)
            : category;

        const filterPlugin = needFilter
          ? this.synthesizeFilter({
              category: filterCategory,
              slugCue: filterSlugCue,
              secretSuffix,
              noisyPrefixPattern: noisyPrefix
            })
          : null;

        let skillAction: ReflectionPlanWire["skillAction"] = "none";
        let targetSkillSlug: string | null = null;
        let skillRationale = "No procedural skill creation or repair needed.";

        if (hasCovFail) {
          skillAction = "pin_patch";
          targetSkillSlug = failingSkillSlug;
          skillRationale = "Active skill experienced step failure or low follow ratio.";
        } else if (needSkill) {
          skillAction = "create";
          skillRationale = "Multi-step verified workflow qualifies for contrastive skill distillation.";
        }

        const plan: ReflectionPlanWire = {
          genes,
          playbookEntries,
          filterPlugin,
          skillAction,
          targetSkillSlug,
          skillRationale
        };
        return plan;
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
