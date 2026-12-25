export interface ModelPriceSchedule {
  readonly uncachedInputPer1M: number;
  readonly cachedInputPer1M: number;
  readonly outputPer1M: number;
}

const DEFAULT_MODEL_PRICING: ReadonlyArray<{
  readonly match: RegExp;
  readonly rates: ModelPriceSchedule;
}> = [
  {
    match: /deepseek/i,
    rates: {
      uncachedInputPer1M: 0.27,
      cachedInputPer1M: 0.07,
      outputPer1M: 1.1
    }
  },
  {
    match: /haiku/i,
    rates: {
      uncachedInputPer1M: 1.0,
      cachedInputPer1M: 0.1,
      outputPer1M: 5.0
    }
  },
  {
    match: /sonnet/i,
    rates: {
      uncachedInputPer1M: 3.0,
      cachedInputPer1M: 0.3,
      outputPer1M: 15.0
    }
  },
  {
    match: /gpt-5|gpt-4o-mini|luna/i,
    rates: {
      uncachedInputPer1M: 0.25,
      cachedInputPer1M: 0.05,
      outputPer1M: 1.25
    }
  }
];

const FALLBACK_PRICE: ModelPriceSchedule = {
  uncachedInputPer1M: 0.5,
  cachedInputPer1M: 0.1,
  outputPer1M: 2.0
};

export function resolveModelPricing(modelName: string): ModelPriceSchedule {
  for (const entry of DEFAULT_MODEL_PRICING) {
    if (entry.match.test(modelName)) {
      return entry.rates;
    }
  }
  return FALLBACK_PRICE;
}

/**
 * Computes agent inference cost in USD using host-reported `reportedCostUsd` when finite > 0,
 * or estimating cleanly from uncached input, cached input, and output tokens.
 */
export function estimateAgentCostUsd(
  modelName: string,
  usage: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  },
  reportedCostUsd?: number
): number {
  if (typeof reportedCostUsd === "number" && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0) {
    return Number(reportedCostUsd.toFixed(6));
  }
  const rates = resolveModelPricing(modelName);
  const usd =
    (Math.max(0, usage.uncachedInputTokens) / 1_000_000) * rates.uncachedInputPer1M +
    (Math.max(0, usage.cachedInputTokens) / 1_000_000) * rates.cachedInputPer1M +
    (Math.max(0, usage.outputTokens) / 1_000_000) * rates.outputPer1M;
  return Number(usd.toFixed(6));
}
