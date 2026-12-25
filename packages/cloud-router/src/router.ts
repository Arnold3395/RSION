import { estimateTokens, type CloudTierConfig } from "@rsion/uhal";
import type { z } from "zod";
import {
  BudgetTracker,
  InMemoryCostLedger,
  computeCallCostUsd,
  estimateMaxCallCostUsd,
  type BudgetStatus
} from "./budget.js";
import {
  BudgetExceededError,
  CloudProviderError,
  SchemaValidationError,
  UnredactedSecretError
} from "./errors.js";
import { callAnthropicStructured } from "./providers/anthropic.js";
import { callGeminiStructured } from "./providers/gemini.js";
import { truncateToTokenCap } from "./providers/http-utils.js";
import { MockCloudProvider } from "./providers/mock.js";
import { callOpenAIStructured } from "./providers/openai.js";
import type {
  CloudRouterOptions,
  CloudUsageRecord,
  RawProviderCallOutput,
  ReflectionTier,
  SafeInvokeOutcome,
  StructuredInvokeRequest,
  StructuredInvokeResult
} from "./types.js";

export function coerceJsonStringifiedContainers(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "null") {
      return null;
    }
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        const inner: unknown = JSON.parse(trimmed);
        if (inner !== null && typeof inner === "object") {
          return coerceJsonStringifiedContainers(inner);
        }
      } catch {
        // Leave malformed JSON-like strings untouched
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => coerceJsonStringifiedContainers(item));
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = coerceJsonStringifiedContainers(v);
      }
      return out;
    }
  }
  return value;
}

export class CloudRouter {
  private readonly tier1: CloudTierConfig;
  private readonly tier2: CloudTierConfig;
  private readonly budgetTracker: BudgetTracker;
  private readonly fallbackLedger?: InMemoryCostLedger;
  private readonly redactionHook?: CloudRouterOptions["redactionHook"];
  private readonly apiKeyResolver: (envName: string) => string | undefined;
  private readonly mockProvider: MockCloudProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly defaultTimeoutMs: number;

  constructor(options: CloudRouterOptions) {
    this.tier1 = options.tier1;
    this.tier2 = options.tier2;

    if (!options.budgetProvider || !options.costLedgerSink) {
      this.fallbackLedger = new InMemoryCostLedger();
    }

    this.budgetTracker = new BudgetTracker({
      dailyUsdCap: options.dailyUsdCap,
      monthlyUsdCap: options.monthlyUsdCap,
      snapshotProvider: options.budgetProvider ?? this.fallbackLedger!,
      costLedgerSink: options.costLedgerSink ?? this.fallbackLedger!
    });

    this.redactionHook = options.redactionHook;
    this.apiKeyResolver =
      options.apiKeyResolver ?? ((envName) => (envName ? process.env[envName] : undefined));
    this.mockProvider = new MockCloudProvider(options.mockOptions);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 300;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 20_000;
  }

  getTierConfig(tier: ReflectionTier): CloudTierConfig {
    return tier === "tier1" ? this.tier1 : this.tier2;
  }

  getMockProvider(): MockCloudProvider {
    return this.mockProvider;
  }

  getInMemoryLedger(): InMemoryCostLedger | undefined {
    return this.fallbackLedger;
  }

  getBudgetStatus(): Promise<BudgetStatus> {
    return this.budgetTracker.getStatus();
  }

  async tryInvokeStructured<TWire extends z.ZodType>(
    req: StructuredInvokeRequest<TWire>
  ): Promise<SafeInvokeOutcome<z.infer<TWire>>> {
    try {
      const result = await this.invokeStructured(req);
      return { ok: true, result };
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        return { ok: false, reason: "budget_exceeded", error: err };
      }
      if (err instanceof UnredactedSecretError) {
        return { ok: false, reason: "unredacted_secret", error: err };
      }
      if (err instanceof SchemaValidationError) {
        return { ok: false, reason: "schema_error", error: err };
      }
      return {
        ok: false,
        reason: "provider_error",
        error: err instanceof Error ? err : new Error(String(err))
      };
    }
  }

  async invokeStructured<TWire extends z.ZodType>(
    req: StructuredInvokeRequest<TWire>
  ): Promise<StructuredInvokeResult<z.infer<TWire>>> {
    const tierConfig = this.getTierConfig(req.tier);

    // 1. Truncate user prompt to tier input cap
    let systemPrompt = req.systemPrompt;
    let userPrompt = truncateToTokenCap(req.userPrompt, tierConfig.maxInputTokens);

    // 2. Mandatory defense-in-depth redaction BEFORE any reservation or outbound HTTP call
    if (this.redactionHook) {
      systemPrompt = this.redactionHook.redact(systemPrompt);
      userPrompt = this.redactionHook.redact(userPrompt);
      if (this.redactionHook.detectSecrets) {
        const check = this.redactionHook.detectSecrets(`${systemPrompt}\n${userPrompt}`);
        if (check.hasSecrets) {
          throw new UnredactedSecretError(check.categories);
        }
      }
    }

    const estInputTokens = estimateTokens(systemPrompt) + estimateTokens(userPrompt);
    const mockSimCost =
      tierConfig.provider === "mock" ? this.mockProvider.getSimulatedCostUsd() : undefined;
    const estCostUsd =
      mockSimCost !== undefined
        ? mockSimCost
        : estimateMaxCallCostUsd(tierConfig, estInputTokens);

    const parseWithContainerFallback = (rawData: unknown) => {
      const direct = req.wireSchema.safeParse(rawData);
      if (direct.success) return direct;
      const coerced = req.wireSchema.safeParse(coerceJsonStringifiedContainers(rawData));
      return coerced.success ? coerced : direct;
    };

    const firstAttempt = await this.executeReservedCall(req, tierConfig, systemPrompt, userPrompt, estCostUsd);
    const parsed = parseWithContainerFallback(firstAttempt.output.rawData);
    if (parsed.success) {
      return { data: parsed.data, usage: firstAttempt.usage };
    }

    // 3. One schema-repair retry if malformed JSON structure returned
    const firstIssues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    const repairUserPrompt = truncateToTokenCap(
      `${userPrompt}\n\n[SCHEMA REPAIR REQUIRED] Your previous JSON response failed strict schema validation (${firstIssues.join("; ")}). Return ONLY valid JSON matching the exact schema.`,
      tierConfig.maxInputTokens
    );

    const repairAttempt = await this.executeReservedCall(
      req,
      tierConfig,
      systemPrompt,
      repairUserPrompt,
      estCostUsd
    );
    const reparsed = parseWithContainerFallback(repairAttempt.output.rawData);
    if (reparsed.success) {
      const combinedUsage: CloudUsageRecord = {
        ...repairAttempt.usage,
        inputTokens: firstAttempt.usage.inputTokens + repairAttempt.usage.inputTokens,
        cachedInputTokens:
          firstAttempt.usage.cachedInputTokens + repairAttempt.usage.cachedInputTokens,
        outputTokens: firstAttempt.usage.outputTokens + repairAttempt.usage.outputTokens,
        costUsd: Number((firstAttempt.usage.costUsd + repairAttempt.usage.costUsd).toFixed(8))
      };
      return { data: reparsed.data, usage: combinedUsage };
    }

    const finalIssues = reparsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new SchemaValidationError(req.schemaName, finalIssues);
  }

  private async executeReservedCall<TWire extends z.ZodType>(
    req: StructuredInvokeRequest<TWire>,
    tierConfig: CloudTierConfig,
    systemPrompt: string,
    userPrompt: string,
    estCostUsd: number
  ): Promise<{ output: RawProviderCallOutput; usage: CloudUsageRecord }> {
    const reservation = await this.budgetTracker.reserve(estCostUsd);
    let recordedUsage: CloudUsageRecord | undefined;

    try {
      const output = await this.dispatchProvider(req, tierConfig, systemPrompt, userPrompt);
      const costUsd =
        output.overrideCostUsd !== undefined
          ? output.overrideCostUsd
          : computeCallCostUsd(
              tierConfig,
              output.inputTokens,
              output.cachedInputTokens,
              output.outputTokens
            );
      recordedUsage = {
        tier: req.tier,
        provider: tierConfig.provider,
        model: tierConfig.model,
        operation: req.operation,
        projectId: req.projectId,
        episodeId: req.episodeId,
        inputTokens: output.inputTokens,
        cachedInputTokens: output.cachedInputTokens,
        outputTokens: output.outputTokens,
        costUsd,
        ts: Date.now()
      };
      return { output, usage: recordedUsage };
    } finally {
      await reservation.release(recordedUsage);
    }
  }

  private async dispatchProvider<TWire extends z.ZodType>(
    req: StructuredInvokeRequest<TWire>,
    tierConfig: CloudTierConfig,
    systemPrompt: string,
    userPrompt: string
  ): Promise<RawProviderCallOutput> {
    if (tierConfig.provider === "mock") {
      return this.mockProvider.invoke({
        tier: req.tier,
        operation: req.operation,
        projectId: req.projectId,
        systemPrompt,
        userPrompt,
        schemaName: req.schemaName
      });
    }

    const apiKey = this.apiKeyResolver(tierConfig.apiKeyEnv);
    if (!apiKey) {
      throw new CloudProviderError({
        provider: tierConfig.provider,
        retryable: false,
        message: `Missing cloud API key in env var '${tierConfig.apiKeyEnv}'`
      });
    }

    const callInput = {
      tierConfig,
      apiKey,
      systemPrompt,
      userPrompt,
      wireSchema: req.wireSchema,
      schemaName: req.schemaName,
      timeoutMs: req.timeoutMs ?? this.defaultTimeoutMs,
      fetchImpl: this.fetchImpl,
      maxRetries: this.maxRetries,
      baseRetryDelayMs: this.baseRetryDelayMs
    };

    switch (tierConfig.provider) {
      case "openai":
        return callOpenAIStructured(callInput);
      case "anthropic":
        return callAnthropicStructured(callInput);
      case "gemini":
        return callGeminiStructured(callInput);
    }
  }
}
