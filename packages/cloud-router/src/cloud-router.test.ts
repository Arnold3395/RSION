import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  FilterPluginWireSchema,
  GeneWireSchema,
  MetaReviewWireSchema,
  PinPatchWireSchema,
  PlaybookDeltaWireSchema,
  ReflectionPlanWireSchema,
  RubricCriticWireSchema,
  SkillWireSchema,
  type CloudTierConfig
} from "@rsion/uhal";
import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetExceededError,
  CloudRouter,
  InMemoryCostLedger,
  UnredactedSecretError,
  coerceJsonStringifiedContainers,
  sanitizeUrlForLogs
} from "./index.js";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const activeServers: http.Server[] = [];

// WHATWG Fetch / undici rejects certain ephemeral ports (e.g. 4045, 5060-5061, 6000, 6566, 6665-6669, 6679, 6697, 10080)
const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080
]);

async function startMockHttpServer(
  handler: (
    req: CapturedRequest,
    res: http.ServerResponse,
    callIndex: number
  ) => void | Promise<void>
): Promise<{ baseUrl: string; captured: CapturedRequest[] }> {
  const captured: CapturedRequest[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed: CapturedRequest = {
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        };
        const idx = captured.length;
        captured.push(parsed);
        void Promise.resolve(handler(parsed, res, idx));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    if (FETCH_BLOCKED_PORTS.has(addr.port)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }
    activeServers.push(server);
    return { baseUrl: `http://127.0.0.1:${addr.port}`, captured };
  }
  throw new Error("Could not bind a fetch-safe ephemeral port");
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

const SAMPLE_GENE_WIRE = {
  slug: "pnpm-build-first",
  nicheDomainTag: "build_test",
  title: "Run tsc -b before vitest",
  summary: "Compile composite workspace packages before executing vitest.",
  triggerCategories: ["shell"],
  triggerKeywords: ["vitest", "ERR_MODULE_NOT_FOUND"],
  commandOrActionPatterns: ["vitest"],
  errorSignatures: ["shell:1234567890abcdef"],
  symptom: "ERR_MODULE_NOT_FOUND when running vitest",
  rootCause: "dist/ files were not compiled yet",
  deadEnds: ["reinstalling node_modules"],
  actionMode: "advise",
  rule: "Run pnpm build before pnpm test",
  verifiedFix: "Run `pnpm exec tsc -b && pnpm test`",
  suggestedCommand: "pnpm exec tsc -b && pnpm test",
  expectedSignal: "vitest exits 0",
  scopePathPatterns: [],
  isHostOverlayOnly: false,
  hostOverlayGuardrails: [],
  confidence: 0.92
};

function makeMockTier(overrides: Partial<CloudTierConfig> = {}): CloudTierConfig {
  return {
    provider: "mock",
    model: "mock-tier-model",
    apiKeyEnv: "",
    baseUrl: "",
    maxInputTokens: 8000,
    maxOutputTokens: 2048,
    pricePer1MInputUsd: 0.15,
    pricePer1MOutputUsd: 0.6,
    ...overrides
  };
}

describe("@rsion/cloud-router wire-level HTTP providers", () => {
  it("OpenAI: sends strict json_schema wire request, Bearer auth, and parses cached usage", async () => {
    const { baseUrl, captured } = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(SAMPLE_GENE_WIRE) } }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 400 }
          }
        })
      );
    });

    const router = new CloudRouter({
      tier1: makeMockTier({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "TEST_OPENAI_KEY",
        baseUrl: `${baseUrl}/v1`,
        pricePer1MInputUsd: 1.0,
        pricePer1MOutputUsd: 2.0
      }),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      apiKeyResolver: () => "sk-test-openai-key"
    });

    const res = await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "git:github.com/org/repo",
      episodeId: "ep-1",
      systemPrompt: "Distill strategy gene.",
      userPrompt: "Error recovery trace",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });

    expect(res.data.slug).toBe("pnpm-build-first");
    expect(res.usage.inputTokens).toBe(1000);
    expect(res.usage.cachedInputTokens).toBe(400);
    expect(res.usage.outputTokens).toBe(200);
    // (600 + 400*0.5)*1/1e6 + 200*2/1e6 = 0.0008 + 0.0004 = 0.0012
    expect(res.usage.costUsd).toBeCloseTo(0.0012, 6);

    expect(captured).toHaveLength(1);
    const sent = captured[0]!;
    expect(sent.url).toBe("/v1/chat/completions");
    expect(sent.headers["authorization"]).toBe("Bearer sk-test-openai-key");
    const rf = sent.body["response_format"] as {
      type: string;
      json_schema: { strict: boolean; name: string; schema: Record<string, unknown> };
    };
    expect(rf.type).toBe("json_schema");
    expect(rf.json_schema.strict).toBe(true);
    expect(rf.json_schema.name).toBe("rsion_distill_gene");
    expect(rf.json_schema.schema["additionalProperties"]).toBe(false);
  });

  it("Anthropic: hits /v1/messages (no double /v1/v1), sends x-api-key + tool_choice, parses tool_use", async () => {
    const { baseUrl, captured } = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          content: [{ type: "tool_use", name: "rsion_distill_gene", input: SAMPLE_GENE_WIRE }],
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 300,
            output_tokens: 150
          }
        })
      );
    });

    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        apiKeyEnv: "TEST_ANTHROPIC_KEY",
        // Intentionally supply trailing /v1 to verify defensive dedup
        baseUrl: `${baseUrl}/v1`,
        pricePer1MInputUsd: 3.0,
        pricePer1MOutputUsd: 15.0
      }),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      apiKeyResolver: () => "sk-ant-test-key"
    });

    const res = await router.invokeStructured({
      tier: "tier2",
      operation: "distill_gene",
      projectId: "git:github.com/org/repo",
      systemPrompt: "Distill gene.",
      userPrompt: "Trace",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });

    expect(res.data.slug).toBe("pnpm-build-first");
    expect(res.usage.inputTokens).toBe(800);
    expect(res.usage.cachedInputTokens).toBe(300);
    expect(res.usage.outputTokens).toBe(150);

    expect(captured).toHaveLength(1);
    const sent = captured[0]!;
    expect(sent.url).toBe("/v1/messages");
    expect(sent.headers["x-api-key"]).toBe("sk-ant-test-key");
    expect(sent.headers["anthropic-version"]).toBe("2023-06-01");
    expect(sent.body["tool_choice"]).toEqual({ type: "tool", name: "rsion_distill_gene" });
  });

  it("Gemini: authenticates via x-goog-api-key header (never ?key=), sends responseJsonSchema", async () => {
    const { baseUrl, captured } = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(SAMPLE_GENE_WIRE) }]
              }
            }
          ],
          usageMetadata: {
            promptTokenCount: 900,
            cachedContentTokenCount: 200,
            candidatesTokenCount: 120
          }
        })
      );
    });

    const router = new CloudRouter({
      tier1: makeMockTier({
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKeyEnv: "TEST_GEMINI_KEY",
        baseUrl
      }),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      apiKeyResolver: () => "AIza-test-gemini-key"
    });

    const res = await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "git:github.com/org/repo",
      systemPrompt: "Distill gene.",
      userPrompt: "Trace",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });

    expect(res.data.slug).toBe("pnpm-build-first");
    expect(res.usage.inputTokens).toBe(900);
    expect(res.usage.cachedInputTokens).toBe(200);
    expect(res.usage.outputTokens).toBe(120);

    expect(captured).toHaveLength(1);
    const sent = captured[0]!;
    expect(sent.url).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
    expect(sent.url).not.toContain("key=");
    expect(sent.headers["x-goog-api-key"]).toBe("AIza-test-gemini-key");
    const genCfg = sent.body["generationConfig"] as Record<string, unknown>;
    expect(genCfg["responseMimeType"]).toBe("application/json");
    expect(genCfg["responseJsonSchema"]).toBeDefined();
  });

  it("retries 429 (honoring Retry-After) and 500 errors, and repairs invalid schema once", async () => {
    const { baseUrl, captured } = await startMockHttpServer((_req, res, idx) => {
      if (idx === 0) {
        res.writeHead(429, { "retry-after": "0", "content-type": "text/plain" });
        res.end("rate limited");
        return;
      }
      if (idx === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("upstream unavailable");
        return;
      }
      if (idx === 2) {
        // First valid HTTP response, but invalid schema -> triggers 1 repair retry
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ broken: true }) } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 }
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(SAMPLE_GENE_WIRE) } }],
          usage: { prompt_tokens: 120, completion_tokens: 80 }
        })
      );
    });

    const ledger = new InMemoryCostLedger();
    const router = new CloudRouter({
      tier1: makeMockTier({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "TEST_OPENAI_KEY",
        baseUrl: `${baseUrl}/v1`
      }),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      budgetProvider: ledger,
      costLedgerSink: ledger,
      apiKeyResolver: () => "sk-test-retry",
      maxRetries: 2,
      baseRetryDelayMs: 5
    });

    const res = await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "proj-1",
      systemPrompt: "sys",
      userPrompt: "usr",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });

    expect(captured).toHaveLength(4);
    expect(res.data.slug).toBe("pnpm-build-first");
    // Combined usage across malformed attempt + repair attempt
    expect(res.usage.inputTokens).toBe(220);
    expect(res.usage.outputTokens).toBe(100);
    expect(ledger.getRecords()).toHaveLength(2);
  });

  it("sanitizes query keys from URLs for safe logging and handles provider timeouts cleanly", async () => {
    const clean = sanitizeUrlForLogs(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=AIzaSuperSecret&alt=sse"
    );
    expect(clean).not.toContain("AIzaSuperSecret");
    expect(clean).toContain("alt=sse");

    const { baseUrl } = await startMockHttpServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("{}");
        }
      }, 250);
    });

    const router = new CloudRouter({
      tier1: makeMockTier({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "TEST_OPENAI_KEY",
        baseUrl: `${baseUrl}/v1`
      }),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      apiKeyResolver: () => "sk-timeout-test",
      maxRetries: 0
    });

    const outcome = await router.tryInvokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "proj-timeout",
      systemPrompt: "sys",
      userPrompt: "usr",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene",
      timeoutMs: 40
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe("provider_error");
      expect(outcome.error.message).not.toContain("sk-timeout-test");
    }
    const status = await router.getBudgetStatus();
    expect(status.reservedDailyUsd).toBe(0);
  });
});

describe("@rsion/cloud-router MockCloudProvider, redaction, and race-free budget breaker", () => {
  it("synthesizes schema-valid outputs for all 8 cloud operations via MockCloudProvider", async () => {
    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0
    });

    const prompt = [
      "<action_category>shell</action_category>",
      "<error_signature>shell:abcd1234abcd1234</error_signature>",
      "<failed_command>vitest run</failed_command>",
      "<verified_fix>Run pnpm build before running tests</verified_fix>",
      "<suggested_command>pnpm build && pnpm test</suggested_command>",
      "<noisy_command>npm run diagnose</noisy_command>",
      "<failing_step>step_execute</failing_step>"
    ].join("\n");

    const ops = [
      { op: "distill_gene" as const, schema: GeneWireSchema },
      { op: "distill_skill" as const, schema: SkillWireSchema },
      { op: "curate_playbook" as const, schema: PlaybookDeltaWireSchema },
      { op: "synthesize_filter" as const, schema: FilterPluginWireSchema },
      { op: "reflect_plan" as const, schema: ReflectionPlanWireSchema },
      { op: "pin_patch" as const, schema: PinPatchWireSchema },
      { op: "rubric_critic" as const, schema: RubricCriticWireSchema },
      { op: "meta_review" as const, schema: MetaReviewWireSchema }
    ];

    for (const { op, schema } of ops) {
      const res = await router.invokeStructured({
        tier: "tier1",
        operation: op,
        projectId: "proj-mock",
        systemPrompt: "System",
        userPrompt: prompt,
        wireSchema: schema,
        schemaName: `rsion_${op}`
      });
      expect(res.data).toBeTruthy();
      expect(res.usage.provider).toBe("mock");
      if (op === "distill_skill") {
        expect((res.data as { scriptedTool: unknown }).scriptedTool).toBeNull();
      }
      if (op === "reflect_plan") {
        const plan = res.data as {
          genes: Array<{ commandOrActionPatterns: string[]; actionMode: string }>;
          playbookEntries: unknown[];
          filterPlugin: unknown;
          skillAction: string;
        };
        expect(plan.genes).toHaveLength(1);
        expect(plan.genes[0]?.commandOrActionPatterns.length).toBeGreaterThan(0);
        expect(plan.genes[0]?.actionMode).toBe("block_recommended");
        expect(plan.playbookEntries).toHaveLength(1);
        expect(plan.filterPlugin).toBeTruthy();
        expect(plan.skillAction).toBe("create");
      }
    }
    expect(router.getMockProvider().invocations).toHaveLength(8);
    expect(router.getMockProvider().hasForcedOutput("distill_gene")).toBe(false);

    // Distinct errors and corrections derive distinct deterministic slugs without colliding
    const planA = await router.invokeStructured({
      tier: "tier1",
      operation: "reflect_plan",
      projectId: "proj-slugs",
      systemPrompt: "sys",
      userPrompt:
        "<action_category>shell</action_category>\n<error_signature>shell:1111111111111111</error_signature>\n<need_gene>true</need_gene>\n<need_playbook>true</need_playbook>\n<need_filter>false</need_filter>\n<need_skill>false</need_skill>",
      wireSchema: ReflectionPlanWireSchema,
      schemaName: "rsion_reflect_plan"
    });
    const planB = await router.invokeStructured({
      tier: "tier1",
      operation: "reflect_plan",
      projectId: "proj-slugs",
      systemPrompt: "sys",
      userPrompt:
        "<action_category>sql</action_category>\n<error_signature>sql:2222222222222222</error_signature>\n<need_gene>true</need_gene>\n<need_playbook>true</need_playbook>\n<need_filter>false</need_filter>\n<need_skill>false</need_skill>",
      wireSchema: ReflectionPlanWireSchema,
      schemaName: "rsion_reflect_plan"
    });
    expect(planA.data.genes[0]?.slug).not.toBe(planB.data.genes[0]?.slug);
    expect(planA.data.playbookEntries[0]?.slug).not.toBe(planB.data.playbookEntries[0]?.slug);
  });

  it("enforces defense-in-depth redaction BEFORE outbound call and blocks surviving secrets", async () => {
    const observedPrompts: string[] = [];
    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 15.0,
      redactionHook: {
        redact: (text) => text.replace(/SECRET_TOKEN_\d+/g, "<REDACTED_SECRET_1>"),
        detectSecrets: (text) => ({
          hasSecrets: text.includes("LEAKED_UNCAUGHT"),
          categories: text.includes("LEAKED_UNCAUGHT") ? ["custom_secret"] : []
        })
      },
      mockOptions: {
        onInvoke: (req) => observedPrompts.push(req.userPrompt)
      }
    });

    // Redacted cleanly before provider sees prompt
    await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "proj-sec",
      systemPrompt: "sys",
      userPrompt: "Failed with SECRET_TOKEN_999 during build",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });
    expect(observedPrompts[0]).not.toContain("SECRET_TOKEN_999");
    expect(observedPrompts[0]).toContain("<REDACTED_SECRET_1>");

    // Surviving secret aborts BEFORE calling provider
    await expect(
      router.invokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId: "proj-sec",
        systemPrompt: "sys",
        userPrompt: "Contains LEAKED_UNCAUGHT value",
        wireSchema: GeneWireSchema,
        schemaName: "rsion_distill_gene"
      })
    ).rejects.toBeInstanceOf(UnredactedSecretError);
    expect(observedPrompts).toHaveLength(1);
  });

  it("prevents concurrent budget cap overruns via race-free in-memory reservation", async () => {
    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier(),
      dailyUsdCap: 0.01,
      monthlyUsdCap: 15.0,
      mockOptions: {
        simulatedCostUsd: 0.006,
        simulatedDelayMs: 40
      }
    });

    // Launch 3 concurrent calls; cap is $0.010 and each call costs $0.006 -> strictly 1 may pass!
    const outcomes = await Promise.all([
      router.tryInvokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId: "proj-race",
        systemPrompt: "sys",
        userPrompt: "call 1",
        wireSchema: GeneWireSchema,
        schemaName: "rsion_distill_gene"
      }),
      router.tryInvokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId: "proj-race",
        systemPrompt: "sys",
        userPrompt: "call 2",
        wireSchema: GeneWireSchema,
        schemaName: "rsion_distill_gene"
      }),
      router.tryInvokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId: "proj-race",
        systemPrompt: "sys",
        userPrompt: "call 3",
        wireSchema: GeneWireSchema,
        schemaName: "rsion_distill_gene"
      })
    ]);

    const passed = outcomes.filter((o) => o.ok);
    const blocked = outcomes.filter((o) => !o.ok && o.reason === "budget_exceeded");
    expect(passed).toHaveLength(1);
    expect(blocked).toHaveLength(2);
    expect(router.getMockProvider().invocations).toHaveLength(1);

    const status = await router.getBudgetStatus();
    expect(status.todayUsd).toBeCloseTo(0.006, 6);
    expect(status.reservedDailyUsd).toBe(0);
    expect(status.reservedMonthlyUsd).toBe(0);

    // Direct invokeStructured also throws typed BudgetExceededError
    await expect(
      router.invokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId: "proj-race",
        systemPrompt: "sys",
        userPrompt: "call 4",
        wireSchema: GeneWireSchema,
        schemaName: "rsion_distill_gene"
      })
    ).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it("enforces monthly USD cap independently of daily cap", async () => {
    const ledger = new InMemoryCostLedger();
    ledger.recordCost({
      tier: "tier2",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      operation: "distill_skill",
      projectId: "proj-m",
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 500,
      costUsd: 0.495,
      ts: Date.now() - 3 * 86_400_000 // 3 days ago: counts toward monthly, NOT today!
    });

    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier(),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 0.5,
      budgetProvider: ledger,
      costLedgerSink: ledger,
      mockOptions: { simulatedCostUsd: 0.01 }
    });

    const outcome = await router.tryInvokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "proj-m",
      systemPrompt: "sys",
      userPrompt: "monthly test",
      wireSchema: GeneWireSchema,
      schemaName: "rsion_distill_gene"
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe("budget_exceeded");
      expect((outcome.error as BudgetExceededError).scope).toBe("monthly");
    }
  });

  it("coerces JSON-stringified containers and literal 'null' on Anthropic tool_use fallback without extra repair calls", async () => {
    const sampleSteps = [
      {
        stepId: "step_build",
        order: 1,
        title: "Build",
        instruction: "Run pnpm build before test",
        expectedCheck: "dist built",
        matchHints: ["pnpm build"],
        required: true
      },
      {
        stepId: "step_verify",
        order: 2,
        title: "Verify",
        instruction: "Run npm run diagnose",
        expectedCheck: "DIAGNOSTICS_OK",
        matchHints: ["diagnose"],
        required: true
      }
    ];

    const coerced = coerceJsonStringifiedContainers({
      name: "Handler Build Flow",
      steps: JSON.stringify(sampleSteps),
      scriptedTool: "null",
      brokenJsonString: "{not-json}"
    }) as Record<string, unknown>;
    expect(Array.isArray(coerced["steps"])).toBe(true);
    expect(coerced["scriptedTool"]).toBeNull();
    expect(coerced["brokenJsonString"]).toBe("{not-json}");

    const { baseUrl, captured } = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          content: [
            {
              type: "tool_use",
              name: "rsion_distill_skill",
              input: {
                name: "Handler Build Flow",
                slug: "handler-build-flow",
                nicheDomainTag: "handlers",
                description: "Build packages and verify diagnostics cleanly",
                whenToUse: JSON.stringify(["When modifying src/handlers"]),
                preconditions: JSON.stringify([]),
                steps: JSON.stringify(sampleSteps),
                antiPatterns: JSON.stringify(["Skipping build"]),
                verificationChecklist: JSON.stringify(["DIAGNOSTICS_OK"]),
                scriptedTool: "null",
                confidence: 0.91
              }
            }
          ],
          usage: { input_tokens: 400, cache_read_input_tokens: 0, output_tokens: 180 }
        })
      );
    });

    const router = new CloudRouter({
      tier1: makeMockTier(),
      tier2: makeMockTier({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        apiKeyEnv: "TEST_ANTHROPIC_KEY",
        baseUrl,
        pricePer1MInputUsd: 1.0,
        pricePer1MOutputUsd: 5.0
      }),
      dailyUsdCap: 1.0,
      monthlyUsdCap: 10.0,
      apiKeyResolver: () => "sk-ant-test-key"
    });

    const res = await router.invokeStructured({
      tier: "tier2",
      operation: "distill_skill",
      projectId: "git:github.com/org/coerce-test",
      systemPrompt: "Distill skill.",
      userPrompt: "Episode trace",
      wireSchema: SkillWireSchema,
      schemaName: "rsion_distill_skill"
    });

    expect(res.data.slug).toBe("handler-build-flow");
    expect(res.data.steps).toHaveLength(2);
    expect(res.data.scriptedTool).toBeNull();
    // Repaired on first attempt via fallback coercion -> zero extra LLM repair calls!
    expect(captured).toHaveLength(1);
  });
});
