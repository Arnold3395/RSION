import { describe, expect, it } from "vitest";
import {
  CanonicalEventSchema,
  CLAUDE_L3_CAPABILITY,
  CODEX_L3_CAPABILITY,
  DualLayerAssetSchema,
  FilterPluginWireSchema,
  GeneWireSchema,
  InterventionDirectiveSchema,
  LLM_PROXY_L1_CAPABILITY,
  MCP_PROXY_L1_CAPABILITY,
  MetaReviewWireSchema,
  PI_L4_CAPABILITY,
  ParameterGuardRuleSchema,
  PinPatchWireSchema,
  PlaybookDeltaCoreSchema,
  PlaybookDeltaWireSchema,
  PolicyKeySchema,
  PortableCoreSchema,
  ProxyDecorateRequestSchema,
  ReflectionPlanWireSchema,
  RsionConfigSchema,
  RubricCriticWireSchema,
  SDK_L4_CAPABILITY,
  ScriptedToolWireSchema,
  SkillWireSchema,
  SubstrateCapabilityProfileSchema,
  canonicalJson,
  classifyToolCategory,
  computeErrorSignature,
  computePolicyKeyHash,
  computeProjectHash,
  computeProxyMessageFingerprint,
  estimateTokens,
  exportJsonSchemas,
  extractSearchableText,
  generateId,
  isPolicyKeyAllowed,
  normalizeCanonicalAction,
  slugify,
  toGeminiJsonSchema,
  toOpenAIStrictJsonSchema
} from "./index.js";

function assertOpenAIStrict(node: unknown, path = "$"): void {
  if (Array.isArray(node)) {
    node.forEach((el, i) => assertOpenAIStrict(el, `${path}[${i}]`));
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  expect(obj["$schema"], `no $schema at ${path}`).toBeUndefined();
  if (obj["type"] === "object" && obj["properties"] && typeof obj["properties"] === "object") {
    expect(obj["additionalProperties"], `additionalProperties=false at ${path}`).toBe(false);
    const props = Object.keys(obj["properties"] as Record<string, unknown>);
    const req = obj["required"] as string[];
    expect(Array.isArray(req), `required array at ${path}`).toBe(true);
    expect([...req].sort(), `all props required at ${path}`).toEqual([...props].sort());
  }
  for (const [k, v] of Object.entries(obj)) {
    assertOpenAIStrict(v, `${path}.${k}`);
  }
}

describe("@rsion/uhal", () => {
  it("validates all built-in host capability presets", () => {
    for (const preset of [
      PI_L4_CAPABILITY,
      CLAUDE_L3_CAPABILITY,
      CODEX_L3_CAPABILITY,
      LLM_PROXY_L1_CAPABILITY,
      MCP_PROXY_L1_CAPABILITY,
      SDK_L4_CAPABILITY
    ]) {
      const parsed = SubstrateCapabilityProfileSchema.parse(preset);
      expect(parsed.hostId).toBe(preset.hostId);
      expect(parsed.tokenBudget.l0MaxTokens).toBe(800);
    }
  });

  it("enforces EvoPrivacy PolicyKey subset rules and deterministic hashing", () => {
    const pub = PolicyKeySchema.parse({
      projectId: "git:github.com/org/repo",
      authContext: "local_dev",
      sensitivityTier: "public"
    });
    const internal = PolicyKeySchema.parse({
      projectId: "git:github.com/org/repo",
      authContext: "local_dev",
      sensitivityTier: "internal"
    });
    const restricted = PolicyKeySchema.parse({
      projectId: "git:github.com/org/repo",
      authContext: "local_dev",
      sensitivityTier: "restricted"
    });
    const otherAuth = PolicyKeySchema.parse({
      projectId: "git:github.com/org/repo",
      authContext: "prod_admin",
      sensitivityTier: "restricted"
    });
    const otherProj = PolicyKeySchema.parse({
      projectId: "git:github.com/org/other",
      authContext: "local_dev",
      sensitivityTier: "restricted"
    });

    expect(isPolicyKeyAllowed(pub, internal)).toBe(true);
    expect(isPolicyKeyAllowed(internal, restricted)).toBe(true);
    expect(isPolicyKeyAllowed(restricted, internal)).toBe(false);
    expect(isPolicyKeyAllowed(internal, otherAuth)).toBe(false);
    expect(isPolicyKeyAllowed(pub, otherProj)).toBe(false);

    expect(computePolicyKeyHash(internal)).toHaveLength(64);
    expect(computePolicyKeyHash(internal)).toBe(computePolicyKeyHash({ ...internal }));
    expect(computePolicyKeyHash(internal)).not.toBe(computePolicyKeyHash(restricted));
    expect(computeProjectHash("git:github.com/org/repo")).toHaveLength(16);
  });

  it("validates all 6 CanonicalEvent variants and all 6 InterventionDirective variants", () => {
    const now = Date.now();
    const events = [
      {
        type: "SessionLifecycle",
        phase: "start",
        sessionId: "sess-1",
        timestamp: now,
        scope: { projectId: "git:github.com/org/repo", resolverType: "git_repo" },
        policyKey: { projectId: "git:github.com/org/repo" },
        capability: CLAUDE_L3_CAPABILITY
      },
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-1",
        turnId: "t-1",
        timestamp: now,
        textRedacted: "fix the vitest config",
        steeringSignal: "neutral"
      },
      {
        type: "AgentAction",
        sessionId: "sess-1",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "powershell",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-1",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:abcdef1234567890",
        outputSnippetRedacted: "ERR_PNPM_FAIL",
        rawTokenCount: 120
      },
      {
        type: "ExternalOutcome",
        sessionId: "sess-1",
        episodeId: "ep-1",
        timestamp: now,
        verifierId: "cli_code_git",
        outcome: "verified_pass",
        confidence: 0.95,
        evidence: { exitCode: 0 }
      },
      {
        type: "InterventionTelemetry",
        sessionId: "sess-1",
        turnId: "t-1",
        timestamp: now,
        interventionId: "int-1",
        assetId: "asset-1",
        assetVersion: 1,
        layer: "L1",
        injectedTokens: 150,
        coverageSteps: [{ stepId: "step_1", state: "followed" }]
      }
    ];
    for (const ev of events) {
      expect(CanonicalEventSchema.parse(ev).type).toBe(ev.type);
    }

    const directives = [
      {
        kind: "WarmStartPacket",
        interventionId: "int-1",
        layer: "L0",
        cachePlacement: "session_stable_prefix",
        content: "[Preferences] use pnpm",
        assetIds: ["a-1"],
        estimatedTokens: 12
      },
      {
        kind: "PreActionGuard",
        interventionId: "int-2",
        severity: "block_recommended",
        message: "Do not skip git hooks",
        assetId: "const-1",
        assetVersion: 1,
        constitutionRuleId: "CONST_NO_SKIP_HOOKS"
      },
      {
        kind: "PostFailureRescue",
        interventionId: "int-3",
        matchedErrorSignature: "shell:1234",
        verifiedFix: "Run pnpm build first",
        avoidDeadEnds: ["deleting lockfile"],
        assetId: "gene-1",
        assetVersion: 2
      },
      {
        kind: "SkillDispatch",
        interventionId: "int-4",
        mode: "index_only",
        skillId: "sk-1",
        slug: "release-pkg",
        name: "Release Package",
        description: "Build, test, and tag release"
      },
      {
        kind: "ObservationTransform",
        interventionId: "int-5",
        pluginId: "plug-1",
        transformedOutput: "summary...",
        tokensSaved: 950
      },
      {
        kind: "DynamicToolPublish",
        toolName: "rsion_tool_run_smoke",
        description: "Runs verified smoke check",
        inputSchema: { type: "object", properties: {} },
        execEndpoint: "/v1/tools/execute/asset-9",
        sourceSkillId: "sk-1",
        assetId: "asset-9"
      }
    ];
    for (const d of directives) {
      expect(InterventionDirectiveSchema.parse(d).kind).toBe(d.kind);
    }
  });

  it("enforces Anti-Sycophancy superRefine on PlaybookDeltaCore empirical_invariant", () => {
    const ungrounded = {
      kind: "playbook_delta",
      entryKind: "empirical_invariant",
      section: "commands",
      statement: "Always run tsc -b before vitest",
      rationale: "Workspace exports point to dist",
      priority: 80,
      tokenEstimate: 20
    };
    expect(PlaybookDeltaCoreSchema.safeParse(ungrounded).success).toBe(false);
    expect(PortableCoreSchema.safeParse(ungrounded).success).toBe(false);

    const grounded = {
      ...ungrounded,
      verifiedEvidenceRef: {
        episodeId: "ep-1",
        verifierId: "cli_code_git",
        outcome: "verified_pass"
      }
    };
    expect(PlaybookDeltaCoreSchema.safeParse(grounded).success).toBe(true);
    expect(PortableCoreSchema.safeParse(grounded).success).toBe(true);

    const pref = {
      kind: "playbook_delta",
      entryKind: "user_preference",
      section: "preferences",
      statement: "Prefer concise bullet summaries in PR descriptions",
      rationale: "User explicitly requested",
      priority: 70,
      tokenEstimate: 18
    };
    expect(PlaybookDeltaCoreSchema.safeParse(pref).success).toBe(true);
  });

  it("validates DualLayerAsset with HostOverlay and extracts searchable text", () => {
    const now = Date.now();
    const asset = DualLayerAssetSchema.parse({
      assetId: "asset-gene-1",
      projectId: "git:github.com/org/repo",
      assetType: "strategy_gene",
      slug: "pnpm-build-before-test",
      nicheBucket: "shell:build_test",
      status: "active",
      version: 1,
      policyKey: {
        projectId: "git:github.com/org/repo",
        authContext: "local_dev",
        sensitivityTier: "internal"
      },
      portableCore: {
        kind: "strategy_gene",
        title: "Build workspace before running Vitest",
        summary: "Compile composite packages with tsc -b before running vitest",
        triggerCategories: ["shell"],
        triggerKeywords: ["vitest", "ERR_MODULE_NOT_FOUND"],
        errorSignatures: ["shell:deadbeef01234567"],
        actionPolicy: {
          mode: "advise",
          rule: "Run pnpm build before pnpm test",
          verifiedFix: "Execute `pnpm exec tsc -b && pnpm test`"
        },
        verificationContract: {
          verifierIds: ["cli_code_git"],
          expectedSignal: "vitest exits 0"
        }
      },
      hostOverlays: {
        pi: {
          hostId: "pi",
          toolNameMap: { "shell.exec": "powershell" },
          updatedAt: now
        }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });

    const idx = extractSearchableText(asset);
    expect(idx.title).toContain("Vitest");
    expect(idx.searchableText).toContain("ERR_MODULE_NOT_FOUND");
    expect(asset.negativeTransferCount).toBe(0);

    // ProceduralSkill FTS indexing excludes incidental step.instruction / matchHints / antiPatterns noise
    const skillAsset = DualLayerAssetSchema.parse({
      assetId: "skill_fts_scope",
      projectId: "git:github.com/org/repo",
      assetType: "procedural_skill",
      slug: "handler-registration",
      nicheBucket: "skill:handlers",
      status: "active",
      version: 1,
      policyKey: { projectId: "git:github.com/org/repo", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "procedural_skill",
        name: "Register Operation Handler",
        slug: "handler-registration",
        description: "Add operation handler to src/registry.mjs",
        whenToUse: ["When implementing a new ledger operation handler"],
        preconditions: ["ops.json fixture entry required"],
        steps: [
          {
            stepId: "step_1",
            order: 1,
            title: "Create handler file",
            instruction: "Avoid unrelated npm run diagnose command and never inspect DIAGNOSTICS_OK here",
            matchHints: ["diagnose", "package.json"],
            required: true
          },
          {
            stepId: "step_2",
            order: 2,
            title: "Verify registry",
            instruction: "Run handler verification",
            matchHints: ["run-tests"],
            required: true
          }
        ],
        antiPatterns: ["Skipping DIAGNOSTICS_OK unrelated checks"],
        verificationChecklist: ["REGISTRY_OK"]
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const skillIdx = extractSearchableText(skillAsset);
    expect(skillIdx.searchableText).toContain("handler-registration");
    expect(skillIdx.searchableText).toContain("Create handler file");
    expect(skillIdx.searchableText).not.toContain("DIAGNOSTICS_OK");
    expect(skillIdx.searchableText).not.toContain("diagnose");
    expect(skillIdx.searchableText).not.toContain("package.json");
  });

  it("produces OpenAI strict-mode & Gemini-compatible JSON schemas for all LLM wire schemas", () => {
    const wireSchemas = [
      GeneWireSchema,
      SkillWireSchema,
      ScriptedToolWireSchema,
      PlaybookDeltaWireSchema,
      FilterPluginWireSchema,
      PinPatchWireSchema,
      RubricCriticWireSchema,
      MetaReviewWireSchema,
      ReflectionPlanWireSchema
    ];
    for (const s of wireSchemas) {
      const openaiSchema = toOpenAIStrictJsonSchema(s);
      assertOpenAIStrict(openaiSchema);
      const geminiSchema = toGeminiJsonSchema(s);
      expect(geminiSchema["$schema"]).toBeUndefined();
      expect(geminiSchema["additionalProperties"]).toBeUndefined();
    }

    const exported = exportJsonSchemas();
    expect(Object.keys(exported)).toContain("DualLayerAsset");
    expect(Object.keys(exported)).toContain("GeneWire");
    expect(Object.keys(exported)).toContain("ScriptedToolWire");
    expect(Object.keys(exported)).toContain("ReflectionPlanWire");

    const parsedPlan = ReflectionPlanWireSchema.parse({
      genes: [],
      playbookEntries: [],
      filterPlugin: null,
      skillAction: "none",
      targetSkillSlug: null,
      skillRationale: "No skill changes needed"
    });
    expect(parsedPlan.skillAction).toBe("none");

    const parsedToolWire = ScriptedToolWireSchema.parse({
      toolName: "rsion_tool_diag_check",
      description: "Run repository diagnostics verification",
      argvTemplate: ["node", "scripts/run-diagnostics.mjs"],
      timeoutMs: 60000
    });
    expect(parsedToolWire.timeoutMs).toBe(60000);
  });

  it("validates RsionConfig defaults (no Anthropic /v1 bug, restricted opt-in off, entropy len 24)", () => {
    const cfg = RsionConfigSchema.parse({});
    expect(cfg.proxy.upstreams.anthropic).toBe("https://api.anthropic.com");
    expect(cfg.proxy.upstreams.openai).toBe("https://api.openai.com/v1");
    expect(cfg.reflection.allowCloudForRestricted).toBe(false);
    expect(cfg.security.minEntropyTokenLength).toBe(24);
    expect(cfg.security.allowProxyUpstreamHeaderOverride).toBe(false);
    expect(cfg.policies.defaultAuthContext).toBe("local_dev");
    expect(cfg.policies.defaultSensitivityTier).toBe("internal");

    const req = ProxyDecorateRequestSchema.parse({
      sessionId: "s-1",
      provider: "anthropic",
      scopeInput: { cwd: "D:/Code/RSION" }
    });
    expect(req.historicalFingerprints).toEqual([]);
  });

  it("normalizes canonical actions, error signatures, canonicalJson and proxy fingerprints", () => {
    expect(classifyToolCategory("powershell")).toBe("shell");
    expect(classifyToolCategory("Bash")).toBe("shell");
    expect(classifyToolCategory("grep")).toBe("file_read");
    expect(classifyToolCategory("find")).toBe("file_read");
    expect(classifyToolCategory("ls")).toBe("file_read");
    expect(classifyToolCategory("playwright_click")).toBe("browser_gui");
    expect(classifyToolCategory("postgres_query")).toBe("sql");

    expect(normalizeCanonicalAction("shell", "powershell", { command: "pnpm build" })).toBe(
      "shell.exec:pnpm"
    );
    expect(normalizeCanonicalAction("file_read", "grep")).toBe("file.search");

    const sig1 = computeErrorSignature(
      "\u001b[31m2026-12-22T10:00:00Z Error at C:\\Users\\Alice\\app.ts:42:11 uuid 550e8400-e29b-41d4-a716-446655440000\u001b[0m",
      "shell"
    );
    const sig2 = computeErrorSignature(
      "2026-12-23T19:15:33Z Error at D:\\Work\\app.ts:99:3 uuid 11111111-2222-3333-4444-555555555555",
      "shell"
    );
    expect(sig1).toBe(sig2);

    const sigLocalhost = computeErrorSignature("connect ECONNREFUSED localhost:19421", "http_api");
    const sigLoopback = computeErrorSignature("connect ECONNREFUSED 127.0.0.1:54321", "http_api");
    expect(sigLocalhost).toBe(sigLoopback);

    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');

    const fp1 = computeProxyMessageFingerprint("openai", "user", 0, { b: 2, a: 1 });
    const fp2 = computeProxyMessageFingerprint("openai", "user", 0, { a: 1, b: 2 });
    const fp3 = computeProxyMessageFingerprint("openai", "user", 1, { a: 1, b: 2 });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);

    expect(estimateTokens("hello world")).toBeGreaterThan(0);
    expect(slugify("Fix PNPM EPERM Error!!")).toBe("fix-pnpm-eperm-error");
    const id1 = generateId("ep");
    const id2 = generateId("ep");
    expect(id1).toMatch(/^ep_[a-f0-9]{16}$/);
    expect(id1).not.toBe(id2);
  });

  it("validates ParameterGuardRuleSchema and Wave 1 P0/P2 RsionConfig reflection defaults", () => {
    const validRule = ParameterGuardRuleSchema.parse({
      commandRegex: "scripts/deploy\\.mjs",
      mustIncludeFlagRegex: "(?:^|\\s)--verify(?:$|\\s)",
      requiredEnvVar: "DEPLOY_ENV",
      reason: "Include --verify and DEPLOY_ENV="
    });
    expect(validRule.requiredEnvVar).toBe("DEPLOY_ENV");

    expect(() =>
      ParameterGuardRuleSchema.parse({
        commandRegex: "deploy",
        requiredEnvVar: "lowercase_env"
      })
    ).toThrow();

    const now = Date.now();
    const pk = { projectId: "git:github.com/org/pg", authContext: "local_dev" as const, sensitivityTier: "internal" as const };
    const geneWithDefaults = DualLayerAssetSchema.parse({
      assetId: "gene-pg-1",
      projectId: pk.projectId,
      assetType: "strategy_gene",
      slug: "pg-test",
      nicheBucket: "shell:pg",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Deploy guard",
        summary: "Require --verify flag on deploy script",
        triggerCategories: ["shell"],
        triggerKeywords: ["deploy"],
        commandOrActionPatterns: ["deploy"],
        parameterGuards: [validRule],
        errorSignatures: ["shell:err"],
        deadEnds: [],
        actionPolicy: {
          mode: "block_recommended",
          rule: "Always pass --verify",
          verifiedFix: "Pass --verify and DEPLOY_ENV",
          suggestedCommand: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify"
        },
        scopeSignals: ["deploy.mjs"],
        tokenEstimate: 30,
        verifiedEvidenceCount: 1,
        verificationContract: {
          verifierIds: ["cli_code_git"],
          expectedSignal: "Deploy verification succeeds"
        }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    expect(
      geneWithDefaults.portableCore.kind === "strategy_gene" &&
        geneWithDefaults.portableCore.parameterGuards
    ).toHaveLength(1);

    expect(() =>
      DualLayerAssetSchema.parse({
        ...geneWithDefaults,
        portableCore: {
          ...geneWithDefaults.portableCore,
          parameterGuards: Array.from({ length: 7 }, () => validRule)
        }
      })
    ).toThrow();

    const cfg = RsionConfigSchema.parse({});
    expect(cfg.reflection.skillDistillMinOccurrences).toBe(2);
    expect(cfg.reflection.skillDistillTier).toBe("tier1");
    expect(cfg.reflection.pinPatchTier).toBe("tier1");
    expect(cfg.reflection.pinPatchMinFailures).toBe(2);
    expect(cfg.reflection.pinPatchCooldownMs).toBe(60_000);
    expect(cfg.reflection.metaRsiEveryNEpisodes).toBe(10);
  });
});
