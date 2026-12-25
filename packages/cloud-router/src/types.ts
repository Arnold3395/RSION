import type { z } from "zod";
import type { CloudProviderKind, CloudTierConfig } from "@rsion/uhal";

export type ReflectionTier = "tier1" | "tier2";

export type CloudOperation =
  | "distill_gene"
  | "distill_skill"
  | "curate_playbook"
  | "synthesize_filter"
  | "reflect_plan"
  | "pin_patch"
  | "rubric_critic"
  | "meta_review";

export interface StructuredInvokeRequest<TWire extends z.ZodType> {
  tier: ReflectionTier;
  operation: CloudOperation;
  projectId: string;
  episodeId?: string;
  systemPrompt: string;
  userPrompt: string;
  wireSchema: TWire;
  schemaName: string;
  timeoutMs?: number;
}

export interface CloudUsageRecord {
  tier: ReflectionTier;
  provider: CloudProviderKind;
  model: string;
  operation: CloudOperation;
  projectId: string;
  episodeId?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  ts: number;
}

export interface StructuredInvokeResult<T> {
  data: T;
  usage: CloudUsageRecord;
}

export type SafeInvokeOutcome<T> =
  | { ok: true; result: StructuredInvokeResult<T> }
  | {
      ok: false;
      reason: "budget_exceeded" | "unredacted_secret" | "provider_error" | "schema_error";
      error: Error;
    };

export interface SpendSnapshot {
  todayUsd: number;
  monthUsd: number;
}

export interface BudgetSnapshotProvider {
  getSpendSnapshot(): SpendSnapshot | Promise<SpendSnapshot>;
}

export interface CostLedgerSink {
  recordCost(record: CloudUsageRecord): void | Promise<void>;
}

export interface RedactionHook {
  redact(text: string): string;
  detectSecrets?: (text: string) => { hasSecrets: boolean; categories: string[] };
}

export interface RawProviderCallInput {
  tierConfig: CloudTierConfig;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  wireSchema: z.ZodType;
  schemaName: string;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  maxRetries: number;
  baseRetryDelayMs: number;
}

export interface RawProviderCallOutput {
  rawData: unknown;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  overrideCostUsd?: number;
}

export interface MockCloudProviderOptions {
  forceOutput?: Partial<Record<CloudOperation, unknown>>;
  forceConstitutionViolation?: boolean;
  forceSecretLeak?: boolean;
  forceError?: Error | (() => Error);
  simulatedCostUsd?: number;
  simulatedDelayMs?: number;
  onInvoke?: (req: {
    tier: ReflectionTier;
    operation: CloudOperation;
    projectId: string;
    systemPrompt: string;
    userPrompt: string;
    schemaName: string;
  }) => void;
}

export interface CloudRouterOptions {
  tier1: CloudTierConfig;
  tier2: CloudTierConfig;
  dailyUsdCap: number;
  monthlyUsdCap: number;
  budgetProvider?: BudgetSnapshotProvider;
  costLedgerSink?: CostLedgerSink;
  redactionHook?: RedactionHook;
  apiKeyResolver?: (envName: string) => string | undefined;
  mockOptions?: MockCloudProviderOptions;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  defaultTimeoutMs?: number;
}
