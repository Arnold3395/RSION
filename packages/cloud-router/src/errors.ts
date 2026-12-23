import type { CloudProviderKind } from "@rsion/uhal";

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXCEEDED" as const;
  readonly scope: "daily" | "monthly";
  readonly currentUsd: number;
  readonly reservedUsd: number;
  readonly estimatedCallUsd: number;
  readonly capUsd: number;

  constructor(params: {
    scope: "daily" | "monthly";
    currentUsd: number;
    reservedUsd: number;
    estimatedCallUsd: number;
    capUsd: number;
  }) {
    super(
      `RSION ${params.scope} cloud budget cap exceeded: spent=$${params.currentUsd.toFixed(4)} + reserved=$${params.reservedUsd.toFixed(4)} + est=$${params.estimatedCallUsd.toFixed(4)} > cap=$${params.capUsd.toFixed(4)}`
    );
    this.name = "BudgetExceededError";
    this.scope = params.scope;
    this.currentUsd = params.currentUsd;
    this.reservedUsd = params.reservedUsd;
    this.estimatedCallUsd = params.estimatedCallUsd;
    this.capUsd = params.capUsd;
  }
}

export class UnredactedSecretError extends Error {
  readonly code = "UNREDACTED_SECRET" as const;
  readonly categories: string[];

  constructor(categories: string[]) {
    super(`Blocked outbound cloud call: unredacted secret categories detected (${categories.join(", ")})`);
    this.name = "UnredactedSecretError";
    this.categories = categories;
  }
}

export class CloudProviderError extends Error {
  readonly code = "CLOUD_PROVIDER_ERROR" as const;
  readonly provider: CloudProviderKind;
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(params: {
    provider: CloudProviderKind;
    message: string;
    statusCode?: number;
    retryable: boolean;
  }) {
    super(`[${params.provider}] ${params.message}`);
    this.name = "CloudProviderError";
    this.provider = params.provider;
    this.statusCode = params.statusCode;
    this.retryable = params.retryable;
  }
}

export class SchemaValidationError extends Error {
  readonly code = "SCHEMA_VALIDATION_FAILED" as const;
  readonly schemaName: string;
  readonly issues: string[];

  constructor(schemaName: string, issues: string[]) {
    super(`Cloud response failed schema validation for ${schemaName}: ${issues.join("; ")}`);
    this.name = "SchemaValidationError";
    this.schemaName = schemaName;
    this.issues = issues;
  }
}
