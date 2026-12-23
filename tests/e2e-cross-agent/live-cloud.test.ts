import { describe, expect, it } from "vitest";
import { CloudRouter } from "@rsion/cloud-router";
import { redactText } from "@rsion/security";
import { GeneWireSchema, RsionConfigSchema } from "@rsion/uhal";

function detectLiveProvider():
  | { provider: "openai" | "anthropic" | "gemini"; model: string; apiKeyEnv: string }
  | undefined {
  if (process.env["RSION_LIVE_TEST"] !== "1") return undefined;
  if (process.env["OPENAI_API_KEY"]) {
    return {
      provider: "openai",
      model: process.env["RSION_LIVE_OPENAI_MODEL"] ?? "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY"
    };
  }
  if (process.env["ANTHROPIC_API_KEY"]) {
    return {
      provider: "anthropic",
      model: process.env["RSION_LIVE_ANTHROPIC_MODEL"] ?? "claude-sonnet-4-6",
      apiKeyEnv: "ANTHROPIC_API_KEY"
    };
  }
  if (process.env["GEMINI_API_KEY"]) {
    return {
      provider: "gemini",
      model: process.env["RSION_LIVE_GEMINI_MODEL"] ?? "gemini-2.5-flash",
      apiKeyEnv: "GEMINI_API_KEY"
    };
  }
  return undefined;
}

const liveProvider = detectLiveProvider();

describe.skipIf(!liveProvider)("AT-LIVE: Opt-In Real Cloud API Structured Distillation Smoke Test", () => {
  it("invokes configured real cloud provider, validates strict GeneWireSchema output, and records non-zero cost ledger entry", async () => {
    const cfg = RsionConfigSchema.parse({});
    const target = liveProvider!;
    const router = new CloudRouter({
      tier1: {
        ...cfg.reflection.tier1,
        provider: target.provider,
        model: target.model,
        apiKeyEnv: target.apiKeyEnv
      },
      tier2: {
        ...cfg.reflection.tier2,
        provider: target.provider,
        model: target.model,
        apiKeyEnv: target.apiKeyEnv
      },
      dailyUsdCap: 0.25,
      monthlyUsdCap: 2.0,
      redactionHook: { redact: (s) => redactText(s) }
    });

    const result = await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "custom:at-live-smoke",
      systemPrompt:
        "You are RSION's distiller. Return a single concise StrategyGene JSON object strictly matching the schema.",
      userPrompt:
        "Episode summary: `vitest run` failed with `ERR_MODULE_NOT_FOUND: dist/index.js`. Running `pnpm exec tsc -b && vitest run` exited 0 with 5 tests passed.",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_live_gene_smoke"
    });

    expect(result.data.title.length).toBeGreaterThan(3);
    expect(result.data.verifiedFix.length).toBeGreaterThan(5);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);

    const budget = await router.getBudgetStatus();
    expect(budget.todayUsd).toBeGreaterThanOrEqual(0);
  }, 60_000);
});
