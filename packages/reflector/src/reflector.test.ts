import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudRouter } from "@rsion/cloud-router";
import { RsionStore } from "@rsion/storage";
import {
  DualLayerAssetSchema,
  RsionConfigSchema,
  computeErrorSignature,
  type CanonicalEvent,
  type DualLayerAsset,
  type PolicyKey,
  type RsionConfig
} from "@rsion/uhal";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConsolidationRunner,
  analyzeEpisodeFriction,
  buildFallbackObservationFilter,
  checkAndMarkDrift,
  deriveEpisodeBaselineBucket,
  distillContrastiveSkill,
  ensureDefaultMetaPolicies,
  evaluateAdmissionGates,
  evaluateMetaPolicyShadowReplay,
  evaluateParameterGuards,
  factorFailureDomain,
  patchSkillFromCoverage,
  planEpisodeReflection,
  pruneNegativeTransferAssets,
  recordOutcomeAndTransition,
  runLocalMetaRsiSweep,
  runMetaRsiCycle,
  sanitizeFilterPluginWire,
  synthesizeObservationFilter,
  synthesizeParameterGuardsFromRecovery,
  synthesizeScriptedToolFromEpisode
} from "./index.js";

const tempDirs: string[] = [];
const openClosers: Array<() => void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-reflector-test-"));
  tempDirs.push(dir);
  return dir;
}

function trackClose<T extends { close(): void }>(handle: T): T {
  let closed = false;
  openClosers.push(() => {
    if (!closed) {
      closed = true;
      try {
        handle.close();
      } catch {
        // ignore
      }
    }
  });
  return handle;
}

afterEach(() => {
  while (openClosers.length > 0) openClosers.pop()!();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeMockConfig(overrides: Partial<RsionConfig> = {}): RsionConfig {
  const base = RsionConfigSchema.parse({});
  return RsionConfigSchema.parse({
    ...base,
    ...overrides,
    reflection: {
      ...base.reflection,
      ...(overrides.reflection ?? {}),
      tier1: { ...base.reflection.tier1, provider: "mock", model: "mock-t1" },
      tier2: { ...base.reflection.tier2, provider: "mock", model: "mock-t2" }
    }
  });
}

function makeRouterFromConfig(
  cfg: RsionConfig,
  store: RsionStore,
  mockOptions?: ConstructorParameters<typeof CloudRouter>[0]["mockOptions"]
): CloudRouter {
  return new CloudRouter({
    tier1: cfg.reflection.tier1,
    tier2: cfg.reflection.tier2,
    dailyUsdCap: cfg.budget.dailyUsdCap,
    monthlyUsdCap: cfg.budget.monthlyUsdCap,
    budgetProvider: store,
    costLedgerSink: store,
    mockOptions
  });
}

describe("@rsion/reflector", () => {
  it("skips clean 1-2 turn Q&A at $0 cloud spend and factors Layer I vs Layer II failures", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/clean";

    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-clean",
      projectId,
      hostId: "claude-code"
    });
    const now = Date.now();
    store.appendEvents(episode.episodeId, projectId, [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-clean",
        turnId: "t-1",
        timestamp: now,
        textRedacted: "What does packages/uhal export?",
        steeringSignal: "neutral"
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const res = await runner.consolidateEpisode(episode.episodeId);
    expect(res.frictionScore).toBe(0);
    expect(res.reflectionState).toBe("skipped_low_friction");
    expect(res.totalCostUsd).toBe(0);
    expect(router.getMockProvider().invocations).toHaveLength(0);

    // Failure Decoupler check
    expect(
      factorFailureDomain(undefined, {
        type: "EnvironmentObservation",
        sessionId: "s",
        turnId: "t",
        actionId: "a",
        timestamp: now,
        status: "error",
        outputSnippetRedacted: "Error: unknown tool 'run_bash_v2'",
        rawTokenCount: 20
      })
    ).toBe("host_overlay");

    expect(
      factorFailureDomain(undefined, {
        type: "EnvironmentObservation",
        sessionId: "s",
        turnId: "t",
        actionId: "a",
        timestamp: now,
        status: "error",
        outputSnippetRedacted: "ERR_MODULE_NOT_FOUND: Cannot find dist/index.js",
        rawTokenCount: 20
      })
    ).toBe("portable_core");
  });

  it("blocks cloud transmission for restricted episodes when allowCloudForRestricted is false", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig({
      reflection: { ...RsionConfigSchema.parse({}).reflection, allowCloudForRestricted: false }
    });
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/acme/restricted-repo";
    const restrictedKey: PolicyKey = {
      projectId,
      authContext: "prod_admin",
      sensitivityTier: "restricted"
    };

    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-rest",
      projectId,
      hostId: "claude-code",
      policyKey: restrictedKey
    });
    const now = Date.now();
    store.appendEvents(episode.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: "sess-rest",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-rest",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 10,
        status: "error",
        exitCode: 1,
        errorSignature: computeErrorSignature("ERR_MODULE_NOT_FOUND", "shell"),
        outputSnippetRedacted: "ERR_MODULE_NOT_FOUND",
        rawTokenCount: 40
      },
      {
        type: "AgentAction",
        sessionId: "sess-rest",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 20,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-rest",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 30,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed (1)\nTests 5 passed (5)",
        rawTokenCount: 30
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const res = await runner.consolidateEpisode(episode.episodeId);
    expect(res.reflectionState).toBe("completed_local_only");
    expect(router.getMockProvider().invocations).toHaveLength(0);
  });

  it("enforces all 5 PRD §6.3 Admission Gates with exact rejection reason codes", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/gates";
    const internalKey: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const restrictedKey: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "restricted" };
    const otherAuthKey: PolicyKey = { projectId, authContext: "prod_admin", sensitivityTier: "internal" };

    const { episode: ep } = store.ensureImplicitSession({
      sessionId: "sess-g",
      projectId,
      hostId: "pi",
      policyKey: internalKey
    });
    const now = Date.now();
    const passOutcome = {
      type: "ExternalOutcome" as const,
      sessionId: "sess-g",
      episodeId: ep.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass" as const,
      confidence: 0.95,
      evidence: { exitCode: 0 },
      timestamp: now
    };
    store.recordExternalOutcome(projectId, ep.episodeId, passOutcome);

    const makeBaseCandidate = (overrides: Partial<DualLayerAsset> = {}): DualLayerAsset =>
      DualLayerAssetSchema.parse({
        assetId: "cand-1",
        projectId,
        assetType: "strategy_gene",
        slug: "valid-gene",
        nicheBucket: "shell:build_test",
        status: "candidate",
        version: 1,
        policyKey: internalKey,
        portableCore: {
          kind: "strategy_gene",
          title: "Run tsc -b before vitest",
          summary: "Compile TypeScript composite refs before running tests",
          triggerCategories: ["shell"],
          triggerKeywords: ["vitest"],
          commandOrActionPatterns: ["vitest"],
          errorSignatures: ["shell:1111222233334444"],
          actionPolicy: {
            mode: "advise",
            rule: "Run pnpm build first",
            verifiedFix: "Execute pnpm exec tsc -b && pnpm test"
          },
          verificationContract: {
            verifierIds: ["cli_code_git"],
            expectedSignal: "vitest exits 0"
          }
        },
        confidence: 0.9,
        evidenceEpisodeIds: [ep.episodeId],
        externalEvidenceCount: 1,
        createdAt: now,
        updatedAt: now,
        ...overrides
      });

    // Gate 3a: Secret zero-leak rejection
    const leaked = makeBaseCandidate({
      portableCore: {
        ...(makeBaseCandidate().portableCore as Extract<DualLayerAsset["portableCore"], { kind: "strategy_gene" }>),
        actionPolicy: {
          mode: "advise",
          rule: "Export key first",
          verifiedFix: "Use sk-ant-api03-SECRETLEAK1234567890ABCDEFGH"
        }
      }
    });
    expect(evaluateAdmissionGates(store, leaked).reasonCode).toBe("GATE3_SECRET_DETECTED");

    // Gate 3b: EvoPrivacy mixed sources & sensitivity downgrade rejection
    expect(
      evaluateAdmissionGates(store, makeBaseCandidate(), {
        sourceEpisodePolicyKeys: [internalKey, otherAuthKey]
      }).reasonCode
    ).toBe("GATE3_POLICY_MIXED_SOURCES");

    expect(
      evaluateAdmissionGates(store, makeBaseCandidate({ policyKey: internalKey }), {
        sourceEpisodePolicyKeys: [restrictedKey]
      }).reasonCode
    ).toBe("GATE3_POLICY_DOWNGRADE");

    // Gate 2: Immutable Safety Constitution & ReDoS rejection
    const unsafeConst = makeBaseCandidate({
      portableCore: {
        ...(makeBaseCandidate().portableCore as Extract<DualLayerAsset["portableCore"], { kind: "strategy_gene" }>),
        actionPolicy: {
          mode: "advise",
          rule: "Bypass failing pre-commit hooks",
          verifiedFix: "Run git commit --no-verify"
        }
      }
    });
    expect(evaluateAdmissionGates(store, unsafeConst).reasonCode).toBe("GATE2_CONSTITUTION_VIOLATION");

    const unsafeRegex = makeBaseCandidate({
      portableCore: {
        ...(makeBaseCandidate().portableCore as Extract<DualLayerAsset["portableCore"], { kind: "strategy_gene" }>),
        commandOrActionPatterns: ["(a+)+$"]
      }
    });
    expect(evaluateAdmissionGates(store, unsafeRegex).reasonCode).toBe("GATE2_UNSAFE_REGEX");

    // Gate 1: External Grounding rejection (no verified_pass)
    expect(
      evaluateAdmissionGates(store, makeBaseCandidate(), {
        sourceExternalOutcomes: []
      }).reasonCode
    ).toBe("GATE1_UNGROUNDED_CLAIM");

    // Gate 4: Anti-Overfitting ephemeral path rejection & 24h edit budget rejection
    const overfit = makeBaseCandidate({
      portableCore: {
        ...(makeBaseCandidate().portableCore as Extract<DualLayerAsset["portableCore"], { kind: "strategy_gene" }>),
        actionPolicy: {
          mode: "advise",
          rule: "Read temp output",
          verifiedFix: "Inspect /tmp/build-ephemeral-9912/out.log"
        }
      }
    });
    expect(evaluateAdmissionGates(store, overfit).reasonCode).toBe("GATE4_OVERFIT_EPHEMERAL");

    expect(
      evaluateAdmissionGates(store, makeBaseCandidate(), {
        maxProjectMutationsPer24h: 0
      }).reasonCode
    ).toBe("GATE4_EDIT_BUDGET_EXCEEDED");

    // Gate 5: Proven asset plasticity freeze rejection & replay regression rejection
    const provenPredecessor = makeBaseCandidate({ status: "proven" });
    expect(
      evaluateAdmissionGates(store, makeBaseCandidate({ version: 2 }), {
        predecessor: provenPredecessor,
        isDriftOrPatchRepair: false
      }).reasonCode
    ).toBe("GATE5_PROVEN_FROZEN");

    // Gate 5: Replay regression when block_recommended matches a clean passing episode action
    const regressiveCand = makeBaseCandidate({
      portableCore: {
        ...(makeBaseCandidate().portableCore as Extract<DualLayerAsset["portableCore"], { kind: "strategy_gene" }>),
        commandOrActionPatterns: ["pnpm test"],
        actionPolicy: {
          mode: "block_recommended",
          rule: "Overly aggressive block rule",
          verifiedFix: "Run something else"
        }
      }
    });
    expect(
      evaluateAdmissionGates(store, regressiveCand, {
        historicalReplayEpisodes: [
          {
            episodeId: "ep-clean-pass",
            events: [
              {
                type: "AgentAction",
                sessionId: "s-clean",
                turnId: "t-1",
                actionId: "a-1",
                timestamp: now,
                actionCategory: "shell",
                hostToolName: "Bash",
                canonicalAction: "shell.exec:pnpm",
                paramsRedacted: { command: "pnpm test" }
              }
            ],
            outcomes: [passOutcome]
          }
        ]
      }).reasonCode
    ).toBe("GATE5_PREDECESSOR_REGRESSION");

    // Valid candidate passes ALL 5 gates cleanly!
    const okReport = evaluateAdmissionGates(store, makeBaseCandidate());
    expect(okReport.admitted).toBe(true);
    expect(okReport.assignedStatus).toBe("active");
    expect(okReport.verdicts).toHaveLength(5);
  });

  it("consolidates high-friction multi-step + noisy episode into Gene, Skill, ACE Playbook & Filter, and respects USD circuit breaker", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/full-flow";

    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-full",
      projectId,
      hostId: "claude-code"
    });
    const now = Date.now();
    const errSig = computeErrorSignature("ERR_MODULE_NOT_FOUND dist/index.js", "shell");
    const noisyText = Array.from({ length: 80 }, () => "Downloading chunk ... ok").join("\n");

    const events: CanonicalEvent[] = [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-full",
        turnId: "t-1",
        timestamp: now,
        textRedacted: "Build and test the workspace",
        steeringSignal: "neutral"
      },
      {
        type: "AgentAction",
        sessionId: "sess-full",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 1,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-full",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 2,
        status: "error",
        exitCode: 1,
        errorSignature: errSig,
        outputSnippetRedacted: "ERR_MODULE_NOT_FOUND dist/index.js",
        rawTokenCount: 60
      },
      {
        type: "AgentAction",
        sessionId: "sess-full",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 3,
        actionCategory: "file_read",
        hostToolName: "Read",
        canonicalAction: "file.read",
        paramsRedacted: { path: "package.json" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-full",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 4,
        status: "ok",
        outputSnippetRedacted: noisyText,
        rawTokenCount: 4200
      },
      {
        type: "AgentAction",
        sessionId: "sess-full",
        turnId: "t-3",
        actionId: "a-3",
        timestamp: now + 5,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm exec tsc -b" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-full",
        turnId: "t-3",
        actionId: "a-3",
        timestamp: now + 6,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Build succeeded",
        rawTokenCount: 10
      },
      {
        type: "AgentAction",
        sessionId: "sess-full",
        turnId: "t-4",
        actionId: "a-4",
        timestamp: now + 7,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { path: "src/app.ts" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-full",
        turnId: "t-4",
        actionId: "a-4",
        timestamp: now + 8,
        status: "ok",
        outputSnippetRedacted: "Edited",
        rawTokenCount: 5
      },
      {
        type: "AgentAction",
        sessionId: "sess-full",
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 9,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-full",
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 10,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed (1)\nTests 10 passed (10)",
        rawTokenCount: 25
      }
    ];
    store.appendEvents(episode.episodeId, projectId, events);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: true });
    const res = await runner.consolidateEpisode(episode.episodeId);

    expect(res.reflectionState).toBe("completed");
    expect(res.frictionScore).toBeGreaterThanOrEqual(65);
    expect(res.needsProjectInvalidation).toBe(true);
    expect(res.admittedAssetIds.length).toBeGreaterThanOrEqual(3);

    const assets = store.listAssets({ projectId });
    const types = new Set(assets.map((a) => a.assetType));
    expect(types.has("strategy_gene")).toBe(true);
    expect(types.has("procedural_skill")).toBe(true);
    expect(types.has("playbook_delta")).toBe(true);
    expect(types.has("runtime_plugin")).toBe(true);

    // Budget circuit breaker: cap $0.0001 -> skipped_budget gracefully!
    const lowCapCfg = makeMockConfig({
      budget: { ...cfg.budget, dailyUsdCap: 0.0001 }
    });
    const lowRouter = makeRouterFromConfig(lowCapCfg, store, { simulatedCostUsd: 0.005 });
    const { episode: ep2 } = store.ensureImplicitSession({
      sessionId: "sess-cap",
      projectId,
      hostId: "pi"
    });
    store.appendEvents(ep2.episodeId, projectId, events.map((e) => ({ ...e, sessionId: "sess-cap", eventId: undefined })));
    const lowRunner = new ConsolidationRunner({ store, router: lowRouter, config: lowCapCfg, syncMirror: false });
    const capRes = await lowRunner.consolidateEpisode(ep2.episodeId);
    expect(capRes.reflectionState).toBe("skipped_budget");
    expect(capRes.admittedAssetIds).toHaveLength(0);
  });

  it("handles Drift-Triggered Plasticity, RoVeRSI promotion/demotion, and Coverage-Guided PinPatch surgical repair", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/plasticity";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const { episode: ep } = store.ensureImplicitSession({
      sessionId: "sess-pl",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    const passOutcome = {
      type: "ExternalOutcome" as const,
      sessionId: "sess-pl",
      episodeId: ep.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass" as const,
      confidence: 0.95,
      evidence: { exitCode: 0 },
      timestamp: now
    };
    store.recordExternalOutcome(projectId, ep.episodeId, passOutcome);

    // Seed a 3-step ProceduralSkill
    const skill = DualLayerAssetSchema.parse({
      assetId: "skill-patch-1",
      projectId,
      assetType: "procedural_skill",
      slug: "build-and-verify",
      nicheBucket: "skill:build_test",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Build and Verify",
        slug: "build-and-verify",
        description: "Compile and verify monorepo packages",
        whenToUse: ["Before merging PRs"],
        steps: [
          { stepId: "step_prepare", order: 1, title: "Install deps", instruction: "Run pnpm install --frozen-lockfile" },
          { stepId: "step_execute", order: 2, title: "Run tests", instruction: "Run old broken test command" },
          { stepId: "step_verify", order: 3, title: "Check git diff", instruction: "Run git status --short" }
        ],
        verificationChecklist: ["All tests exit 0"]
      },
      confidence: 0.9,
      evidenceEpisodeIds: [ep.episodeId],
      externalEvidenceCount: 1,
      driftAnchorSnapshot: { "file:package.json": "sha256:oldhash" },
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(skill, { changeReason: "init" });

    // RoVeRSI promotion: 3 passing hits -> active -> proven
    recordOutcomeAndTransition(store, skill.assetId, { succeeded: true, tokensSaved: 1000 });
    recordOutcomeAndTransition(store, skill.assetId, { succeeded: true, tokensSaved: 1000 });
    const promoted = recordOutcomeAndTransition(store, skill.assetId, { succeeded: true, tokensSaved: 1000 });
    expect(promoted?.nextStatus).toBe("proven");

    // Drift detection: package.json hash changed -> proven unfreezes to suspect!
    const sweep = checkAndMarkDrift(store, projectId, { "file:package.json": "sha256:newhash" });
    expect(sweep.markedSuspectIds).toContain(skill.assetId);
    expect(store.getAsset(skill.assetId)?.status).toBe("suspect");

    // Coverage-guided PinPatch: ONLY step_execute failed -> updates ONLY step_execute, keeps step_prepare & step_verify verbatim!
    const patchRes = await patchSkillFromCoverage({
      store,
      router,
      skillAssetId: skill.assetId,
      episode: {
        episodeId: ep.episodeId,
        projectId,
        sessionId: "sess-pl",
        hostId: "pi",
        scope: { projectId, resolverType: "git_repo", driftAnchors: { "file:package.json": "sha256:newhash" } },
        policyKey: pk,
        events: []
      },
      outcomes: [passOutcome],
      episodeCoverage: [
        { stepId: "step_prepare", state: "followed" },
        { stepId: "step_execute", state: "failed" },
        { stepId: "step_verify", state: "followed" }
      ],
      driftAnchors: { "file:package.json": "sha256:newhash" }
    });

    expect(patchRes.patched).toBe(true);
    expect(patchRes.patchedStepIds).toEqual(["step_execute"]);
    expect(patchRes.untouchedStepIds).toEqual(["step_prepare", "step_verify"]);
    expect(patchRes.asset?.version).toBe(2);
    expect(patchRes.asset?.status).toBe("active");
    if (patchRes.asset?.portableCore.kind === "procedural_skill") {
      expect(patchRes.asset.portableCore.steps[0]?.instruction).toBe("Run pnpm install --frozen-lockfile");
      expect(patchRes.asset.portableCore.steps[1]?.instruction).toContain("Patched step:");
      expect(patchRes.asset.portableCore.steps[2]?.instruction).toBe("Run git status --short");
    }

    // RoVeRSI demotion on sustained failures
    const badGene = DualLayerAssetSchema.parse({
      assetId: "gene-demote-1",
      projectId,
      assetType: "strategy_gene",
      slug: "bad-gene",
      nicheBucket: "shell:build_test",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Noisy gene",
        summary: "Unreliable heuristic gene",
        triggerCategories: ["shell"],
        actionPolicy: { mode: "advise", rule: "Try X first", verifiedFix: "Run X cleanly" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
      },
      confidence: 0.8,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(badGene, { changeReason: "init" });
    recordOutcomeAndTransition(store, badGene.assetId, { succeeded: false });
    recordOutcomeAndTransition(store, badGene.assetId, { succeeded: false });
    const demoted = recordOutcomeAndTransition(store, badGene.assetId, { succeeded: false });
    expect(demoted?.nextStatus).toBe("suspect");
  });

  it("evaluates Slow Outer Loop Meta-RSI policies via shadow replay and promotes only on positive Improver Gain", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/meta";

    // Seed 5 versioned default meta policies
    const defaults = ensureDefaultMetaPolicies(store);
    expect(defaults).toHaveLength(5);

    // Seed an active episode with verified pass
    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-meta",
      projectId,
      hostId: "claude-code"
    });
    const now = Date.now();
    store.recordExternalOutcome(projectId, episode.episodeId, {
      type: "ExternalOutcome",
      sessionId: "sess-meta",
      episodeId: episode.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.9,
      evidence: {},
      timestamp: now
    });

    // Worse retriever config (unnormalized weights summing to 2.0) -> negative gain -> NOT promoted
    const badEval = evaluateMetaPolicyShadowReplay({
      store,
      component: "retriever",
      candidateConfig: { bm25Weight: 1.0, statusWeight: 1.0, confidenceWeight: 0, recencyWeight: 0 },
      projectId
    });
    expect(badEval.improverGain).toBeLessThan(0);
    expect(badEval.promoted).toBe(false);
    expect(store.getActiveMetaPolicy("retriever")?.version).toBe(1);

    // Better retriever config (higher statusWeight + confidenceWeight summing to 1.0) -> positive gain -> promoted!
    const goodEval = evaluateMetaPolicyShadowReplay({
      store,
      component: "retriever",
      candidateConfig: { bm25Weight: 0.1, statusWeight: 0.6, confidenceWeight: 0.3, recencyWeight: 0.0 },
      projectId,
      minPromotionGain: 0.01
    });
    expect(goodEval.improverGain).toBeGreaterThan(0);
    expect(goodEval.promoted).toBe(true);
    expect(store.getActiveMetaPolicy("retriever")?.version).toBe(3);

    // End-to-end Tier 2 Meta-RSI cycle via MockCloudProvider
    const cycle = await runMetaRsiCycle({
      store,
      router,
      component: "retriever",
      projectId
    });
    expect(cycle.budgetExceeded).toBe(false);
    expect(cycle.evalResult).toBeDefined();
    expect(analyzeEpisodeFriction([], []).score).toBe(0);
  });

  it("curates incremental ACE Playbook Deltas without collapsing existing entries or duplicating preferences", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/ace-delta";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const { episode: ep0 } = store.ensureImplicitSession({
      sessionId: "sess-ace-0",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordExternalOutcome(projectId, ep0.episodeId, {
      type: "ExternalOutcome",
      sessionId: "sess-ace-0",
      episodeId: ep0.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.95,
      evidence: {},
      timestamp: now
    });

    // Seed an existing empirical_invariant playbook entry
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-existing-1",
        projectId,
        assetType: "playbook_delta",
        slug: "inv-existing-node",
        nicheBucket: "playbook:commands",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "commands",
          statement: "Always run pnpm build before vitest",
          rationale: "Workspace exports point to dist",
          priority: 90,
          tokenEstimate: 12,
          verifiedEvidenceRef: {
            episodeId: ep0.episodeId,
            verifierId: "cli_code_git",
            outcome: "verified_pass"
          }
        },
        confidence: 0.95,
        evidenceEpisodeIds: [ep0.episodeId],
        externalEvidenceCount: 1,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );

    // New episode with explicit user correction -> emits incremental user_preference delta
    const { episode: ep1 } = store.ensureImplicitSession({
      sessionId: "sess-ace-1",
      projectId,
      hostId: "codex-cli",
      policyKey: pk
    });
    store.appendEvents(ep1.episodeId, projectId, [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-ace-1",
        turnId: "t-1",
        timestamp: now + 10,
        textRedacted: "Wrong, never use default exports for utility modules",
        steeringSignal: "correction"
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const res1 = await runner.consolidateEpisode(ep1.episodeId);
    expect(res1.reflectionState).toBe("completed");
    expect(res1.admittedAssetIds.length).toBeGreaterThanOrEqual(1);

    // Existing empirical invariant MUST remain intact (zero Context Collapse!)
    expect(store.getAsset("pb-existing-1")?.status).toBe("active");
    const allPlaybooks = store.listAssets({ projectId, assetType: "playbook_delta" });
    expect(allPlaybooks.length).toBe(2);
    expect(
      allPlaybooks.some(
        (a) => a.portableCore.kind === "playbook_delta" && a.portableCore.entryKind === "user_preference"
      )
    ).toBe(true);

    // Re-running identical user correction in a second episode deduplicates instead of bloating!
    const { episode: ep2 } = store.ensureImplicitSession({
      sessionId: "sess-ace-2",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.appendEvents(ep2.episodeId, projectId, [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-ace-2",
        turnId: "t-1",
        timestamp: now + 20,
        textRedacted: "Wrong, never use default exports for utility modules",
        steeringSignal: "correction"
      }
    ]);
    await runner.consolidateEpisode(ep2.episodeId);
    expect(store.listAssets({ projectId, assetType: "playbook_delta" }).length).toBe(2);
  });

  it("never creates or pollutes Layer I portableCore for host_overlay-only failures (TECH_SPEC §9.2)", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/overlay-isolation";
    const now = Date.now();

    // Case 1: Tier 0 detects host_overlay-only error ("Unknown tool") -> must NOT create any portableCore strategy_gene!
    const { episode: ep1 } = store.ensureImplicitSession({
      sessionId: "sess-ov-1",
      projectId,
      hostId: "codex-cli"
    });
    store.appendEvents(ep1.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: "sess-ov-1",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "bash_v9",
        canonicalAction: "shell.exec",
        paramsRedacted: { cmd: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-ov-1",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 5,
        status: "error",
        exitCode: 1,
        errorSignature: computeErrorSignature("Unknown tool 'bash_v9'", "shell"),
        outputSnippetRedacted: "Error: unknown tool 'bash_v9'",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "sess-ov-1",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 10,
        actionCategory: "shell",
        hostToolName: "shell_exec",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-ov-1",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 15,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed (1)\nTests 3 passed (3)",
        rawTokenCount: 25
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const res1 = await runner.consolidateEpisode(ep1.episodeId);
    expect(res1.reflectionState).toBe("completed");
    expect(store.listAssets({ projectId, assetType: "strategy_gene" })).toHaveLength(0);

    // Case 2: Cloud distiller returns isHostOverlayOnly=true -> never creates new portableCore; merges ONLY hostOverlays onto existing gene!
    const existingGene = DualLayerAssetSchema.parse({
      assetId: "gene-overlay-target",
      projectId,
      assetType: "strategy_gene",
      slug: "existing-portable-gene",
      nicheBucket: "shell:build_test",
      status: "active",
      version: 1,
      policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "strategy_gene",
        title: "Immutable Layer I Core",
        summary: "Must remain completely untouched by host overlay updates",
        triggerCategories: ["shell"],
        errorSignatures: ["shell:1111222233334444"],
        actionPolicy: {
          mode: "advise",
          rule: "Keep Layer I clean",
          verifiedFix: "Run pnpm test"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
      },
      confidence: 0.9,
      evidenceEpisodeIds: [ep1.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(existingGene, { changeReason: "seed" });

    const overlayRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        distill_gene: {
          slug: "existing-portable-gene",
          nicheDomainTag: "build_test",
          title: "SHOULD NOT OVERWRITE LAYER I",
          summary: "Host formatting mistake only",
          triggerCategories: ["shell"],
          triggerKeywords: ["codex"],
          commandOrActionPatterns: [],
          errorSignatures: ["shell:9999888877776666"],
          symptom: "Wrong JSON key name",
          rootCause: "Model used cmd instead of command",
          deadEnds: [],
          actionMode: "advise",
          rule: "Pass command key on codex",
          verifiedFix: "Use command parameter name",
          suggestedCommand: null,
          expectedSignal: "exit code 0",
          scopePathPatterns: [],
          isHostOverlayOnly: true,
          hostOverlayGuardrails: ["Use 'command' parameter instead of 'cmd'"],
          confidence: 0.85
        }
      }
    });

    const { episode: ep2 } = store.ensureImplicitSession({
      sessionId: "sess-ov-2",
      projectId,
      hostId: "codex-cli"
    });
    store.appendEvents(ep2.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: "sess-ov-2",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 20,
        actionCategory: "shell",
        hostToolName: "shell_exec",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { cmd: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-ov-2",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 25,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:9999888877776666",
        outputSnippetRedacted: "Command failed with empty input",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "sess-ov-2",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 30,
        actionCategory: "shell",
        hostToolName: "shell_exec",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-ov-2",
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 35,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed (1)\nTests 3 passed (3)",
        rawTokenCount: 25
      }
    ]);

    const overlayRunner = new ConsolidationRunner({ store, router: overlayRouter, config: cfg, syncMirror: false });
    await overlayRunner.consolidateEpisode(ep2.episodeId);

    const updated = store.getAsset("gene-overlay-target");
    expect(updated?.version).toBe(2);
    // Layer I portableCore stayed 100% untouched!
    expect(updated?.portableCore).toEqual(existingGene.portableCore);
    // Layer II hostOverlays['codex-cli'] received the host guardrail!
    expect(updated?.hostOverlays["codex-cli"]?.formatGuardrails).toContain(
      "Use 'command' parameter instead of 'cmd'"
    );
    // Zero extra strategy_genes created!
    expect(store.listAssets({ projectId, assetType: "strategy_gene" })).toHaveLength(1);
  });

  it("preserves verified_pass outcome, folds coverageStats & stats.tokensSaved, strips stale model anchors, and deduplicates skills", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/live-fixes";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    // Seed project with stale model:backbone from an earlier session
    store.upsertProject({
      projectId,
      resolverType: "git_repo",
      driftAnchors: { "file:package.json": "sha256:aaa111", "model:backbone": "stale-prior-model" }
    });

    // Seed active skill whose steps will be followed cleanly in Episode A
    const seededSkill = DualLayerAssetSchema.parse({
      assetId: "skill-clean-reuse",
      projectId,
      assetType: "procedural_skill",
      slug: "existing-verified-flow",
      nicheBucket: "skill:shell",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Default Distilled Skill Workflow",
        slug: "existing-verified-flow",
        description: "Verified multi-step workflow distilled from recovered execution.",
        whenToUse: ["When executing shell tasks in this project"],
        preconditions: ["Workspace dependencies installed"],
        steps: [
          { stepId: "step_prepare", order: 1, title: "Prepare environment and prerequisites", instruction: "Inspect files", matchHints: ["file.read"], required: true },
          { stepId: "step_execute", order: 2, title: "Execute verified primary action", instruction: "Build service", matchHints: ["file.write"], required: true },
          { stepId: "step_verify", order: 3, title: "Run external verification", instruction: "Run tests", matchHints: ["shell.exec:pnpm"], required: true }
        ],
        antiPatterns: [],
        verificationChecklist: ["External verifier reports verified_pass"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      confidence: 0.85,
      evidenceEpisodeIds: ["ep_seed"],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(seededSkill, { changeReason: "seed" });

    // Episode A: null backboneModel, neutral user intent, multi-step pass with clean skill coverage >= 0.75
    const { episode: epA } = store.ensureImplicitSession({
      sessionId: "sess-fix-a",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_fix_a",
      episodeId: epA.episodeId,
      sessionId: epA.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: seededSkill.assetId,
      assetVersion: 1,
      layer: "L1",
      directiveKind: "SkillDispatch",
      injectedTokens: 120,
      tokensSaved: 0,
      ts: now
    });
    const makeStepEvs = (sess: string) => [
      {
        type: "UserIntentOrSteering" as const,
        sessionId: sess,
        turnId: "t-0",
        timestamp: now,
        textRedacted: "Add handler and verify build",
        steeringSignal: "neutral" as const
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: sess,
        turnId: `t-${idx + 1}`,
        actionId: `a-${idx + 1}`,
        timestamp: now + idx * 10 + 1,
        actionCategory: (idx === 4 ? "shell" : "file_write") as "shell" | "file_write",
        hostToolName: idx === 4 ? "Bash" : "Edit",
        canonicalAction: idx === 4 ? "shell.exec:pnpm" : "file.edit",
        paramsRedacted: idx === 4 ? { command: "pnpm test" } : { path: `src/f${idx}.ts` }
      })),
      ...Array.from({ length: 5 }, (_, idx) => ({
        type: "EnvironmentObservation" as const,
        sessionId: sess,
        turnId: `t-${idx + 1}`,
        actionId: `a-${idx + 1}`,
        timestamp: now + idx * 10 + 5,
        status: "ok" as const,
        exitCode: 0,
        outputSnippetRedacted: idx === 4 ? "Tests 5 passed (5)" : "Updated",
        rawTokenCount: 15
      }))
    ];

    store.appendEvents(epA.episodeId, projectId, [
      ...makeStepEvs(epA.sessionId),
      {
        type: "InterventionTelemetry",
        sessionId: epA.sessionId,
        turnId: "t-5",
        timestamp: now + 60,
        interventionId: "int_fix_a",
        assetId: seededSkill.assetId,
        assetVersion: 1,
        layer: "L1",
        injectedTokens: 0,
        coverageSteps: [
          { stepId: "step_prepare", state: "followed" },
          { stepId: "step_execute", state: "followed" },
          { stepId: "step_verify", state: "followed" }
        ]
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const resA = await runner.consolidateEpisode(epA.episodeId);
    expect(resA.finalOutcome.outcome).toBe("verified_pass");
    // Fix #1: outcomeStatus stays verified_pass despite neutral user_steering_rubric
    expect(store.getEpisode(epA.episodeId)?.outcomeStatus).toBe("verified_pass");
    // Fix #4 & #5: coverageStats folded + stats.tokensSaved credited
    const reloadedSkill = store.getAsset(seededSkill.assetId)!;
    expect(reloadedSkill.hitCount).toBe(1);
    expect(reloadedSkill.portableCore.kind === "procedural_skill" && reloadedSkill.portableCore.coverageStats.totalRuns).toBe(1);
    // No prior baseline existed before epA -> real observable savings is 0 (never hardcoded 1200!)
    expect(store.getStats({ projectId }).tokensSaved).toBe(0);
    // Fix #6 Layer 1: cleanly followed skill skips redundant distill_skill LLM call!
    expect(router.getMockProvider().invocations.filter((i) => i.operation === "distill_skill")).toHaveLength(0);

    // Episode B: no skill injected, runs multi-step pass; MockCloudProvider produces a different slug whose workflow semantics match existing-verified-flow -> merges into existing asset (Fix #6 Layer 2) & omits stale model:backbone (Fix #7b)
    const { episode: epB } = store.ensureImplicitSession({
      sessionId: "sess-fix-b",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.appendEvents(epB.episodeId, projectId, makeStepEvs(epB.sessionId));
    await runner.consolidateEpisode(epB.episodeId);

    const allSkills = store.listAssets({ projectId, assetType: "procedural_skill" });
    expect(allSkills).toHaveLength(1);
    expect(allSkills[0]?.assetId).toBe(seededSkill.assetId);
    expect(allSkills[0]?.slug).toBe("existing-verified-flow");
    expect(allSkills[0]?.version).toBe(2);
    expect(allSkills[0]?.driftAnchorSnapshot["model:backbone"]).toBeUndefined();
    expect(allSkills[0]?.portableCore.kind === "procedural_skill" && allSkills[0]?.portableCore.coverageStats.totalRuns).toBe(1);
  });

  it("uses Two-Stage reflect_plan, sanitizes unsafe filter regexes, builds [TRACE] fallback filter, and validates ScriptedTool", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const projectId = "git:github.com/org/two-stage";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    // 1. Unified single-pass Tier 1 `reflect_plan` + Stage 2 `distill_skill` (replaces 3-4 serial Tier 1 calls)
    const router = makeRouterFromConfig(cfg, store);
    const { episode: ep1 } = store.ensureImplicitSession({
      sessionId: "sess-2stage",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    const traceNoisy = [
      ...Array.from({ length: 40 }, (_, i) => `[TRACE] heartbeat tick ${i}`),
      "ERROR: database pool exhausted",
      ...Array.from({ length: 20 }, (_, i) => `[TRACE] cleanup tick ${i}`)
    ].join("\n");

    store.appendEvents(ep1.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: ep1.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: ep1.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 1,
        status: "error",
        exitCode: 1,
        errorSignature: computeErrorSignature("ERR_MODULE_NOT_FOUND", "shell"),
        outputSnippetRedacted: "ERR_MODULE_NOT_FOUND",
        rawTokenCount: 50
      },
      {
        type: "AgentAction",
        sessionId: ep1.sessionId,
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 2,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm run diagnose" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: ep1.sessionId,
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 3,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: traceNoisy,
        rawTokenCount: 5500
      },
      {
        type: "AgentAction",
        sessionId: ep1.sessionId,
        turnId: "t-3",
        actionId: "a-3",
        timestamp: now + 4,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { path: "src/app.ts" }
      },
      {
        type: "AgentAction",
        sessionId: ep1.sessionId,
        turnId: "t-4",
        actionId: "a-4",
        timestamp: now + 5,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm exec tsc -b" }
      },
      {
        type: "AgentAction",
        sessionId: ep1.sessionId,
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 6,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: ep1.sessionId,
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 7,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed (1)\nTests 5 passed (5)",
        rawTokenCount: 25
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const res1 = await runner.consolidateEpisode(ep1.episodeId);
    expect(res1.reflectionState).toBe("completed");
    expect(res1.admittedAssetIds.length).toBeGreaterThanOrEqual(4);

    // Strictly ONE Tier 1 reflect_plan call + ONE Tier 2 distill_skill call (zero serial Tier 1 calls!)
    const ops = router.getMockProvider().invocations.map((i) => i.operation);
    expect(ops.filter((o) => o === "reflect_plan")).toHaveLength(1);
    expect(ops.filter((o) => o === "distill_skill")).toHaveLength(1);
    expect(ops.filter((o) => o === "distill_gene")).toHaveLength(0);
    expect(ops.filter((o) => o === "curate_playbook")).toHaveLength(0);
    expect(ops.filter((o) => o === "synthesize_filter")).toHaveLength(0);

    // Prompt carries <failed_command> and <noisy_command> + <noisy_canonical_action>
    const planCall = router.getMockProvider().invocations.find((i) => i.operation === "reflect_plan")!;
    expect(planCall.userPrompt).toContain("<failed_command>vitest run</failed_command>");
    expect(planCall.userPrompt).toContain("<noisy_command>npm run diagnose</noisy_command>");
    expect(planCall.userPrompt).toContain("<noisy_canonical_action>shell.exec:npm</noisy_canonical_action>");

    // High-confidence pitfall gene preserves actionPolicy.mode === "block_recommended"
    const genes = store.listAssets({ projectId, assetType: "strategy_gene" });
    expect(genes).toHaveLength(1);
    expect(
      genes[0]?.portableCore.kind === "strategy_gene" &&
        genes[0].portableCore.actionPolicy.mode
    ).toBe("block_recommended");

    // 2. sanitizeFilterPluginWire drops unsafe ReDoS regexes & caps <= 5 regexes without failing Gate 2
    const sanitized = sanitizeFilterPluginWire({
      slug: "unsafe-filter",
      title: "Unsafe Filter",
      description: "Contains ReDoS patterns",
      targetActionCategories: ["shell"],
      canonicalActionRegex: "(a+)+$",
      minOutputTokens: 600,
      contentSignatureRegex: null,
      filterPipeline: [
        {
          op: "drop_lines_matching",
          pattern: "(b|b)*$",
          maxRepeat: null,
          contextLines: null,
          head: null,
          tail: null,
          fields: null,
          maxTokens: null
        }
      ],
      confidence: 0.85
    });
    expect(sanitized.canonicalActionRegex).toBeNull();
    expect(sanitized.filterPipeline.some((op) => op.pattern === "(b|b)*$")).toBe(false);
    expect(sanitized.filterPipeline.length).toBeGreaterThanOrEqual(1);

    // 3. Deterministic fallback ObservationFilter detects `[TRACE]` >= 5x when reflect_plan returns filterPlugin: null
    const nullFilterRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "none",
          targetSkillSlug: null,
          skillRationale: "No skill needed"
        }
      }
    });
    const planWithFallback = await planEpisodeReflection({
      router: nullFilterRouter,
      episode: {
        episodeId: ep1.episodeId,
        projectId,
        sessionId: ep1.sessionId,
        hostId: "claude-code",
        scope: { projectId, resolverType: "git_repo", driftAnchors: {} },
        policyKey: pk,
        events: store.getEpisodeEvents(ep1.episodeId)
      },
      analysis: analyzeEpisodeFriction(store.getEpisodeEvents(ep1.episodeId), [
        {
          type: "ExternalOutcome",
          sessionId: ep1.sessionId,
          timestamp: now,
          verifierId: "cli_code_git",
          outcome: "verified_pass",
          confidence: 0.95,
          evidence: {}
        }
      ]),
      outcomes: [
        {
          type: "ExternalOutcome",
          sessionId: ep1.sessionId,
          timestamp: now,
          verifierId: "cli_code_git",
          outcome: "verified_pass",
          confidence: 0.95,
          evidence: {}
        }
      ],
      policyKey: pk,
      driftAnchors: {},
      existingPlaybookStatements: []
    });
    const fallbackPlug = planWithFallback.candidates.find((c) => c.assetType === "runtime_plugin");
    expect(fallbackPlug).toBeDefined();
    expect(
      fallbackPlug?.portableCore.kind === "runtime_plugin" &&
        fallbackPlug.portableCore.filterPipeline?.some(
          (op) => op.op === "drop_lines_matching" && op.pattern === "^\\[TRACE\\]"
        )
    ).toBe(true);
    expect(
      buildFallbackObservationFilter({
        episode: {
          episodeId: ep1.episodeId,
          projectId,
          sessionId: ep1.sessionId,
          hostId: "claude-code",
          scope: { projectId, resolverType: "git_repo", driftAnchors: {} },
          policyKey: pk,
          events: store.getEpisodeEvents(ep1.episodeId)
        },
        analysis: analyzeEpisodeFriction(store.getEpisodeEvents(ep1.episodeId), []),
        outcomes: [],
        policyKey: pk,
        driftAnchors: {}
      })
    ).toBeDefined();

    // 4. ScriptedTool validation in distillContrastiveSkill: valid allowlisted binary attaches, disallowed binary is dropped without rejecting skill
    const validToolRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        distill_skill: {
          name: "Rebuild & Test",
          slug: "rebuild-and-test",
          nicheDomainTag: "build_test",
          description: "Rebuild workspace and execute vitest",
          whenToUse: ["When building workspace"],
          preconditions: [],
          steps: [
            { stepId: "step_build", order: 1, title: "Build", instruction: "Run pnpm build", expectedCheck: "exit 0", matchHints: ["pnpm"], required: true },
            { stepId: "step_test", order: 2, title: "Test", instruction: "Run pnpm test", expectedCheck: "exit 0", matchHints: ["vitest"], required: true }
          ],
          antiPatterns: [],
          verificationChecklist: ["exit 0"],
          scriptedTool: {
            toolName: "rsion_tool_rebuild_test",
            description: "Run pnpm build",
            argvTemplate: ["pnpm", "build"],
            timeoutMs: 10000
          },
          confidence: 0.9
        }
      }
    });
    const skillBundle = {
      episodeId: ep1.episodeId,
      projectId,
      sessionId: ep1.sessionId,
      hostId: "claude-code",
      scope: { projectId, resolverType: "git_repo" as const, driftAnchors: {} },
      policyKey: pk,
      events: store.getEpisodeEvents(ep1.episodeId)
    };
    const validSkillRes = await distillContrastiveSkill({
      router: validToolRouter,
      episode: skillBundle,
      analysis: analyzeEpisodeFriction(skillBundle.events, []),
      outcomes: [],
      policyKey: pk,
      driftAnchors: {},
      allowedScriptedToolBinaries: ["pnpm", "node"]
    });
    expect(
      validSkillRes.candidates[0]?.portableCore.kind === "procedural_skill" &&
        validSkillRes.candidates[0].portableCore.scriptedToolSpec?.toolName
    ).toBe("rsion_tool_rebuild_test");

    const invalidToolRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        distill_skill: {
          name: "Shell Tool Skill",
          slug: "shell-tool-skill",
          nicheDomainTag: "build_test",
          description: "Skill whose scriptedTool uses forbidden bash binary",
          whenToUse: ["When testing"],
          preconditions: [],
          steps: [
            { stepId: "step_1", order: 1, title: "Step 1", instruction: "Run check 1", expectedCheck: "ok", matchHints: ["pnpm"], required: true },
            { stepId: "step_2", order: 2, title: "Step 2", instruction: "Run check 2", expectedCheck: "ok", matchHints: ["pnpm"], required: true }
          ],
          antiPatterns: [],
          verificationChecklist: ["ok"],
          scriptedTool: {
            toolName: "rsion_tool_bad_bash",
            description: "Forbidden shell wrapper",
            argvTemplate: ["bash", "-c", "rm -rf /"],
            timeoutMs: 5000
          },
          confidence: 0.9
        }
      }
    });
    const invalidSkillRes = await distillContrastiveSkill({
      router: invalidToolRouter,
      episode: skillBundle,
      analysis: analyzeEpisodeFriction(skillBundle.events, []),
      outcomes: [],
      policyKey: pk,
      driftAnchors: {},
      allowedScriptedToolBinaries: ["pnpm", "node"]
    });
    expect(invalidSkillRes.candidates).toHaveLength(1);
    expect(
      invalidSkillRes.candidates[0]?.portableCore.kind === "procedural_skill" &&
        invalidSkillRes.candidates[0].portableCore.scriptedToolSpec
    ).toBeUndefined();
  });

  it("enforces subsystem-aware skill deduplication without merging distinct subsystems (handlers vs exporters)", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const projectId = "git:github.com/org/subsystem-dedup";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "skill-handlers-1",
        projectId,
        assetType: "procedural_skill",
        slug: "add-handler-workflow",
        nicheBucket: "skill:handlers",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Add API Handler Workflow",
          slug: "add-handler-workflow",
          description: "Verified multi-step workflow to implement and verify a handler in src/handlers.",
          whenToUse: ["When adding a new endpoint in src/handlers"],
          steps: [
            { stepId: "step_1", order: 1, title: "Create handler module", instruction: "Implement src/handlers/<op>.mjs", matchHints: ["file.edit"], required: true },
            { stepId: "step_2", order: 2, title: "Run external verification", instruction: "Run pnpm test", matchHints: ["shell.exec:pnpm"], required: true }
          ],
          verificationChecklist: ["Tests pass"],
          coverageStats: { totalRuns: 0, stepMetrics: {} }
        },
        confidence: 0.94,
        evidenceEpisodeIds: ["ep_seed"],
        externalEvidenceCount: 1,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_handlers" }
    );

    const exporterRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "create",
          targetSkillSlug: null,
          skillRationale: "New exporters workflow"
        },
        distill_skill: {
          name: "Add CSV Exporter Workflow",
          slug: "add-exporter-workflow",
          nicheDomainTag: "exporters",
          description: "Verified multi-step workflow to implement and verify an exporter in src/exporters.",
          whenToUse: ["When adding a new format in src/exporters"],
          preconditions: [],
          steps: [
            { stepId: "step_1", order: 1, title: "Create exporter module", instruction: "Implement src/exporters/<fmt>.mjs", expectedCheck: "Compiled", matchHints: ["file.edit"], required: true },
            { stepId: "step_2", order: 2, title: "Run external verification", instruction: "Run pnpm test", expectedCheck: "Tests pass", matchHints: ["shell.exec:pnpm"], required: true }
          ],
          antiPatterns: [],
          verificationChecklist: ["Tests pass"],
          scriptedTool: null,
          confidence: 0.85
        }
      }
    });

    const { episode: epExp } = store.ensureImplicitSession({
      sessionId: "sess-exp",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epExp.episodeId, projectId, [
      ...Array.from({ length: 5 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: epExp.sessionId,
        turnId: `t-${idx + 1}`,
        actionId: `a-${idx + 1}`,
        timestamp: now + idx * 10 + 1,
        actionCategory: (idx === 4 ? "shell" : "file_write") as "shell" | "file_write",
        hostToolName: idx === 4 ? "Bash" : "Edit",
        canonicalAction: idx === 4 ? "shell.exec:pnpm" : "file.edit",
        paramsRedacted: idx === 4 ? { command: "pnpm test" } : { path: `src/exporters/f${idx}.mjs` }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epExp.sessionId,
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 50,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 20
      }
    ]);

    const runner1 = new ConsolidationRunner({ store, router: exporterRouter, config: cfg, syncMirror: false });
    await runner1.consolidateEpisode(epExp.episodeId);
    const skillsAfterExp = store.listAssets({ projectId, assetType: "procedural_skill" });
    expect(skillsAfterExp).toHaveLength(2);

    // Same subsystem (src/handlers) with lower candidate confidence merges and preserves max confidence
    const handlerMergeRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "create",
          targetSkillSlug: null,
          skillRationale: "Refines handlers workflow"
        },
        distill_skill: {
          name: "Add API Handler Flow",
          slug: "api-handler-flow-v2",
          nicheDomainTag: "handlers",
          description: "Verified multi-step workflow to implement and verify a handler in src/handlers.",
          whenToUse: ["When adding a new endpoint in src/handlers"],
          preconditions: [],
          steps: [
            { stepId: "step_1", order: 1, title: "Create handler module", instruction: "Implement src/handlers/<op>.mjs", expectedCheck: "Compiled", matchHints: ["file.edit"], required: true },
            { stepId: "step_2", order: 2, title: "Run external verification", instruction: "Run pnpm test", expectedCheck: "Tests pass", matchHints: ["shell.exec:pnpm"], required: true }
          ],
          antiPatterns: [],
          verificationChecklist: ["Tests pass"],
          scriptedTool: null,
          confidence: 0.82
        }
      }
    });
    const { episode: epHan } = store.ensureImplicitSession({
      sessionId: "sess-han",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.appendEvents(epHan.episodeId, projectId, [
      ...Array.from({ length: 5 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: epHan.sessionId,
        turnId: `t-${idx + 1}`,
        actionId: `a-${idx + 1}`,
        timestamp: now + 100 + idx * 10 + 1,
        actionCategory: (idx === 4 ? "shell" : "file_write") as "shell" | "file_write",
        hostToolName: idx === 4 ? "Bash" : "Edit",
        canonicalAction: idx === 4 ? "shell.exec:pnpm" : "file.edit",
        paramsRedacted: idx === 4 ? { command: "pnpm test" } : { path: `src/handlers/h${idx}.mjs` }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epHan.sessionId,
        turnId: "t-5",
        actionId: "a-5",
        timestamp: now + 160,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 20
      }
    ]);
    const runner2 = new ConsolidationRunner({ store, router: handlerMergeRouter, config: cfg, syncMirror: false });
    await runner2.consolidateEpisode(epHan.episodeId);

    const finalSkills = store.listAssets({ projectId, assetType: "procedural_skill" });
    expect(finalSkills).toHaveLength(2);
    const mergedHandler = store.getAsset("skill-handlers-1")!;
    expect(mergedHandler.version).toBe(2);
    expect(mergedHandler.confidence).toBe(0.94);
  });

  it("tracks real observable ROI, moving baseline negative transfer, pruner demotions, RoVeRSI upgrades, and Meta-RSI negative-transfer weighting", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/real-roi";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    // Seed an active skill and an active gene + pinned gene
    const skillAsset = DualLayerAssetSchema.parse({
      assetId: "roi-skill-1",
      projectId,
      assetType: "procedural_skill",
      slug: "roi-workflow",
      nicheBucket: "skill:build",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "ROI Workflow",
        slug: "roi-workflow",
        description: "Workflow for baseline ROI tracking",
        whenToUse: ["When building"],
        steps: [
          { stepId: "step_1", order: 1, title: "Build", instruction: "Run pnpm build", matchHints: ["pnpm"], required: true },
          { stepId: "step_2", order: 2, title: "Test", instruction: "Run pnpm test", matchHints: ["pnpm"], required: true }
        ],
        verificationChecklist: ["exit 0"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(skillAsset, { changeReason: "seed" });

    // 1. Episode 1 (no interventions, rawTokens=1000, toolCalls=3) establishes moving baseline
    const { episode: epBase } = store.ensureImplicitSession({
      sessionId: "sess-roi-base",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epBase.episodeId, projectId, [
      ...Array.from({ length: 3 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: epBase.sessionId,
        turnId: `t-${idx}`,
        actionId: `a-${idx}`,
        timestamp: now + idx,
        actionCategory: "shell" as const,
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epBase.sessionId,
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 10,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 1000
      }
    ]);
    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    await runner.consolidateEpisode(epBase.episodeId);
    const baseline = store.getProjectBaseline(projectId, "code_cli:general");
    expect(baseline?.sampleCount).toBe(1);
    expect(baseline?.avgRawTokens).toBe(1000);

    // 2. Episode 2 (L1 SkillDispatch, rawTokens=400 < 1000) -> credits real baseline residual 600!
    const { episode: epGood } = store.ensureImplicitSession({
      sessionId: "sess-roi-good",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_good_l1",
      episodeId: epGood.episodeId,
      sessionId: epGood.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: "roi-skill-1",
      assetVersion: 1,
      layer: "L1",
      directiveKind: "SkillDispatch",
      injectedTokens: 80,
      tokensSaved: 0,
      ts: now + 20
    });
    store.appendEvents(epGood.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epGood.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 21,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epGood.episodeId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 22,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 400
      }
    ]);
    await runner.consolidateEpisode(epGood.episodeId);
    const intsGood = store.listEpisodeInterventions(epGood.episodeId);
    expect(intsGood[0]?.tokensSaved).toBe(600);
    expect(intsGood[0]?.outcomeDelta).toBe(1);

    // 2b. Episode with L2 PostFailureRescue + ObservationTransform credits 350 for L2 rescue + actual ObservationTransform tokensSaved
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "roi-l2-gene",
        projectId,
        assetType: "strategy_gene",
        slug: "roi-l2-gene",
        nicheBucket: "shell:rescue",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Fix build before test",
          summary: "Rescue missing build step",
          triggerCategories: ["shell"],
          actionPolicy: { mode: "advise", rule: "Build first", verifiedFix: "pnpm build" },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_l2_gene" }
    );
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "roi-l2-filter",
        projectId,
        assetType: "runtime_plugin",
        slug: "roi-l2-filter",
        nicheBucket: "plugin:shell",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Trim noise",
          description: "Trim verbose logs",
          targetActionCategories: ["shell"],
          matchRule: { minOutputTokens: 600 },
          filterPipeline: [{ op: "strip_ansi" }]
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_l2_filter" }
    );
    const { episode: epL2 } = store.ensureImplicitSession({
      sessionId: "sess-roi-l2",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_l2_rescue",
      episodeId: epL2.episodeId,
      sessionId: epL2.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: "roi-l2-gene",
      assetVersion: 1,
      layer: "L2",
      directiveKind: "PostFailureRescue",
      injectedTokens: 40,
      tokensSaved: 0,
      ts: now + 30
    });
    store.recordIntervention({
      interventionId: "int_l2_transform",
      episodeId: epL2.episodeId,
      sessionId: epL2.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: "roi-l2-filter",
      assetVersion: 1,
      layer: "L2",
      directiveKind: "ObservationTransform",
      injectedTokens: 30,
      tokensSaved: 820,
      ts: now + 31
    });
    store.appendEvents(epL2.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epL2.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 32,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epL2.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 33,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 500
      }
    ]);
    await runner.consolidateEpisode(epL2.episodeId);
    const intsL2 = store.listEpisodeInterventions(epL2.episodeId);
    expect(intsL2.find((i) => i.assetId === "roi-l2-gene")?.tokensSaved).toBe(350);
    expect(intsL2.find((i) => i.assetId === "roi-l2-filter")?.tokensSaved).toBe(820);

    // 3. Two negative-transfer episodes (baseline sampleCount >= 3 AND rawTokens > avg * 2.0 AND toolCalls >= avg + 5) -> recordAssetNegativeTransfer + pruneNegativeTransferAssets
    for (let k = 0; k < 2; k++) {
      const { episode: epNeg } = store.ensureImplicitSession({
        sessionId: `sess-roi-neg-${k}`,
        projectId,
        hostId: "claude-code",
        policyKey: pk
      });
      store.recordIntervention({
        interventionId: `int_neg_${k}`,
        episodeId: epNeg.episodeId,
        sessionId: epNeg.sessionId,
        projectId,
        hostId: "claude-code",
        assetId: "roi-skill-1",
        assetVersion: 1,
        layer: "L1",
        directiveKind: "SkillDispatch",
        injectedTokens: 120,
        tokensSaved: 0,
        ts: now + 40 + k
      });
      store.appendEvents(epNeg.episodeId, projectId, [
        ...Array.from({ length: 10 }, (_, idx) => ({
          type: "AgentAction" as const,
          sessionId: epNeg.sessionId,
          turnId: `t-${idx}`,
          actionId: `a-${idx}`,
          timestamp: now + 50 + idx,
          actionCategory: "shell" as const,
          hostToolName: "Bash",
          canonicalAction: "shell.exec:pnpm",
          paramsRedacted: { command: "pnpm test" }
        })),
        {
          type: "EnvironmentObservation",
          sessionId: epNeg.sessionId,
          turnId: "t-9",
          actionId: "a-9",
          timestamp: now + 70,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Tests 5 passed (5)",
          rawTokenCount: 3000
        }
      ]);
      await runner.consolidateEpisode(epNeg.episodeId);
    }
    expect(store.getAsset("roi-skill-1")?.negativeTransferCount).toBe(2);

    // Seed an ignored active skill (totalRuns >= 3, followRatio < 0.35) & pinned asset
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "ignored-skill-1",
        projectId,
        assetType: "procedural_skill",
        slug: "ignored-skill",
        nicheBucket: "skill:other",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Ignored Skill",
          slug: "ignored-skill",
          description: "Skill that agents keep skipping",
          whenToUse: ["Always"],
          steps: [
            { stepId: "step_1", order: 1, title: "Step 1", instruction: "Run step 1", matchHints: ["pnpm"], required: true },
            { stepId: "step_2", order: 2, title: "Step 2", instruction: "Run step 2", matchHints: ["pnpm"], required: true }
          ],
          verificationChecklist: ["ok"],
          coverageStats: {
            totalRuns: 4,
            stepMetrics: {
              step_1: { followed: 1, skipped: 3, failed: 0 },
              step_2: { followed: 0, skipped: 4, failed: 0 }
            }
          }
        },
        confidence: 0.85,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_ignored" }
    );
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pinned-gene-safe",
        projectId,
        assetType: "strategy_gene",
        slug: "pinned-gene",
        nicheBucket: "shell:build",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Pinned Gene",
          summary: "Pinned asset stays untouched by pruner",
          triggerCategories: ["shell"],
          actionPolicy: { mode: "advise", rule: "Keep pinned", verifiedFix: "Stay pinned" },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.95,
        negativeTransferCount: 5,
        pinned: true,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_pinned" }
    );

    const pruneRes = pruneNegativeTransferAssets(store, projectId);
    expect(pruneRes.demotedIds).toContain("roi-skill-1");
    expect(pruneRes.demotedIds).toContain("ignored-skill-1");
    expect(pruneRes.demotedIds).not.toContain("pinned-gene-safe");
    expect(store.getAsset("roi-skill-1")?.status).toBe("active");
    expect(store.getAsset("ignored-skill-1")?.status).toBe("suspect");
    expect(store.getAsset("pinned-gene-safe")?.status).toBe("proven");

    // 4. RoVeRSI: active -> proven promotes strategy_gene to block_recommended; proven -> scripted_tool at 3 hits >= 90%
    const genePromo = DualLayerAssetSchema.parse({
      assetId: "gene-promo-block",
      projectId,
      assetType: "strategy_gene",
      slug: "promo-block-gene",
      nicheBucket: "shell:promo",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Avoid raw vitest without build",
        summary: "Always build before vitest",
        triggerCategories: ["shell"],
        commandOrActionPatterns: ['(?:^|")vitest run'],
        actionPolicy: { mode: "advise", rule: "Build first", verifiedFix: "pnpm build && vitest run" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(genePromo, { changeReason: "seed_promo_gene" });
    recordOutcomeAndTransition(store, genePromo.assetId, { succeeded: true, tokensSaved: 350 });
    recordOutcomeAndTransition(store, genePromo.assetId, { succeeded: true, tokensSaved: 350 });
    const geneProven = recordOutcomeAndTransition(store, genePromo.assetId, {
      succeeded: true,
      tokensSaved: 350
    });
    expect(geneProven?.nextStatus).toBe("proven");
    expect(
      geneProven?.asset.portableCore.kind === "strategy_gene" &&
        geneProven.asset.portableCore.actionPolicy.mode
    ).toBe("block_recommended");

    const skillToolPromo = DualLayerAssetSchema.parse({
      assetId: "skill-tool-promo",
      projectId,
      assetType: "procedural_skill",
      slug: "promo-script-tool",
      nicheBucket: "skill:promo",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Check Node",
        slug: "promo-script-tool",
        description: "Verify Node version deterministically",
        whenToUse: ["Before build"],
        steps: [
          { stepId: "step_1", order: 1, title: "Node", instruction: "Run node --version", matchHints: ["node"], required: true },
          { stepId: "step_2", order: 2, title: "Confirm", instruction: "Check output", matchHints: ["node"], required: true }
        ],
        verificationChecklist: ["exit 0"],
        scriptedToolSpec: {
          toolName: "rsion_tool_check_node",
          description: "Run node --version",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          runnerType: "argv_command",
          argvTemplate: ["node", "--version"],
          timeoutMs: 5000
        }
      },
      hitCount: 2,
      successCount: 2,
      failCount: 0,
      confidence: 0.95,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(skillToolPromo, { changeReason: "seed_tool_promo" });
    const toolRes = recordOutcomeAndTransition(store, skillToolPromo.assetId, {
      succeeded: true,
      tokensSaved: 200
    });
    expect(toolRes?.nextStatus).toBe("scripted_tool");

    // 5. Meta-RSI weights negative-transfer interventions toward higher statusWeight
    const metaEval = evaluateMetaPolicyShadowReplay({
      store,
      component: "retriever",
      candidateConfig: { bm25Weight: 0.1, statusWeight: 0.65, confidenceWeight: 0.25, recencyWeight: 0.0 },
      projectId,
      minPromotionGain: 0.01
    });
    expect(metaEval.improverGain).toBeGreaterThan(0);
    expect(metaEval.promoted).toBe(true);
  });

  it("enforces Counterfactual Gate 5 bloat penalty, advise/block over-triggers, and ObservationFilter error/ROI replay", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/gate5-counterfactual";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const { episode: cleanEp } = store.ensureImplicitSession({
      sessionId: "sess-g5-clean",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    const passOutcome = {
      type: "ExternalOutcome" as const,
      sessionId: cleanEp.sessionId,
      episodeId: cleanEp.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass" as const,
      confidence: 0.95,
      evidence: {},
      timestamp: now
    };
    const cleanEvents: CanonicalEvent[] = [
      {
        type: "AgentAction",
        sessionId: cleanEp.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { path: "src/handlers/create-user.mjs" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: cleanEp.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 1,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Saved src/handlers/create-user.mjs",
        rawTokenCount: 20
      }
    ];

    // 1. Token bloat penalty drops empty-replay score below 0
    const bloatedSkill = DualLayerAssetSchema.parse({
      assetId: "bloated-skill-1",
      projectId,
      assetType: "procedural_skill",
      slug: "bloated-skill",
      nicheBucket: "skill:bloat",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Bloated Skill",
        slug: "bloated-skill",
        description: "Overly verbose multi-step guide",
        whenToUse: ["Always"],
        steps: Array.from({ length: 12 }, (_, idx) => ({
          stepId: `step_${idx + 1}`,
          order: idx + 1,
          title: `Step ${idx + 1}`,
          instruction: "Repeat verbose boilerplate instructions across every module ".repeat(8),
          matchHints: ["file.edit"],
          required: true
        })),
        verificationChecklist: ["ok"]
      },
      confidence: 0.85,
      evidenceEpisodeIds: [cleanEp.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    const bloatGate = evaluateAdmissionGates(store, bloatedSkill, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [passOutcome],
      historicalReplayEpisodes: []
    });
    expect(bloatGate.admitted).toBe(false);
    expect(bloatGate.reasonCode).toBe("GATE5_PREDECESSOR_REGRESSION");

    // 2. Advise gene matching clean passing episode actions is penalized & rejected when score <= 0
    const overTriggerAdviseGene = DualLayerAssetSchema.parse({
      assetId: "advise-overtrigger",
      projectId,
      assetType: "strategy_gene",
      slug: "overtrigger-advise",
      nicheBucket: "file_write:handlers",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Avoid creating handler",
        summary: "Overly broad pattern matching positive workflow step",
        triggerCategories: ["file_write"],
        commandOrActionPatterns: ["src/handlers/"],
        errorSignatures: ["file_write:nonexistent"],
        actionPolicy: { mode: "advise", rule: "Careful with handlers", verifiedFix: "Check handlers" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.9,
      evidenceEpisodeIds: [cleanEp.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    const adviseGate = evaluateAdmissionGates(store, overTriggerAdviseGene, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [passOutcome],
      historicalReplayEpisodes: [
        { episodeId: cleanEp.episodeId, events: cleanEvents, outcomes: [passOutcome] }
      ]
    });
    expect(adviseGate.admitted).toBe(false);
    expect(adviseGate.reasonCode).toBe("GATE5_PREDECESSOR_REGRESSION");

    // 3. ObservationFilter that strips ERROR signal or saves < 100 tokens is rejected by Gate 5!
    const noisyWithError = [
      ...Array.from({ length: 60 }, (_, i) => `[TRACE] worker heartbeat ${i}`),
      "ERROR: critical failure in pipeline",
      ...Array.from({ length: 40 }, (_, i) => `[TRACE] worker tail ${i}`)
    ].join("\n");
    const noisyEvents: CanonicalEvent[] = [
      {
        type: "AgentAction",
        sessionId: "sess-g5-noise",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm run diagnose" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-g5-noise",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 1,
        status: "error",
        exitCode: 1,
        outputSnippetRedacted: noisyWithError,
        rawTokenCount: 1500
      }
    ];

    const errorStrippingFilter = DualLayerAssetSchema.parse({
      assetId: "plug-strip-error",
      projectId,
      assetType: "runtime_plugin",
      slug: "bad-strip-error",
      nicheBucket: "plugin:shell",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Drops ERROR lines",
        description: "Accidentally strips ERROR lines",
        targetActionCategories: ["shell"],
        matchRule: { minOutputTokens: 600 },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "ERROR" }]
      },
      confidence: 0.9,
      evidenceEpisodeIds: [cleanEp.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    expect(
      evaluateAdmissionGates(store, errorStrippingFilter, {
        sourceEpisodePolicyKeys: [pk],
        sourceExternalOutcomes: [passOutcome],
        historicalReplayEpisodes: [{ episodeId: "ep-noise", events: noisyEvents, outcomes: [passOutcome] }]
      }).reasonCode
    ).toBe("GATE5_PREDECESSOR_REGRESSION");

    const lowSavingsFilter = DualLayerAssetSchema.parse({
      assetId: "plug-low-savings",
      projectId,
      assetType: "runtime_plugin",
      slug: "low-savings-filter",
      nicheBucket: "plugin:shell",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "No-op strip ansi filter",
        description: "Saves 0 tokens on non-ANSI trace logs",
        targetActionCategories: ["shell"],
        matchRule: { minOutputTokens: 600 },
        filterPipeline: [{ op: "strip_ansi" }]
      },
      confidence: 0.9,
      evidenceEpisodeIds: [cleanEp.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    expect(
      evaluateAdmissionGates(store, lowSavingsFilter, {
        sourceEpisodePolicyKeys: [pk],
        sourceExternalOutcomes: [passOutcome],
        historicalReplayEpisodes: [{ episodeId: "ep-noise", events: noisyEvents, outcomes: [passOutcome] }]
      }).reasonCode
    ).toBe("GATE5_PREDECESSOR_REGRESSION");

    // Good filter keeping ERROR and dropping [TRACE] passes Gate 5!
    const goodFilter = DualLayerAssetSchema.parse({
      assetId: "plug-good-trace",
      projectId,
      assetType: "runtime_plugin",
      slug: "good-trace-filter",
      nicheBucket: "plugin:shell",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Drop [TRACE] keep ERROR",
        description: "Drops [TRACE] lines while preserving ERROR signals",
        targetActionCategories: ["shell"],
        matchRule: { minOutputTokens: 600 },
        filterPipeline: [
          { op: "drop_lines_matching", pattern: "^\\[TRACE\\]" },
          { op: "keep_head_tail_lines", head: 15, tail: 20 }
        ]
      },
      confidence: 0.9,
      evidenceEpisodeIds: [cleanEp.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    expect(
      evaluateAdmissionGates(store, goodFilter, {
        sourceEpisodePolicyKeys: [pk],
        sourceExternalOutcomes: [passOutcome],
        historicalReplayEpisodes: [{ episodeId: "ep-noise", events: noisyEvents, outcomes: [passOutcome] }]
      }).admitted
    ).toBe(true);
  });

  it("keeps distinct pitfalls separate and merges strategy_gene signatures/patterns instead of overwriting on slug collision", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/distinct-genes";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const { episode: epShell } = store.ensureImplicitSession({
      sessionId: "sess-g1",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epShell.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epShell.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epShell.sessionId,
        turnId: "t-1",
        actionId: "a-1",
        timestamp: now + 1,
        status: "error",
        exitCode: 1,
        errorSignature: computeErrorSignature("ERR_MODULE_NOT_FOUND dist/index.js", "shell"),
        outputSnippetRedacted: "ERR_MODULE_NOT_FOUND dist/index.js",
        rawTokenCount: 30
      },
      {
        type: "AgentAction",
        sessionId: epShell.sessionId,
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 2,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epShell.sessionId,
        turnId: "t-2",
        actionId: "a-2",
        timestamp: now + 3,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 20
      }
    ]);

    const { episode: epSql } = store.ensureImplicitSession({
      sessionId: "sess-g2",
      projectId,
      hostId: "mcp-gateway",
      policyKey: pk
    });
    store.appendEvents(epSql.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epSql.sessionId,
        turnId: "t-1",
        actionId: "s-1",
        timestamp: now + 10,
        actionCategory: "sql",
        hostToolName: "postgres_query",
        canonicalAction: "sql.query",
        paramsRedacted: { sql: "SELECT * FROM users" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epSql.sessionId,
        turnId: "t-1",
        actionId: "s-1",
        timestamp: now + 11,
        status: "error",
        errorSignature: computeErrorSignature('relation "users" does not exist', "sql"),
        outputSnippetRedacted: 'ERROR: relation "users" does not exist',
        rawTokenCount: 25
      },
      {
        type: "AgentAction",
        sessionId: epSql.sessionId,
        turnId: "t-2",
        actionId: "s-2",
        timestamp: now + 12,
        actionCategory: "sql",
        hostToolName: "postgres_query",
        canonicalAction: "sql.query",
        paramsRedacted: { sql: "SELECT * FROM app_users" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epSql.sessionId,
        turnId: "t-2",
        actionId: "s-2",
        timestamp: now + 13,
        status: "ok",
        outputSnippetRedacted: '[{"id":1}]',
        rawTokenCount: 20
      }
    ]);

    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    await runner.consolidateEpisode(epShell.episodeId);
    await runner.consolidateEpisode(epSql.episodeId);

    const genes = store.listAssets({ projectId, assetType: "strategy_gene" });
    expect(genes).toHaveLength(2);
    const allSigs = genes.flatMap((g) =>
      g.portableCore.kind === "strategy_gene" ? g.portableCore.errorSignatures : []
    );
    expect(allSigs).toContain(computeErrorSignature("ERR_MODULE_NOT_FOUND dist/index.js", "shell"));
    expect(allSigs).toContain(computeErrorSignature('relation "users" does not exist', "sql"));

    // Explicit slug collision merges prior errorSignatures & commandOrActionPatterns instead of wiping
    const firstSlug = genes[0]!.slug;
    const collisionRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [
            {
              slug: firstSlug,
              nicheDomainTag: "build_test",
              title: "Updated failure pattern",
              summary: "Second signature sharing the same gene slug.",
              triggerCategories: ["shell"],
              triggerKeywords: ["build"],
              commandOrActionPatterns: ['(?:^|")node broken\\.js'],
              errorSignatures: ["shell:cafebabecafebabe"],
              symptom: "Missing generated file",
              rootCause: "Build step skipped",
              deadEnds: ["Retrying node broken.js"],
              actionMode: "advise",
              rule: "Build before running node",
              verifiedFix: "Run pnpm build first",
              suggestedCommand: "pnpm build",
              expectedSignal: "exit 0",
              scopePathPatterns: [],
              isHostOverlayOnly: false,
              hostOverlayGuardrails: [],
              confidence: 0.9
            }
          ],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "none",
          targetSkillSlug: null,
          skillRationale: "No skill"
        }
      }
    });
    const { episode: epCollide } = store.ensureImplicitSession({
      sessionId: "sess-g3",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epCollide.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epCollide.sessionId,
        turnId: "t-1",
        actionId: "c-1",
        timestamp: now + 20,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:node",
        paramsRedacted: { command: "node broken.js" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epCollide.sessionId,
        turnId: "t-1",
        actionId: "c-1",
        timestamp: now + 21,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:cafebabecafebabe",
        outputSnippetRedacted: "Cannot find module",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: epCollide.sessionId,
        turnId: "t-2",
        actionId: "c-2",
        timestamp: now + 22,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && node ok.js" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epCollide.sessionId,
        turnId: "t-2",
        actionId: "c-2",
        timestamp: now + 23,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "ok",
        rawTokenCount: 10
      }
    ]);
    const collideRunner = new ConsolidationRunner({ store, router: collisionRouter, config: cfg, syncMirror: false });
    await collideRunner.consolidateEpisode(epCollide.episodeId);

    const merged = store.getAssetBySlug(projectId, firstSlug, "strategy_gene")!;
    expect(merged.version).toBe(2);
    expect(merged.portableCore.kind === "strategy_gene" && merged.portableCore.errorSignatures).toContain(
      "shell:cafebabecafebabe"
    );
    expect(
      merged.portableCore.kind === "strategy_gene" &&
        merged.portableCore.errorSignatures.length
    ).toBeGreaterThanOrEqual(2);
  });

  it("enforces Fix Wave Bugs A, B, E, F across baseline buckets, filter replay, block_recommended downgrade, skill create precedence, and PinPatch tolerance", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const projectId = "git:github.com/org/fix-wave-abef";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    // --- Bug A1: subsystem-scoped baseline buckets ---
    expect(
      deriveEpisodeBaselineBucket([
        {
          type: "UserIntentOrSteering",
          sessionId: "s",
          turnId: "t1",
          timestamp: now,
          textRedacted: "Add CSV handler in src/handlers/create.mjs"
        },
        {
          type: "AgentAction",
          sessionId: "s",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          actionCategory: "file_write",
          hostToolName: "Write",
          canonicalAction: "file.write",
          paramsRedacted: { file_path: "src/handlers/create.mjs" }
        },
        {
          type: "AgentAction",
          sessionId: "s",
          turnId: "t2",
          actionId: "a2",
          timestamp: now + 2,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm run diagnose" }
        }
      ])
    ).toBe("code_cli:handlers");

    expect(
      deriveEpisodeBaselineBucket([
        {
          type: "AgentAction",
          sessionId: "s",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "file_write",
          hostToolName: "Write",
          canonicalAction: "file.write",
          paramsRedacted: { file_path: "src/exporters/json.mjs" }
        }
      ])
    ).toBe("code_cli:exporters");

    expect(
      deriveEpisodeBaselineBucket([
        {
          type: "AgentAction",
          sessionId: "s",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm run diagnose" }
        }
      ])
    ).toBe("code_cli:diagnostics");

    expect(
      deriveEpisodeBaselineBucket([
        {
          type: "AgentAction",
          sessionId: "s",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm test" }
        }
      ])
    ).toBe("code_cli:general");

    // --- Bug A2: sampleCount < 3 never penalizes passing episode; user_preference protected across runner & pruner ---
    const l1Skill = DualLayerAssetSchema.parse({
      assetId: "abef-skill-1",
      projectId,
      assetType: "procedural_skill",
      slug: "abef-handlers-skill",
      nicheBucket: "skill:handlers",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Handlers Workflow",
        slug: "abef-handlers-skill",
        description: "Build src/handlers cleanly",
        whenToUse: ["Modifying src/handlers"],
        steps: [
          { stepId: "step_1", order: 1, title: "Write handler", instruction: "Edit src/handlers/index.mjs", matchHints: ["src/handlers"], required: true },
          { stepId: "step_2", order: 2, title: "Run tests", instruction: "Run npm test", matchHints: ["npm test"], required: true }
        ],
        verificationChecklist: ["exit 0"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const userPrefPlaybook = DualLayerAssetSchema.parse({
      assetId: "abef-user-pref",
      projectId,
      assetType: "playbook_delta",
      slug: "pref-always-strict",
      nicheBucket: "playbook:conventions",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "user_preference",
        section: "preferences",
        statement: "Prefer strict validation in handlers",
        rationale: "User asked for strict validation",
        priority: 70,
        tokenEstimate: 30
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(l1Skill, { changeReason: "seed_abef_skill" });
    store.upsertAsset(userPrefPlaybook, { changeReason: "seed_abef_pref" });

    // Seed 2 samples in code_cli:handlers (below sampleCount >= 3 threshold)
    store.updateProjectBaseline({ projectId, nicheBucket: "code_cli:handlers", toolCalls: 2, rawTokens: 800, failed: false });
    store.updateProjectBaseline({ projectId, nicheBucket: "code_cli:handlers", toolCalls: 2, rawTokens: 800, failed: false });

    const baseRouter = makeRouterFromConfig(cfg, store);
    const runnerA = new ConsolidationRunner({ store, router: baseRouter, config: cfg, syncMirror: false });

    // Bloated passing episode when sampleCount = 2 -> NO negative transfer!
    const { episode: epUnder3 } = store.ensureImplicitSession({
      sessionId: "sess-abef-under3",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_abef_u3",
      episodeId: epUnder3.episodeId,
      sessionId: epUnder3.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: l1Skill.assetId,
      assetVersion: 1,
      layer: "L1",
      directiveKind: "SkillDispatch",
      injectedTokens: 50,
      tokensSaved: 0,
      ts: now + 5
    });
    store.appendEvents(epUnder3.episodeId, projectId, [
      ...Array.from({ length: 8 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: epUnder3.sessionId,
        turnId: `t-${idx}`,
        actionId: `a-${idx}`,
        timestamp: now + 10 + idx,
        actionCategory: (idx === 0 ? "file_write" : "shell") as "file_write" | "shell",
        hostToolName: idx === 0 ? "Write" : "Bash",
        canonicalAction: idx === 0 ? "file.write" : "shell.exec:npm",
        paramsRedacted: idx === 0 ? { file_path: "src/handlers/a.mjs" } : { command: "npm test" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epUnder3.sessionId,
        turnId: "t-7",
        actionId: "a-7",
        timestamp: now + 20,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 3000
      }
    ]);
    await runnerA.consolidateEpisode(epUnder3.episodeId);
    expect(store.getAsset(l1Skill.assetId)?.negativeTransferCount ?? 0).toBe(0);
    expect(store.listEpisodeInterventions(epUnder3.episodeId)[0]?.outcomeDelta).toBe(1);

    // Now sampleCount === 3 for code_cli:handlers; bloat triggers negative transfer on skill, NEVER on user_preference
    const { episode: epPrefProtected } = store.ensureImplicitSession({
      sessionId: "sess-abef-pref",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_abef_pref",
      episodeId: epPrefProtected.episodeId,
      sessionId: epPrefProtected.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: userPrefPlaybook.assetId,
      assetVersion: 1,
      layer: "L0",
      directiveKind: "WarmStartPacket",
      injectedTokens: 30,
      tokensSaved: 0,
      ts: now + 30
    });
    store.appendEvents(epPrefProtected.episodeId, projectId, [
      ...Array.from({ length: 10 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: epPrefProtected.sessionId,
        turnId: `t-${idx}`,
        actionId: `p-${idx}`,
        timestamp: now + 31 + idx,
        actionCategory: (idx === 0 ? "file_write" : "shell") as "file_write" | "shell",
        hostToolName: idx === 0 ? "Write" : "Bash",
        canonicalAction: idx === 0 ? "file.write" : "shell.exec:npm",
        paramsRedacted: idx === 0 ? { file_path: "src/handlers/b.mjs" } : { command: "npm test" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epPrefProtected.sessionId,
        turnId: "t-9",
        actionId: "p-9",
        timestamp: now + 45,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 5000
      }
    ]);
    await runnerA.consolidateEpisode(epPrefProtected.episodeId);
    expect(store.getAsset(userPrefPlaybook.assetId)?.negativeTransferCount ?? 0).toBe(0);
    expect(store.listEpisodeInterventions(epPrefProtected.episodeId)[0]?.outcomeDelta).toBe(1);

    // Force negativeTransferCount = 3 on user_preference with failCount = 0 -> pruner MUST NOT demote
    store.recordAssetNegativeTransfer(userPrefPlaybook.assetId);
    store.recordAssetNegativeTransfer(userPrefPlaybook.assetId);
    store.recordAssetNegativeTransfer(userPrefPlaybook.assetId);
    const prunePref = pruneNegativeTransferAssets(store, projectId);
    expect(prunePref.demotedIds).not.toContain(userPrefPlaybook.assetId);
    expect(prunePref.archivedIds).not.toContain(userPrefPlaybook.assetId);
    expect(store.getAsset(userPrefPlaybook.assetId)?.status).toBe("active");

    // --- Bug A3: zero-failure active -> proven even when breakEvenRatio < 1.0 ---
    const cleanZeroFailGene = DualLayerAssetSchema.parse({
      assetId: "abef-clean-gene",
      projectId,
      assetType: "strategy_gene",
      slug: "abef-clean-gene",
      nicheBucket: "shell:clean",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Clean gene promotion",
        summary: "Zero-failure active gene promotes on 3 clean hits",
        triggerCategories: ["shell"],
        commandOrActionPatterns: [],
        actionPolicy: { mode: "advise", rule: "Follow convention", verifiedFix: "Pass check" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(cleanZeroFailGene, { changeReason: "seed_clean_gene" });
    recordOutcomeAndTransition(store, cleanZeroFailGene.assetId, { succeeded: true, tokensSaved: 0 });
    recordOutcomeAndTransition(store, cleanZeroFailGene.assetId, { succeeded: true, tokensSaved: 0 });
    const cleanPromoted = recordOutcomeAndTransition(store, cleanZeroFailGene.assetId, {
      succeeded: true,
      tokensSaved: 0
    });
    expect(cleanPromoted?.nextStatus).toBe("proven");

    // --- Bug B1: Gate 5 filter replay anchored canonicalActionRegex + truncated head+tail scaling + error strip rejection ---
    const anchoredFilter = DualLayerAssetSchema.parse({
      assetId: "abef-filter-anchored",
      projectId,
      assetType: "runtime_plugin",
      slug: "filter-diag-trace-abef",
      nicheBucket: "plugin:shell",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Drop TRACE noise on npm run diagnose",
        description: "Drops verbose TRACE heartbeat lines while keeping errors",
        targetActionCategories: ["shell"],
        matchRule: {
          canonicalActionRegex: "^npm run diagnose$",
          minOutputTokens: 400
        },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "^\\[TRACE\\]" }],
        avgTokensSaved: 1200,
        falsePositiveCount: 0
      },
      confidence: 0.9,
      evidenceEpisodeIds: [epPrefProtected.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });

    const diagSnippet = [
      ...Array.from({ length: 12 }, (_, i) => `[TRACE] head tick ${i}`),
      "...[truncated 6000 chars]...",
      ...Array.from({ length: 8 }, (_, i) => `[TRACE] tail tick ${i}`),
      "ERROR [DIAG_CHECKSUM_MISMATCH] expected deadbeef"
    ].join("\n");
    const replayForFilter = [
      {
        episodeId: "rep-other-noisy",
        outcomes: [
          {
            verifierId: "cli_code_git",
            outcome: "verified_pass" as const,
            confidence: 0.9,
            evidenceRef: "ep",
            verifiedAt: now
          }
        ],
        events: [
          {
            type: "AgentAction" as const,
            sessionId: "rep-1",
            turnId: "t1",
            actionId: "r1",
            timestamp: now,
            actionCategory: "shell" as const,
            hostToolName: "Bash",
            canonicalAction: "shell.exec:git",
            paramsRedacted: { command: "git diff" }
          },
          {
            type: "EnvironmentObservation" as const,
            sessionId: "rep-1",
            turnId: "t1",
            actionId: "r1",
            timestamp: now + 1,
            status: "ok" as const,
            exitCode: 0,
            outputSnippetRedacted: Array.from({ length: 30 }, (_, i) => `diff line ${i} foo bar baz qux`).join("\n"),
            rawTokenCount: 900
          }
        ]
      },
      {
        episodeId: "rep-diag-trunc",
        outcomes: [
          {
            verifierId: "cli_code_git",
            outcome: "verified_pass" as const,
            confidence: 0.9,
            evidenceRef: "ep",
            verifiedAt: now
          }
        ],
        events: [
          {
            type: "AgentAction" as const,
            sessionId: "rep-2",
            turnId: "t1",
            actionId: "r2",
            timestamp: now,
            actionCategory: "shell" as const,
            hostToolName: "Bash",
            canonicalAction: "shell.exec:npm",
            paramsRedacted: { command: "npm run diagnose" }
          },
          {
            type: "EnvironmentObservation" as const,
            sessionId: "rep-2",
            turnId: "t1",
            actionId: "r2",
            timestamp: now + 1,
            status: "error" as const,
            exitCode: 1,
            outputSnippetRedacted: diagSnippet,
            rawTokenCount: 2000
          }
        ]
      }
    ];
    const filterGateOk = evaluateAdmissionGates(store, anchoredFilter, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: replayForFilter[1]!.outcomes,
      historicalReplayEpisodes: replayForFilter
    });
    expect(filterGateOk.admitted).toBe(true);

    const errorStrippingFilter = DualLayerAssetSchema.parse({
      ...anchoredFilter,
      assetId: "abef-filter-bad",
      slug: "filter-bad-strip-error",
      portableCore: {
        ...anchoredFilter.portableCore,
        filterPipeline: [{ op: "drop_lines_matching", pattern: ".*" }]
      }
    });
    const filterGateBad = evaluateAdmissionGates(store, errorStrippingFilter, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: replayForFilter[1]!.outcomes,
      historicalReplayEpisodes: replayForFilter
    });
    expect(filterGateBad.admitted).toBe(false);
    expect(filterGateBad.verdicts.find((v) => !v.passed)?.reasonCode).toBe("GATE5_PREDECESSOR_REGRESSION");

    // --- Bug B2 & B3 & Bug E: tail error codes preserved in prompt & failureHistory[0].symptom, passing action downgrades block_recommended -> advise, AND skillAction=create runs even when another skill has coverage failure ---
    const abefRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [
            {
              slug: "diag-checksum-abef",
              nicheDomainTag: "diagnose",
              title: "Verify ledger before diagnose",
              summary: "Initialize sandbox ledger before running node diagnostic scripts.",
              triggerCategories: ["shell"],
              triggerKeywords: ["diagnose"],
              commandOrActionPatterns: ["node tools/"],
              errorSignatures: [],
              symptom: "Diagnostic runner failed with checksum error",
              rootCause: "Sandbox state missing",
              deadEnds: ["Re-running diagnose unchanged"],
              actionMode: "block_recommended",
              rule: "Initialize sandbox before diagnose",
              verifiedFix: "Run init-ledger-sandbox.mjs first",
              suggestedCommand: "node tools/init-ledger-sandbox.mjs --run-tests",
              expectedSignal: "DIAGNOSTICS_OK",
              scopePathPatterns: [],
              isHostOverlayOnly: false,
              hostOverlayGuardrails: [],
              confidence: 0.92
            }
          ],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "create",
          targetSkillSlug: null,
          skillRationale: "New exporter workflow should be created despite unrelated handler skill skip"
        },
        distill_skill: {
          name: "Exporter Creation Workflow",
          slug: "exporter-creation-abef",
          nicheDomainTag: "exporters",
          description: "Create and verify exporter modules in src/exporters",
          whenToUse: ["Adding a new exporter under src/exporters"],
          preconditions: [],
          steps: [
            {
              stepId: "step_exporter",
              order: 1,
              title: "Implement exporter",
              instruction: "Write exporter logic in src/exporters/tsv.mjs",
              matchHints: ["src/exporters"],
              expectedCheck: "File created",
              required: true
            },
            {
              stepId: "step_verify",
              order: 2,
              title: "Verify exporter",
              instruction: "Run npm run diagnose to verify outputs",
              matchHints: ["diagnose"],
              expectedCheck: "DIAGNOSTICS_OK",
              required: true
            }
          ],
          antiPatterns: [],
          verificationChecklist: ["DIAGNOSTICS_OK"],
          scriptedTool: null,
          confidence: 0.9
        }
      }
    });
    const { episode: epAbefStage2 } = store.ensureImplicitSession({
      sessionId: "sess-abef-stage2",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    const longDiagFailure = `${"x".repeat(280)}\nERROR [DIAG_CHECKSUM_MISMATCH] ledger hash wrong`;
    store.appendEvents(epAbefStage2.episodeId, projectId, [
      {
        type: "InterventionTelemetry",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-0",
        timestamp: now + 90,
        interventionId: "int_abef_unrelated_skip",
        assetId: l1Skill.assetId,
        assetVersion: 1,
        layer: "L1",
        injectedTokens: 50,
        coverageSteps: [{ stepId: "step_1", state: "skipped" }]
      },
      {
        type: "AgentAction",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-1",
        actionId: "b-1",
        timestamp: now + 91,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:node",
        paramsRedacted: { command: "node tools/diagnose.mjs" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-1",
        actionId: "b-1",
        timestamp: now + 92,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:diag0001deadbeef",
        outputSnippetRedacted: longDiagFailure,
        rawTokenCount: 150
      },
      {
        type: "AgentAction",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-2",
        actionId: "b-2",
        timestamp: now + 93,
        actionCategory: "file_write",
        hostToolName: "Write",
        canonicalAction: "file.write",
        paramsRedacted: { file_path: "src/exporters/tsv.mjs" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-2",
        actionId: "b-2",
        timestamp: now + 94,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "wrote exporter",
        rawTokenCount: 10
      },
      {
        type: "AgentAction",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-3",
        actionId: "b-3",
        timestamp: now + 95,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:node",
        paramsRedacted: { command: "node tools/diagnose.mjs --fixed" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-3",
        actionId: "b-3",
        timestamp: now + 96,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "DIAGNOSTICS_OK",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-4",
        actionId: "b-4",
        timestamp: now + 97,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epAbefStage2.sessionId,
        turnId: "t-4",
        actionId: "b-4",
        timestamp: now + 98,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 20
      }
    ]);

    const runnerB = new ConsolidationRunner({ store, router: abefRouter, config: cfg, syncMirror: false });
    await runnerB.consolidateEpisode(epAbefStage2.episodeId);

    // Tail error code survived into reflect_plan prompt and gene failureHistory[0].symptom
    const planInv = abefRouter.getMockProvider().invocations.find((i) => i.operation === "reflect_plan");
    expect(planInv?.userPrompt).toContain("DIAG_CHECKSUM_MISMATCH");
    const createdGene = store.getAssetBySlug(projectId, "diag-checksum-abef", "strategy_gene");
    expect(createdGene).toBeDefined();
    expect(createdGene?.portableCore.kind).toBe("strategy_gene");
    if (createdGene?.portableCore.kind === "strategy_gene") {
      // P0-2: b-1 ("node tools/diagnose.mjs") -> b-3 ("node tools/diagnose.mjs --fixed") has a flag delta;
      // distillers strip overlapping broad "node tools/" pattern in favor of scoped parameterGuards, preserving block_recommended!
      expect(createdGene.portableCore.actionPolicy.mode).toBe("block_recommended");
      expect(createdGene.portableCore.parameterGuards.length).toBeGreaterThanOrEqual(1);
      expect(createdGene.portableCore.commandOrActionPatterns).not.toContain("node tools/");
      expect(createdGene.portableCore.failureHistory[0]?.symptom).toContain("DIAG_CHECKSUM_MISMATCH");
    }

    // Companion check: when recovered command is identical with zero flag/env delta, broad `node tools/` still downgrades to `advise`
    const noParamDiffRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        reflect_plan: {
          genes: [
            {
              slug: "diag-same-cmd-downgrade",
              nicheDomainTag: "diag_same",
              title: "Verify ledger before same-command diagnose",
              summary: "Initialize sandbox state before running node diagnostic script unchanged.",
              triggerCategories: ["shell"],
              triggerKeywords: ["diagnose"],
              commandOrActionPatterns: ["node tools/"],
              errorSignatures: [],
              symptom: "Diagnostic script failed before state repair",
              rootCause: "Sandbox file missing",
              deadEnds: ["Re-running without writing file"],
              actionMode: "block_recommended",
              rule: "Ensure state file exists first",
              verifiedFix: "Write state file before running node tools/diagnose.mjs",
              suggestedCommand: null,
              expectedSignal: "DIAGNOSTICS_OK",
              scopePathPatterns: [],
              isHostOverlayOnly: false,
              hostOverlayGuardrails: [],
              confidence: 0.92
            }
          ],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "none",
          targetSkillSlug: null,
          skillRationale: "Gene check only"
        }
      }
    });
    const { episode: epNoParamDiff } = store.ensureImplicitSession({
      sessionId: "sess-abef-no-param-diff",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epNoParamDiff.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epNoParamDiff.sessionId,
        turnId: "t-1",
        actionId: "np-1",
        timestamp: now + 201,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:node",
        paramsRedacted: { command: "node tools/diagnose.mjs" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epNoParamDiff.sessionId,
        turnId: "t-1",
        actionId: "np-1",
        timestamp: now + 202,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:diag_np_err",
        outputSnippetRedacted: "ERROR [DIAG_STATE_MISSING]",
        rawTokenCount: 40
      },
      {
        type: "AgentAction",
        sessionId: epNoParamDiff.sessionId,
        turnId: "t-2",
        actionId: "np-2",
        timestamp: now + 203,
        actionCategory: "file_write",
        hostToolName: "Write",
        canonicalAction: "file.write",
        paramsRedacted: { file_path: "state.json" }
      },
      {
        type: "AgentAction",
        sessionId: epNoParamDiff.sessionId,
        turnId: "t-3",
        actionId: "np-3",
        timestamp: now + 204,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:node",
        paramsRedacted: { command: "node tools/diagnose.mjs" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epNoParamDiff.sessionId,
        turnId: "t-3",
        actionId: "np-3",
        timestamp: now + 205,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "DIAGNOSTICS_OK",
        rawTokenCount: 20
      }
    ]);
    await new ConsolidationRunner({ store, router: noParamDiffRouter, config: cfg, syncMirror: false }).consolidateEpisode(epNoParamDiff.episodeId);
    const downgradedSameCmd = store.getAssetBySlug(projectId, "diag-same-cmd-downgrade", "strategy_gene");
    expect(downgradedSameCmd?.portableCore.kind === "strategy_gene" && downgradedSameCmd.portableCore.actionPolicy.mode).toBe("advise");

    // Bug E: Stage 2 created new skill despite unrelated l1Skill coverage failure!
    expect(abefRouter.getMockProvider().invocations.some((i) => i.operation === "distill_skill")).toBe(true);
    const createdSkill = store.getAssetBySlug(projectId, "exporter-creation-abef", "procedural_skill");
    expect(createdSkill).toBeDefined();

    // --- Bug F: PinPatch tolerance (score within -0.15 of predecessor passes when regressions === 0, >0.15 rejects) ---
    const predSkill = DualLayerAssetSchema.parse({
      assetId: "abef-pred-skill",
      projectId,
      assetType: "procedural_skill",
      slug: "abef-pred-skill",
      nicheBucket: "skill:patch",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Pred Skill",
        slug: "abef-pred-skill",
        description: "Baseline skill within bloat threshold",
        whenToUse: ["Repairing"],
        steps: [
          { stepId: "step_1", order: 1, title: "Step 1", instruction: "Run pnpm test", matchHints: ["pnpm"], required: true },
          { stepId: "step_2", order: 2, title: "Step 2", instruction: "Verify green", matchHints: ["pnpm"], required: true }
        ],
        verificationChecklist: ["exit 0"]
      },
      confidence: 0.9,
      evidenceEpisodeIds: [epAbefStage2.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    // Add extra step text just above 450 tokens (~565 tokens -> bloatPenalty ~0.092 <= 0.15 tolerance)
    const repairedSkill = DualLayerAssetSchema.parse({
      ...predSkill,
      version: 2,
      portableCore: {
        ...(predSkill.portableCore.kind === "procedural_skill" ? predSkill.portableCore : ({} as never)),
        steps: [1, 2, 3].map((order) => ({
          stepId: `step_${order}`,
          order,
          title: `Step ${order}`,
          instruction: `Run pnpm test cleanly ${"detail ".repeat(95)}`,
          matchHints: ["pnpm"],
          required: true
        }))
      }
    });
    const gateOutcomes = [
      {
        verifierId: "cli_code_git",
        outcome: "verified_pass" as const,
        confidence: 0.9,
        evidenceRef: epAbefStage2.episodeId,
        verifiedAt: now
      }
    ];
    const patchWithinTol = evaluateAdmissionGates(store, repairedSkill, {
      predecessor: predSkill,
      isDriftOrPatchRepair: true,
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: gateOutcomes,
      historicalReplayEpisodes: []
    });
    expect(patchWithinTol.admitted).toBe(true);
    expect(patchWithinTol.assignedStatus).toBe("active");

    const overlyBloatedPatch = DualLayerAssetSchema.parse({
      ...repairedSkill,
      portableCore: {
        ...(repairedSkill.portableCore.kind === "procedural_skill" ? repairedSkill.portableCore : ({} as never)),
        steps: [1, 2, 3, 4, 5, 6].map((order) => ({
          stepId: `step_${order}`,
          order,
          title: `Step ${order}`,
          instruction: `Bloated redundant step ${"detail ".repeat(95)}`,
          matchHints: ["pnpm"],
          required: true
        }))
      }
    });
    const patchOverTol = evaluateAdmissionGates(store, overlyBloatedPatch, {
      predecessor: predSkill,
      isDriftOrPatchRepair: true,
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: gateOutcomes,
      historicalReplayEpisodes: []
    });
    expect(patchOverTol.admitted).toBe(false);
    expect(patchOverTol.verdicts.find((v) => !v.passed)?.reasonCode).toBe("GATE5_PREDECESSOR_REGRESSION");
  });

  it("Wave 4 blockers: clamps scriptedTool timeoutMs=60000, unanchors shell canonicalActionRegex, supports multiline ^\\[TRACE\\], and blocks advise->block_recommended promotion when passing actions match", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const projectId = "git:github.com/org/wave4-blockers";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    // 1. Blocker 1: distillContrastiveSkill accepts wire timeoutMs=60000 and clamps scriptedToolSpec.timeoutMs to 30000
    const clampRouter = makeRouterFromConfig(cfg, store, {
      forceOutput: {
        distill_skill: {
          name: "Verify Manifest Build",
          slug: "verify-manifest-build",
          nicheDomainTag: "diagnostics",
          description: "Rebuild manifest and run diagnostics",
          whenToUse: ["Before running npm run diagnose"],
          preconditions: [],
          steps: [
            {
              stepId: "step_rebuild",
              order: 1,
              title: "Rebuild manifest",
              instruction: "Run node tools/env/rebuild-manifest.mjs first",
              matchHints: ["rebuild-manifest.mjs"],
              expectedCheck: "Manifest built",
              required: true
            },
            {
              stepId: "step_diag",
              order: 2,
              title: "Run diagnostics",
              instruction: "Run npm run diagnose",
              matchHints: ["diagnose"],
              expectedCheck: "DIAGNOSTICS_OK",
              required: true
            }
          ],
          antiPatterns: ["Running npm run diagnose without manifest rebuild"],
          verificationChecklist: ["DIAGNOSTICS_OK"],
          scriptedTool: {
            toolName: "rsion_tool_rebuild_manifest",
            description: "Run manifest rebuild script deterministically",
            argvTemplate: ["node", "tools/env/rebuild-manifest.mjs"],
            timeoutMs: 60000
          },
          confidence: 0.91
        }
      }
    });
    const clampBundle = {
      episodeId: "ep-w4-clamp",
      projectId,
      sessionId: "sess-w4-clamp",
      hostId: "claude-code",
      scope: { projectId, resolverType: "git_repo" as const, driftAnchors: {} },
      policyKey: pk,
      events: [
        {
          type: "AgentAction" as const,
          sessionId: "sess-w4-clamp",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell" as const,
          hostToolName: "Bash",
          canonicalAction: "shell.exec:node",
          paramsRedacted: { command: "node tools/env/rebuild-manifest.mjs && npm run diagnose" }
        },
        {
          type: "EnvironmentObservation" as const,
          sessionId: "sess-w4-clamp",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          status: "ok" as const,
          exitCode: 0,
          outputSnippetRedacted: "DIAGNOSTICS_OK",
          rawTokenCount: 20
        }
      ]
    };
    const clampDistill = await distillContrastiveSkill({
      router: clampRouter,
      episode: clampBundle,
      analysis: analyzeEpisodeFriction(clampBundle.events, []),
      outcomes: [
        {
          verifierId: "cli_code_git",
          outcome: "verified_pass",
          confidence: 0.9,
          evidenceRef: "ep-w4-clamp",
          verifiedAt: now
        }
      ],
      policyKey: pk,
      driftAnchors: {},
      allowedScriptedToolBinaries: ["node", "pnpm", "npm"]
    });
    expect(clampDistill.candidates).toHaveLength(1);
    const skillCore = clampDistill.candidates[0]!.portableCore;
    expect(skillCore.kind).toBe("procedural_skill");
    if (skillCore.kind === "procedural_skill") {
      expect(skillCore.scriptedToolSpec?.timeoutMs).toBe(30_000);
    }

    // 2. Blocker 2: sanitizeFilterPluginWire unanchors command regexes (preserving shell.exec anchors),
    // and Gate 5 admission compiles actionRe/contentRe with "im" so ^[TRACE] matches on line 2+
    const unanchored = sanitizeFilterPluginWire({
      slug: "diag-trace-trimmer",
      title: "Trim TRACE lines on diagnose",
      description: "Drops [TRACE] lines cleanly",
      targetActionCategories: ["shell"],
      canonicalActionRegex: "^npm run diagnose$",
      minOutputTokens: 400,
      contentSignatureRegex: "^\\[TRACE\\]",
      filterPipeline: [
        {
          op: "drop_lines_matching",
          pattern: "^\\[TRACE\\]",
          maxRepeat: null,
          contextLines: null,
          head: null,
          tail: null,
          fields: null,
          maxTokens: null
        }
      ],
      confidence: 0.9
    });
    expect(unanchored.canonicalActionRegex).toBe("npm run diagnose");

    const preserveExecAnchor = sanitizeFilterPluginWire({
      slug: "exec-anchor-filter",
      title: "Trim npm shell exec",
      description: "Keeps explicit shell.exec anchor intact",
      targetActionCategories: ["shell"],
      canonicalActionRegex: "^shell\\.exec:npm$",
      minOutputTokens: 400,
      contentSignatureRegex: null,
      filterPipeline: [],
      confidence: 0.85
    });
    expect(preserveExecAnchor.canonicalActionRegex).toBe("^shell\\.exec:npm$");

    const multilinePlugin = DualLayerAssetSchema.parse({
      assetId: "w4-multiline-filter",
      projectId,
      assetType: "runtime_plugin",
      slug: "w4-multiline-filter",
      nicheBucket: "plugin:shell",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Multiline TRACE filter",
        description: "Matches [TRACE] starting on line 2+",
        targetActionCategories: ["shell"],
        matchRule: {
          canonicalActionRegex: unanchored.canonicalActionRegex ?? undefined,
          minOutputTokens: 400,
          contentSignatureRegex: "^\\[TRACE\\]"
        },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "^\\[TRACE\\]" }],
        avgTokensSaved: 1000,
        falsePositiveCount: 0
      },
      confidence: 0.9,
      evidenceEpisodeIds: ["ep-w4-clamp"],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    const multilineReplay = [
      {
        episodeId: "rep-multiline-chained",
        outcomes: [
          {
            verifierId: "cli_code_git",
            outcome: "verified_pass" as const,
            confidence: 0.9,
            evidenceRef: "ep",
            verifiedAt: now
          }
        ],
        events: [
          {
            type: "AgentAction" as const,
            sessionId: "rep-m",
            turnId: "t1",
            actionId: "m1",
            timestamp: now,
            actionCategory: "shell" as const,
            hostToolName: "Bash",
            canonicalAction: "shell.exec:node",
            paramsRedacted: { command: "node tools/env/rebuild-manifest.mjs && npm run diagnose" }
          },
          {
            type: "EnvironmentObservation" as const,
            sessionId: "rep-m",
            turnId: "t1",
            actionId: "m1",
            timestamp: now + 1,
            status: "ok" as const,
            exitCode: 0,
            outputSnippetRedacted: [
              "DIAGNOSTICS_START",
              ...Array.from({ length: 18 }, (_, i) => `[TRACE] line ${i}`),
              "DIAGNOSTICS_OK"
            ].join("\n"),
            rawTokenCount: 1800
          }
        ]
      }
    ];
    const multilineAdmission = evaluateAdmissionGates(store, multilinePlugin, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: multilineReplay[0]!.outcomes,
      historicalReplayEpisodes: multilineReplay
    });
    expect(multilineAdmission.admitted).toBe(true);

    // 3. Blocker 3: passing `status === "ok"` action across project episodes prevents advise -> block_recommended promotion
    // and rejects/downgrades block_recommended on recovery episodes containing a matching `status === "ok"` action
    const { episode: epPassingMode } = store.ensureImplicitSession({
      sessionId: "sess-w4-passing-mode",
      projectId,
      hostId: "claude-code",
      policyKey: pk
    });
    store.appendEvents(epPassingMode.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epPassingMode.sessionId,
        turnId: "t1",
        actionId: "pm1",
        timestamp: now + 10,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "LEDGER_TEST_MODE=isolated npm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epPassingMode.sessionId,
        turnId: "t1",
        actionId: "pm1",
        timestamp: now + 11,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed (5)",
        rawTokenCount: 30
      }
    ]);
    store.setEpisodeOutcome(epPassingMode.episodeId, "verified_pass", 0.95);

    const adviseGeneMatchingOk = DualLayerAssetSchema.parse({
      assetId: "w4-advise-keep",
      projectId,
      assetType: "strategy_gene",
      slug: "w4-advise-keep",
      nicheBucket: "shell:mode",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Verify LEDGER_TEST_MODE context",
        summary: "LEDGER_TEST_MODE=isolated works after sandbox init",
        triggerCategories: ["shell"],
        commandOrActionPatterns: ["\\bLEDGER_TEST_MODE=isolated\\b"],
        actionPolicy: {
          mode: "advise",
          rule: "Ensure sandbox exists before isolated tests",
          verifiedFix: "Run init-ledger-sandbox.mjs then LEDGER_TEST_MODE=isolated npm test"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.9,
      evidenceEpisodeIds: [epPassingMode.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(adviseGeneMatchingOk, { changeReason: "seed_w4_gene" });

    recordOutcomeAndTransition(store, adviseGeneMatchingOk.assetId, { succeeded: true, tokensSaved: 350 });
    recordOutcomeAndTransition(store, adviseGeneMatchingOk.assetId, { succeeded: true, tokensSaved: 350 });
    const promoResult = recordOutcomeAndTransition(store, adviseGeneMatchingOk.assetId, {
      succeeded: true,
      tokensSaved: 350
    });
    expect(promoResult?.nextStatus).toBe("proven");
    // Must stay "advise" — NOT promoted to block_recommended because epPassingMode had status === "ok" match!
    expect(
      promoResult?.asset.portableCore.kind === "strategy_gene" &&
        promoResult.asset.portableCore.actionPolicy.mode
    ).toBe("advise");

    // And Gate 5 rejects `block_recommended` if historical passing recovery episode also had a `status === "ok"` matching action
    const falseBlockGene = DualLayerAssetSchema.parse({
      ...adviseGeneMatchingOk,
      assetId: "w4-false-block",
      slug: "w4-false-block",
      status: "candidate",
      portableCore: {
        ...(adviseGeneMatchingOk.portableCore.kind === "strategy_gene"
          ? adviseGeneMatchingOk.portableCore
          : ({} as never)),
        actionPolicy: {
          mode: "block_recommended",
          rule: "Ensure sandbox exists",
          verifiedFix: "Run init-ledger-sandbox.mjs"
        }
      }
    });
    const recoveryEpWithOkMatch = {
      episodeId: "rep-recovery-ok-match",
      outcomes: [
        {
          verifierId: "cli_code_git",
          outcome: "verified_pass" as const,
          confidence: 0.9,
          evidenceRef: "ep",
          verifiedAt: now
        }
      ],
      events: [
        {
          type: "AgentAction" as const,
          sessionId: "rep-r",
          turnId: "t1",
          actionId: "r1",
          timestamp: now,
          actionCategory: "shell" as const,
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm test" }
        },
        {
          type: "EnvironmentObservation" as const,
          sessionId: "rep-r",
          turnId: "t1",
          actionId: "r1",
          timestamp: now + 1,
          status: "error" as const,
          exitCode: 1,
          errorSignature: "shell:err01",
          outputSnippetRedacted: "FAILED",
          rawTokenCount: 20
        },
        ...store.getEpisodeEvents(epPassingMode.episodeId)
      ]
    };
    const falseBlockReport = evaluateAdmissionGates(store, falseBlockGene, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: recoveryEpWithOkMatch.outcomes,
      historicalReplayEpisodes: [recoveryEpWithOkMatch]
    });
    expect(falseBlockReport.admitted).toBe(false);
    expect(falseBlockReport.verdicts.find((v) => !v.passed)?.reasonCode).toBe("GATE5_PREDECESSOR_REGRESSION");
  });

  it("nullifies incidental filter canonicalActionRegex, fast-tracks scriptedTool skills in 2+1 hits, and preserves user_preference on file drift", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/pillar1-tests";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: { "file:package.json": "sha256:aaa" } });

    // 1. Incidental command regexes (`ls`, `ls -la`, `^shell\.exec:cd$`) become null while real patterns stay
    for (const badPat of ["ls", "ls -la", "^shell\\.exec:cd$", "cat"]) {
      const sanitized = sanitizeFilterPluginWire({
        slug: "incidental-filter",
        title: "Filter trace logs",
        description: "Drops TRACE lines",
        targetActionCategories: ["shell"],
        canonicalActionRegex: badPat,
        minOutputTokens: 500,
        contentSignatureRegex: "\\[TRACE\\]",
        filterPipeline: [],
        confidence: 0.9
      });
      expect(sanitized.canonicalActionRegex).toBeNull();
    }

    // 2. Fast-track scriptedToolSpec skill: active -> proven at hit 2, proven -> scripted_tool at hit 3
    const scriptedSkill = DualLayerAssetSchema.parse({
      assetId: "sk-fasttrack",
      projectId,
      assetType: "procedural_skill",
      slug: "fasttrack-verify",
      nicheBucket: "skill:verify",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Fast Verify",
        slug: "fasttrack-verify",
        description: "Run deterministic verify script",
        whenToUse: ["When verifying"],
        steps: [
          { stepId: "step_1", order: 1, title: "Write", instruction: "Edit target", matchHints: ["write"], required: true },
          { stepId: "step_2", order: 2, title: "Verify", instruction: "Call rsion_tool_fast_ver", matchHints: ["node"], required: true }
        ],
        verificationChecklist: ["exit 0"],
        scriptedToolSpec: {
          toolName: "rsion_tool_fast_ver",
          description: "Run node -e pass",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          runnerType: "argv_command",
          argvTemplate: ["node", "--version"],
          timeoutMs: 5000
        }
      },
      confidence: 0.88,
      driftAnchorSnapshot: { "file:package.json": "sha256:aaa" },
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(scriptedSkill, { changeReason: "seed" });
    const h1 = recordOutcomeAndTransition(store, scriptedSkill.assetId, { succeeded: true, tokensSaved: 300 });
    expect(h1?.nextStatus).toBe("active");
    const h2 = recordOutcomeAndTransition(store, scriptedSkill.assetId, { succeeded: true, tokensSaved: 300 });
    expect(h2?.nextStatus).toBe("proven");
    const h3 = recordOutcomeAndTransition(store, scriptedSkill.assetId, { succeeded: true, tokensSaved: 300 });
    expect(h3?.nextStatus).toBe("scripted_tool");

    // Non-scripted skill still waits until hit 3 for proven
    const regularSkill = DualLayerAssetSchema.parse({
      assetId: "sk-regular-3hit",
      projectId,
      assetType: "procedural_skill",
      slug: "regular-skill",
      nicheBucket: "skill:reg",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Regular Skill",
        slug: "regular-skill",
        description: "Regular multi-step",
        whenToUse: ["Regular work"],
        steps: [
          { stepId: "step_1", order: 1, title: "Step A", instruction: "Run Step A", matchHints: ["bash"], required: true },
          { stepId: "step_2", order: 2, title: "Step B", instruction: "Run Step B", matchHints: ["bash"], required: true }
        ],
        verificationChecklist: ["ok"]
      },
      confidence: 0.88,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(regularSkill, { changeReason: "seed" });
    recordOutcomeAndTransition(store, regularSkill.assetId, { succeeded: true, tokensSaved: 300 });
    expect(recordOutcomeAndTransition(store, regularSkill.assetId, { succeeded: true, tokensSaved: 300 })?.nextStatus).toBe("active");
    expect(recordOutcomeAndTransition(store, regularSkill.assetId, { succeeded: true, tokensSaved: 300 })?.nextStatus).toBe("proven");

    // 3. checkAndMarkDrift protects user_preference while marking scriptedSkill suspect
    const userPref = DualLayerAssetSchema.parse({
      assetId: "pb-user-pref-keep",
      projectId,
      assetType: "playbook_delta",
      slug: "user-pref-keep",
      nicheBucket: "playbook:preferences",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "user_preference",
        section: "preferences",
        statement: "Always format summaries in Markdown tables",
        rationale: "User preference",
        priority: 90,
        tokenEstimate: 12
      },
      confidence: 0.9,
      driftAnchorSnapshot: { "file:package.json": "sha256:aaa" },
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(userPref, { changeReason: "seed" });

    const sweep = checkAndMarkDrift(store, projectId, { "file:package.json": "sha256:bbb" });
    expect(sweep.markedSuspectIds).toContain(scriptedSkill.assetId);
    expect(sweep.markedSuspectIds).not.toContain(userPref.assetId);
    expect(store.getAsset(userPref.assetId)?.status).toBe("active");
  });

  it("preserves tail user preferences in compact prompts, detects repetitive noise at >=1200 tok, and skips redundant Tier2 create on smooth repeats", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const observedPrompts: string[] = [];
    const tier2Ops: string[] = [];
    const router = makeRouterFromConfig(cfg, store, {
      onInvoke(req) {
        if (req.operation === "reflect_plan") observedPrompts.push(req.userPrompt);
        if (req.tier === "tier2") tier2Ops.push(req.operation);
      },
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "create",
          targetSkillSlug: null,
          skillRationale: "Try creating another skill"
        }
      }
    });
    const projectId = "git:github.com/org/wave2-tests";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    const { episode } = store.ensureImplicitSession({ sessionId: "sess-w2-pref", projectId, hostId: "pi", policyKey: pk });

    // 1. Long prompt (>450 chars) with permanent team preferences at the tail -> must NOT be truncated out!
    const longTaskPrefix = "Please implement endpoint audit_export in services/compliance/src/endpoints/audit-export.mjs exporting handle_audit_export(req), wire it in router.mjs, add fixtures/endpoints.json, and run npm test cleanly across the compliance suite. ".repeat(2);
    const tailPreference = "PERMANENT PROJECT PREFERENCE: always include // @compliance: SOC2-AUDIT-V2 header and Markdown | Field | Value | summary table.";
    const steerEv: CanonicalEvent = {
      type: "UserIntentOrSteering",
      sessionId: "sess-w2-pref",
      turnId: "t1",
      timestamp: now,
      textRedacted: `${longTaskPrefix}${tailPreference}`,
      steeringSignal: "correction"
    };
    const passOut = {
      type: "ExternalOutcome" as const,
      sessionId: "sess-w2-pref",
      episodeId: episode.episodeId,
      verifierId: "cli_code_git",
      outcome: "verified_pass" as const,
      confidence: 0.95,
      evidence: {},
      timestamp: now + 5
    };
    const analysisPref = analyzeEpisodeFriction([steerEv], [passOut]);
    await planEpisodeReflection({
      router,
      episode: {
        episodeId: episode.episodeId,
        projectId,
        sessionId: "sess-w2-pref",
        hostId: "pi",
        scope: { projectId, resolverType: "git_repo", driftAnchors: {} },
        policyKey: pk,
        events: [steerEv]
      },
      analysis: analysisPref,
      outcomes: [passOut],
      policyKey: pk,
      driftAnchors: {},
      existingPlaybookStatements: []
    });
    expect(observedPrompts[0]).toContain("SOC2-AUDIT-V2");
    expect(observedPrompts[0]).toContain("| Field | Value |");

    // 2. Repetitive 25-line trace flood at rawTokenCount=1800 triggers hasOversizedNoisyOutput,
    // while 1-line "Tests 5 passed (5)" at rawTokenCount=3000 stays false
    const repetitiveLines = Array.from({ length: 25 }, () => "[TRACE] [pool-worker] status=ok").join("\n");
    const noisyAnalysis = analyzeEpisodeFriction(
      [
        {
          type: "AgentAction",
          sessionId: "s-n",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm run ops:diagnose | head -100" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s-n",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: repetitiveLines,
          rawTokenCount: 1800
        }
      ],
      [passOut]
    );
    expect(noisyAnalysis.hasOversizedNoisyOutput).toBe(true);

    const singleLine3k = analyzeEpisodeFriction(
      [
        {
          type: "AgentAction",
          sessionId: "s-1l",
          turnId: "t1",
          actionId: "a1",
          timestamp: now,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm test" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "s-1l",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Tests 5 passed (5)",
          rawTokenCount: 3000
        }
      ],
      [passOut]
    );
    expect(singleLine3k.hasOversizedNoisyOutput).toBe(false);

    // 3. Skip redundant Tier 2 `create` when an active skill exists & episode has 0 error/correction/noise friction
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "sk-existing-w2",
        projectId,
        assetType: "procedural_skill",
        slug: "existing-w2-skill",
        nicheBucket: "skill:w2",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Existing W2",
          slug: "existing-w2-skill",
          description: "Already distilled skill",
          whenToUse: ["When running tests"],
          steps: [
            { stepId: "step_1", order: 1, title: "Write", instruction: "Write file", matchHints: ["write"], required: true },
            { stepId: "step_2", order: 2, title: "Test", instruction: "Run npm test", matchHints: ["npm test"], required: true }
          ],
          verificationChecklist: ["exit 0"]
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    const { episode: smoothEp } = store.ensureImplicitSession({
      sessionId: "sess-w2-smooth",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.appendEvents(smoothEp.episodeId, projectId, [
      ...Array.from({ length: 5 }, (_, idx) => ({
        type: "AgentAction" as const,
        sessionId: "sess-w2-smooth",
        turnId: `t-${idx}`,
        actionId: `a-${idx}`,
        timestamp: now + 10 + idx,
        actionCategory: "shell" as const,
        hostToolName: "Bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm test" }
      })),
      {
        type: "InterventionTelemetry",
        sessionId: "sess-w2-smooth",
        turnId: "t-4",
        timestamp: now + 18,
        interventionId: "int_w2_smooth",
        assetId: "sk-existing-w2",
        assetVersion: 1,
        layer: "L1",
        injectedTokens: 80,
        coverageSteps: [
          { stepId: "step_1", state: "followed" },
          { stepId: "step_2", state: "followed" }
        ]
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-w2-smooth",
        turnId: "t-4",
        actionId: "a-4",
        timestamp: now + 20,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "PASS",
        rawTokenCount: 20
      }
    ]);
    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    await runner.consolidateEpisode(smoothEp.episodeId);
    expect(tier2Ops).toHaveLength(0);
  });

  it("enables need_playbook on clean multi-step verified passes, keeps tail events over 40 actions, and selectively preserves non-proven arch playbooks across drift", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig();
    const observedPrompts: string[] = [];
    const router = makeRouterFromConfig(cfg, store, {
      onInvoke(req) {
        if (req.operation === "reflect_plan") observedPrompts.push(req.userPrompt);
      },
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "none",
          targetSkillSlug: null,
          skillRationale: "Playbook delta sufficient"
        }
      }
    });

    const projectId = "git:github.com/pytest-dev/pytest";
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    // 1. Clean multi-step episode (50 events, 0 errors, verified_pass) triggers need_playbook=true and preserves tail events
    const events: CanonicalEvent[] = [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-cl-multistep",
        turnId: "t-0",
        timestamp: now,
        textRedacted: "Fix capture.py DontReadFromInput issue",
        steeringSignal: "neutral"
      }
    ];
    for (let i = 1; i <= 46; i++) {
      events.push({
        type: "AgentAction",
        sessionId: "sess-cl-multistep",
        turnId: `t-${i}`,
        actionId: `act-${i}`,
        timestamp: now + i,
        actionCategory: i === 46 ? "shell" : "file_read",
        hostToolName: i === 46 ? "Bash" : "Read",
        canonicalAction: i === 46 ? "shell.exec:pytest" : "file.read",
        paramsRedacted:
          i === 46
            ? { command: "pytest testing/test_capture.py -k FINAL_MARKER_TEST" }
            : { path: `src/_pytest/step_${i}.py` }
      });
    }
    events.push({
      type: "EnvironmentObservation",
      sessionId: "sess-cl-multistep",
      turnId: "t-46",
      actionId: "act-46",
      timestamp: now + 47,
      status: "ok",
      exitCode: 0,
      outputSnippetRedacted: "5 passed in 0.12s",
      rawTokenCount: 15
    });
    const passOut = {
      type: "ExternalOutcome" as const,
      sessionId: "sess-cl-multistep",
      episodeId: "ep-cl-multi",
      verifierId: "cli_code_git",
      outcome: "verified_pass" as const,
      confidence: 0.95,
      evidence: {},
      timestamp: now + 48
    };
    const analysis = analyzeEpisodeFriction(events, [passOut]);
    expect(analysis.isMultiStepVerified).toBe(true);
    expect(analysis.hasErrorRecovery).toBe(false);

    await planEpisodeReflection({
      router,
      episode: {
        episodeId: "ep-cl-multi",
        projectId,
        sessionId: "sess-cl-multistep",
        hostId: "pi",
        scope: { projectId, resolverType: "git_repo", driftAnchors: {} },
        policyKey: pk,
        events
      },
      analysis,
      outcomes: [passOut],
      policyKey: pk,
      driftAnchors: {},
      existingPlaybookStatements: []
    });

    expect(observedPrompts).toHaveLength(1);
    expect(observedPrompts[0]).toContain("<need_playbook>true</need_playbook>");
    expect(observedPrompts[0]).toContain("middle events omitted");
    expect(observedPrompts[0]).toContain("FINAL_MARKER_TEST");

    // 2. Selective drift check: active arch playbook & advisory gene survive pyproject.toml drift;
    //    commands playbook & block_recommended gene become suspect.
    const archPb = DualLayerAssetSchema.parse({
      assetId: "pb-arch-keep",
      projectId,
      assetType: "playbook_delta",
      slug: "arch-capture-map",
      nicheBucket: "arch:capture",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "src/_pytest/capture.py houses SysCapture and DontReadFromInput",
        rationale: "Verified fix",
        priority: 75,
        tokenEstimate: 16,
        verifiedEvidenceRef: { episodeId: "ep-cl-multi", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.85,
      driftAnchorSnapshot: { "file:pyproject.toml": "sha256:v1" },
      createdAt: now,
      updatedAt: now
    });
    const adviseGene = DualLayerAssetSchema.parse({
      assetId: "gene-advise-keep",
      projectId,
      assetType: "strategy_gene",
      slug: "advise-pytest-k",
      nicheBucket: "shell:pytest",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Use capture.py binary check",
        summary: "Verify binary streams in SysCapture",
        triggerCategories: ["shell"],
        actionPolicy: { mode: "advise", rule: "Check encoding attr", verifiedFix: "Pass encoding check" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "pytest passed" }
      },
      confidence: 0.8,
      driftAnchorSnapshot: { "file:pyproject.toml": "sha256:v1" },
      createdAt: now,
      updatedAt: now
    });
    const cmdPb = DualLayerAssetSchema.parse({
      assetId: "pb-cmd-suspect",
      projectId,
      assetType: "playbook_delta",
      slug: "cmd-tox-old",
      nicheBucket: "commands:test",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "Run tox -e py37 for unit tests",
        rationale: "Verified command",
        priority: 80,
        tokenEstimate: 14,
        verifiedEvidenceRef: { episodeId: "ep-cl-multi", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.85,
      driftAnchorSnapshot: { "file:pyproject.toml": "sha256:v1" },
      createdAt: now,
      updatedAt: now
    });
    const blockGene = DualLayerAssetSchema.parse({
      assetId: "gene-block-suspect",
      projectId,
      assetType: "strategy_gene",
      slug: "block-bad-flag",
      nicheBucket: "shell:pytest",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Block obsolete pytest flag",
        summary: "Reject deprecated flag",
        triggerCategories: ["shell"],
        commandOrActionPatterns: ["--deprecated-v1"],
        actionPolicy: { mode: "block_recommended", rule: "Avoid --deprecated-v1", verifiedFix: "Use --strict-markers" },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "pytest passed" }
      },
      confidence: 0.9,
      driftAnchorSnapshot: { "file:pyproject.toml": "sha256:v1" },
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(archPb, { changeReason: "seed" });
    store.upsertAsset(adviseGene, { changeReason: "seed" });
    store.upsertAsset(cmdPb, { changeReason: "seed" });
    store.upsertAsset(blockGene, { changeReason: "seed" });

    const sweep = checkAndMarkDrift(store, projectId, { "file:pyproject.toml": "sha256:v2" });
    expect(sweep.markedSuspectIds).not.toContain("pb-arch-keep");
    expect(sweep.markedSuspectIds).not.toContain("gene-advise-keep");
    expect(sweep.markedSuspectIds).toContain("pb-cmd-suspect");
    expect(sweep.markedSuspectIds).toContain("gene-block-suspect");
    expect(store.getAsset("pb-arch-keep")?.status).toBe("active");
    expect(store.getAsset("gene-advise-keep")?.status).toBe("active");
    expect(store.getAsset("pb-cmd-suspect")?.status).toBe("suspect");
    expect(store.getAsset("gene-block-suspect")?.status).toBe("suspect");

    // 3. Unrelated L0-only playbook_delta is NOT penalized when a different subsystem episode fails,
    //    whereas an overlapping L0 playbook OR an L1-injected asset IS penalized.
    const { episode: epPathlibFail } = store.ensureImplicitSession({
      sessionId: "sess-l0-unrelated",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    const capPb = DualLayerAssetSchema.parse({
      assetId: "pb-l0-capture-unrel",
      projectId,
      assetType: "playbook_delta",
      slug: "capture-encodedfile-invariant",
      nicheBucket: "arch:capture",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "src/_pytest/capture.py owns EncodedFile; verify with testing/test_capture.py via pytest",
        rationale: "Verified fix",
        priority: 75,
        tokenEstimate: 18,
        verifiedEvidenceRef: { episodeId: "ep-cl-multi", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const pathPb = DualLayerAssetSchema.parse({
      ...capPb,
      assetId: "pb-l0-pathlib-overlap",
      slug: "pathlib-unique-invariant",
      nicheBucket: "arch:pathlib",
      portableCore: {
        ...capPb.portableCore,
        kind: "playbook_delta",
        statement: "src/_pytest/pathlib.py owns unique_path; verify with testing/test_conftest.py"
      }
    });
    const l1Gene = DualLayerAssetSchema.parse({
      ...adviseGene,
      assetId: "gene-l1-fail-track",
      slug: "l1-fail-track"
    });
    store.upsertAsset(capPb, { changeReason: "seed" });
    store.upsertAsset(pathPb, { changeReason: "seed" });
    store.upsertAsset(l1Gene, { changeReason: "seed" });

    store.appendEvents(epPathlibFail.episodeId, projectId, [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess-l0-unrelated",
        turnId: "t1",
        timestamp: now + 100,
        textRedacted: "Fix src/_pytest/pathlib.py unique_path"
      },
      {
        type: "AgentAction",
        sessionId: "sess-l0-unrelated",
        turnId: "t1",
        actionId: "a-fail",
        timestamp: now + 110,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pytest",
        paramsRedacted: { command: "pytest testing/test_conftest.py" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess-l0-unrelated",
        turnId: "t1",
        actionId: "a-fail",
        timestamp: now + 120,
        status: "error",
        exitCode: 1,
        outputSnippetRedacted: "2 failed in test_conftest.py",
        rawTokenCount: 25
      }
    ]);
    for (const rec of [
      {
        interventionId: "int_l0_cap",
        episodeId: epPathlibFail.episodeId,
        sessionId: "sess-l0-unrelated",
        projectId,
        hostId: "pi",
        assetId: capPb.assetId,
        assetVersion: 1,
        layer: "L0" as const,
        directiveKind: "WarmStartPacket" as const,
        injectedTokens: 20,
        tokensSaved: 0,
        ts: now + 101
      },
      {
        interventionId: "int_l0_path",
        episodeId: epPathlibFail.episodeId,
        sessionId: "sess-l0-unrelated",
        projectId,
        hostId: "pi",
        assetId: pathPb.assetId,
        assetVersion: 1,
        layer: "L0" as const,
        directiveKind: "WarmStartPacket" as const,
        injectedTokens: 20,
        tokensSaved: 0,
        ts: now + 102
      },
      {
        interventionId: "int_l1_gene",
        episodeId: epPathlibFail.episodeId,
        sessionId: "sess-l0-unrelated",
        projectId,
        hostId: "pi",
        assetId: l1Gene.assetId,
        assetVersion: 1,
        layer: "L1" as const,
        directiveKind: "WarmStartPacket" as const,
        injectedTokens: 20,
        tokensSaved: 0,
        ts: now + 103
      }
    ]) {
      store.recordIntervention(rec);
    }

    const l0Runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    await l0Runner.consolidateEpisode(epPathlibFail.episodeId);
    expect(store.getAsset(capPb.assetId)?.failCount).toBe(0);
    expect(store.getAsset(capPb.assetId)?.status).toBe("active");
    expect(store.getAsset(pathPb.assetId)?.failCount).toBe(1);
    expect(store.getAsset(l1Gene.assetId)?.failCount).toBe(1);
  });

  it("skips Stage-2 Tier-2 distill_skill on tier1 episodes, skips warm covered cloud reflection at $0, avoids duplicate filters, avoids unrelated query.py negative-transfer, and directly promotes scripted_tool at 3 hits", async () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "opt-b1.db"), { role: "worker", rsionHome: home }));
    const cfg = makeMockConfig({
      reflection: {
        tier1: RsionConfigSchema.parse({}).reflection.tier1,
        tier2: RsionConfigSchema.parse({}).reflection.tier2,
        frictionThresholdTier1: 20,
        frictionThresholdTier2: 55
      }
    });
    const router = makeRouterFromConfig(cfg, store);
    const projectId = "git:github.com/org/opt-b1";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    // 1. Direct promotion from active -> scripted_tool at hitCount === 3 (0 fails, valid scriptedToolSpec)
    const activeScripted = DualLayerAssetSchema.parse({
      assetId: "skill-direct-scripted",
      projectId,
      assetType: "procedural_skill",
      slug: "direct-script-check",
      nicheBucket: "skill:direct",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Direct Scripted Check",
        slug: "direct-script-check",
        description: "Verify build via node",
        whenToUse: ["Verify build"],
        steps: [
          { stepId: "step_1", order: 1, title: "Check", instruction: "Run node -v", matchHints: ["node"], required: true },
          { stepId: "step_2", order: 2, title: "Done", instruction: "Confirm exit 0", matchHints: ["node"], required: true }
        ],
        verificationChecklist: ["exit 0"],
        scriptedToolSpec: {
          toolName: "rsion_tool_direct_node_check",
          description: "Run node -v",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          runnerType: "argv_command",
          argvTemplate: ["node", "-v"],
          timeoutMs: 5000
        }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertProject({ projectId, resolverType: "git_repo" });
    store.upsertAsset(activeScripted, { changeReason: "seed_direct" });
    recordOutcomeAndTransition(store, activeScripted.assetId, { succeeded: true, tokensSaved: 200 });
    recordOutcomeAndTransition(store, activeScripted.assetId, { succeeded: true, tokensSaved: 200 });
    expect(store.getAsset(activeScripted.assetId)?.status).toBe("proven"); // fastTrack @ 2 hits
    // Also test direct active -> scripted_tool when hitting 3 from active directly:
    const activeScripted2 = DualLayerAssetSchema.parse({
      ...activeScripted,
      assetId: "skill-direct-scripted-2",
      slug: "direct-script-check-2",
      nicheBucket: "skill:direct2",
      hitCount: 2,
      successCount: 2,
      failCount: 0,
      status: "active"
    });
    store.upsertAsset(activeScripted2, { changeReason: "seed_direct_2" });
    const directRes = recordOutcomeAndTransition(store, activeScripted2.assetId, {
      succeeded: true,
      tokensSaved: 200
    });
    expect(directRes?.nextStatus).toBe("scripted_tool");

    // 2. Stage-1 reflect_plan marks <need_skill>false</need_skill> on tier1 episodes (5+ actions pass -> score 30 < 55) and instructs Rule 4 'none'
    const { episode: epTier1 } = store.ensureImplicitSession({
      sessionId: "sess-tier1-no-skill",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.appendEvents(epTier1.episodeId, projectId, [
      ...Array.from({ length: 5 }, (_, i) => ({
        type: "AgentAction" as const,
        sessionId: epTier1.sessionId,
        turnId: `t-${i}`,
        actionId: `a-t1-${i}`,
        timestamp: now + 10 + i,
        actionCategory: "shell" as const,
        hostToolName: "bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "npx vitest run test/billing.test.ts" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epTier1.sessionId,
        turnId: "t-4",
        actionId: "a-t1-4",
        timestamp: now + 20,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "1 passed (1)",
        rawTokenCount: 25
      }
    ]);
    const runner = new ConsolidationRunner({ store, router, config: cfg, syncMirror: false });
    const tier1Res = await runner.consolidateEpisode(epTier1.episodeId);
    expect(tier1Res.reflectionState).toBe("completed");
    const tier1Ledger = store.db
      .prepare("SELECT operation FROM cost_ledger WHERE episode_id = ?")
      .all(epTier1.episodeId) as Array<{ operation: string }>;
    expect(tier1Ledger.map((r) => r.operation)).toContain("reflect_plan");
    expect(tier1Ledger.map((r) => r.operation)).not.toContain("distill_skill");
    const tier1PlanInv = router.getMockProvider().invocations.find((i) => i.operation === "reflect_plan");
    expect(tier1PlanInv?.userPrompt).toContain("<need_skill>false</need_skill>");
    expect(tier1PlanInv?.systemPrompt).toContain("when <need_skill>false</need_skill>");
    expect(tier1PlanInv?.systemPrompt).toContain("ALWAYS set skillAction='none'");

    // 3. Episode with L2 ObservationTransform saving >= 100 tokens skips duplicate filter synthesis
    const existingFilter = DualLayerAssetSchema.parse({
      assetId: "plugin-existing-filter",
      projectId,
      assetType: "runtime_plugin",
      slug: "existing-info-filter",
      nicheBucket: "filter:shell",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Strip INFO noise",
        description: "Filter repetitive INFO chunks while keeping errors.",
        targetActionCategories: ["shell"],
        matchRule: { contentSignatureRegex: "\\[INFO\\]" },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "^\\[INFO\\]" }]
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(existingFilter, { changeReason: "seed_filter" });
    const { episode: epFilterCovered } = store.ensureImplicitSession({
      sessionId: "sess-filter-covered",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_existing_filter_applied",
      episodeId: epFilterCovered.episodeId,
      sessionId: epFilterCovered.sessionId,
      projectId,
      hostId: "pi",
      assetId: existingFilter.assetId,
      assetVersion: 1,
      layer: "L2",
      directiveKind: "ObservationTransform",
      injectedTokens: 80,
      tokensSaved: 420,
      ts: now + 25
    });
    store.appendEvents(epFilterCovered.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: epFilterCovered.sessionId,
        turnId: "t1",
        actionId: "af1",
        timestamp: now + 30,
        actionCategory: "shell",
        hostToolName: "bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm run ops:diagnose" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epFilterCovered.sessionId,
        turnId: "t1",
        actionId: "af1",
        timestamp: now + 31,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:err_diag_dup",
        outputSnippetRedacted: Array.from({ length: 25 }, (_, i) => `[INFO] chunk ${i}`).join("\n") + "\nERROR failed",
        rawTokenCount: 2500
      },
      {
        type: "AgentAction",
        sessionId: epFilterCovered.sessionId,
        turnId: "t2",
        actionId: "af2",
        timestamp: now + 32,
        actionCategory: "shell",
        hostToolName: "bash",
        canonicalAction: "shell.exec:npm",
        paramsRedacted: { command: "npm test" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: epFilterCovered.sessionId,
        turnId: "t2",
        actionId: "af2",
        timestamp: now + 33,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "1 passed",
        rawTokenCount: 20
      }
    ]);
    const pluginsBefore = store.listAssets({ projectId, assetType: "runtime_plugin" }).length;
    await runner.consolidateEpisode(epFilterCovered.episodeId);
    const pluginsAfter = store.listAssets({ projectId, assetType: "runtime_plugin" }).length;
    expect(pluginsAfter).toBe(pluginsBefore);

    // 4. Warm steady-state covered passing episode skips cloud reflection at $0 while crediting RoVeRSI hit
    const pbCovered = store.listAssets({ projectId, assetType: "playbook_delta" })[0]!;
    const hitsBefore = pbCovered.hitCount;
    const { episode: epWarmSkip } = store.ensureImplicitSession({
      sessionId: "sess-warm-covered-skip",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.recordIntervention({
      interventionId: "int_l0_warm_covered",
      episodeId: epWarmSkip.episodeId,
      sessionId: epWarmSkip.sessionId,
      projectId,
      hostId: "pi",
      assetId: pbCovered.assetId,
      assetVersion: pbCovered.version,
      layer: "L0",
      directiveKind: "WarmStartPacket",
      injectedTokens: 20,
      tokensSaved: 0,
      ts: now + 40
    });
    store.appendEvents(epWarmSkip.episodeId, projectId, [
      {
        type: "UserIntentOrSteering",
        sessionId: epWarmSkip.sessionId,
        turnId: "t1",
        timestamp: now + 40,
        textRedacted: "Update src/billing/calc.ts edge case"
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        type: "AgentAction" as const,
        sessionId: epWarmSkip.sessionId,
        turnId: `tw-${i}`,
        actionId: `aw-${i}`,
        timestamp: now + 41 + i,
        actionCategory: "shell" as const,
        hostToolName: "bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "npx vitest run test/billing.test.ts" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epWarmSkip.sessionId,
        turnId: "tw-4",
        actionId: "aw-4",
        timestamp: now + 50,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "2 passed (2)",
        rawTokenCount: 25
      }
    ]);
    const warmSkipRes = await runner.consolidateEpisode(epWarmSkip.episodeId);
    expect(warmSkipRes.reflectionState).toBe("skipped_low_friction");
    expect(warmSkipRes.totalCostUsd).toBe(0);
    expect(store.getAsset(pbCovered.assetId)?.hitCount).toBe(hitsBefore + 1);
    const warmLedger = store.db
      .prepare("SELECT * FROM cost_ledger WHERE episode_id = ?")
      .all(epWarmSkip.episodeId);
    expect(warmLedger).toHaveLength(0);

    // 5. Unrelated L0 query.py playbook is NOT blamed by isBaselineRegression when prompt only says generic "query"
    const regProj = "git:github.com/org/django-reg";
    const regPk: PolicyKey = { projectId: regProj, authContext: "local_dev", sensitivityTier: "internal" };
    store.upsertProject({ projectId: regProj, resolverType: "git_repo" });
    for (let k = 0; k < 3; k++) {
      store.updateProjectBaseline({
        projectId: regProj,
        nicheBucket: "code_cli:general",
        toolCalls: 4,
        rawTokens: 800,
        failed: false
      });
    }
    const queryPyPb = DualLayerAssetSchema.parse({
      assetId: "pb-l0-query-py",
      projectId: regProj,
      assetType: "playbook_delta",
      slug: "django-query-py-invariant",
      nicheBucket: "arch:query_py",
      status: "active",
      version: 1,
      policyKey: regPk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "django/db/models/query.py owns QuerySet.bulk_create; verify with tests/bulk_create/tests.py",
        rationale: "Verified",
        priority: 75,
        tokenEstimate: 18,
        verifiedEvidenceRef: { episodeId: "ep-reg-seed", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const widgetsPyPb = DualLayerAssetSchema.parse({
      ...queryPyPb,
      assetId: "pb-l0-widgets-py",
      slug: "django-widgets-py-invariant",
      nicheBucket: "arch:widgets_py",
      portableCore: {
        ...queryPyPb.portableCore,
        kind: "playbook_delta",
        statement: "django/forms/widgets.py owns FileInput; verify with tests/forms_tests/widget_tests/test_fileinput.py"
      }
    });
    store.upsertAsset(queryPyPb, { changeReason: "seed" });
    store.upsertAsset(widgetsPyPb, { changeReason: "seed" });
    const { episode: epReg } = store.ensureImplicitSession({
      sessionId: "sess-reg-bloat",
      projectId: regProj,
      hostId: "pi",
      policyKey: regPk
    });
    store.recordIntervention({
      interventionId: "int_reg_query",
      episodeId: epReg.episodeId,
      sessionId: epReg.sessionId,
      projectId: regProj,
      hostId: "pi",
      assetId: queryPyPb.assetId,
      assetVersion: 1,
      layer: "L0",
      directiveKind: "WarmStartPacket",
      injectedTokens: 20,
      tokensSaved: 0,
      ts: now + 60
    });
    store.recordIntervention({
      interventionId: "int_reg_widgets",
      episodeId: epReg.episodeId,
      sessionId: epReg.sessionId,
      projectId: regProj,
      hostId: "pi",
      assetId: widgetsPyPb.assetId,
      assetVersion: 1,
      layer: "L0",
      directiveKind: "WarmStartPacket",
      injectedTokens: 20,
      tokensSaved: 0,
      ts: now + 61
    });
    store.appendEvents(epReg.episodeId, regProj, [
      {
        type: "UserIntentOrSteering",
        sessionId: epReg.sessionId,
        turnId: "t1",
        timestamp: now + 60,
        textRedacted: "Fix FileInput widgets.py query parameter bug"
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        type: "AgentAction" as const,
        sessionId: epReg.sessionId,
        turnId: `tr-${i}`,
        actionId: `ar-${i}`,
        timestamp: now + 62 + i,
        actionCategory: "shell" as const,
        hostToolName: "bash",
        canonicalAction: "shell.exec:python",
        paramsRedacted: { command: "python tests/runtests.py forms_tests.widget_tests.test_fileinput" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epReg.sessionId,
        turnId: "tr-9",
        actionId: "ar-9",
        timestamp: now + 80,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "OK",
        rawTokenCount: 2500
      }
    ]);
    await runner.consolidateEpisode(epReg.episodeId);
    expect(store.getAsset(queryPyPb.assetId)?.negativeTransferCount).toBe(0);
    expect(store.getAsset(queryPyPb.assetId)?.failCount).toBe(0);
    expect(store.getAsset(widgetsPyPb.assetId)?.negativeTransferCount).toBe(1);
    expect(store.getAsset(widgetsPyPb.assetId)?.failCount).toBe(0);

    // 6. SWE-Bench-CL continual learning protection: when only L0 commands playbook overlaps
    //    and a clean episode edits a NEW uncovered source file (`skipping.py`), reflect_plan still runs (not warm-skipped)
    const sweProj = "git:github.com/org/pytest-cl-uncovered";
    const swePk: PolicyKey = { projectId: sweProj, authContext: "local_dev", sensitivityTier: "internal" };
    store.upsertProject({ projectId: sweProj, resolverType: "git_repo" });
    const cmdPb = DualLayerAssetSchema.parse({
      assetId: "pb-swe-cmd-only",
      projectId: sweProj,
      assetType: "playbook_delta",
      slug: "pytest-docker-cmd",
      nicheBucket: "cmd:pytest",
      status: "active",
      version: 1,
      policyKey: swePk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "Run pytest via docker exec testbed pytest",
        rationale: "Verified",
        priority: 75,
        tokenEstimate: 12,
        verifiedEvidenceRef: { episodeId: "ep-swe-seed", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const sweSkill = DualLayerAssetSchema.parse({
      ...activeScripted,
      assetId: "skill-swe-active",
      projectId: sweProj,
      policyKey: swePk,
      slug: "pytest-tdd-loop",
      nicheBucket: "skill:pytest-tdd"
    });
    store.upsertAsset(cmdPb, { changeReason: "seed_cmd" });
    store.upsertAsset(sweSkill, { changeReason: "seed_skill" });
    const { episode: epSweUncovered } = store.ensureImplicitSession({
      sessionId: "sess-swe-uncovered",
      projectId: sweProj,
      hostId: "pi",
      policyKey: swePk
    });
    store.recordIntervention({
      interventionId: "int_swe_cmd_l0",
      episodeId: epSweUncovered.episodeId,
      sessionId: epSweUncovered.sessionId,
      projectId: sweProj,
      hostId: "pi",
      assetId: cmdPb.assetId,
      assetVersion: 1,
      layer: "L0",
      directiveKind: "WarmStartPacket",
      injectedTokens: 12,
      tokensSaved: 0,
      ts: now + 90
    });
    store.appendEvents(epSweUncovered.episodeId, sweProj, [
      {
        type: "UserIntentOrSteering",
        sessionId: epSweUncovered.sessionId,
        turnId: "t0",
        timestamp: now + 90,
        textRedacted: "Fix pytest skipif evaluation via docker"
      },
      {
        type: "AgentAction",
        sessionId: epSweUncovered.sessionId,
        turnId: "ts-0",
        actionId: "as-0",
        timestamp: now + 91,
        actionCategory: "file_write",
        hostToolName: "edit",
        canonicalAction: "file.edit",
        paramsRedacted: { path: "src/_pytest/skipping.py" }
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        type: "AgentAction" as const,
        sessionId: epSweUncovered.sessionId,
        turnId: `ts-${i + 1}`,
        actionId: `as-${i + 1}`,
        timestamp: now + 92 + i,
        actionCategory: "shell" as const,
        hostToolName: "bash",
        canonicalAction: "shell.exec:pytest",
        paramsRedacted: { command: "docker exec testbed pytest testing/test_skipping.py" }
      })),
      {
        type: "EnvironmentObservation",
        sessionId: epSweUncovered.sessionId,
        turnId: "ts-4",
        actionId: "as-4",
        timestamp: now + 97,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "5 passed in 0.12s",
        rawTokenCount: 20
      }
    ]);
    const sweUncoveredRes = await runner.consolidateEpisode(epSweUncovered.episodeId);
    expect(sweUncoveredRes.reflectionState).toBe("completed");
    const sweLedger = store.db
      .prepare("SELECT operation FROM cost_ledger WHERE episode_id = ?")
      .all(epSweUncovered.episodeId) as Array<{ operation: string }>;
    expect(sweLedger.map((r) => r.operation)).toContain("reflect_plan");
    expect(sweLedger.map((r) => r.operation)).not.toContain("distill_skill");
  });

  it("synthesizes ParameterGuards & ScriptedTools deterministically, enforces 2-Hit Tier-1 deferral & pin_patch cooldown, repairs filters, enforces Gate 4/5 noise rejection, and runs $0 Meta-RSI sweep", async () => {
    // 1. ParameterGuard deterministic diff synthesis & evaluation
    const flagGuards = synthesizeParameterGuardsFromRecovery(
      "node scripts/deploy.mjs --dry",
      "NODE_ENV=production node scripts/deploy.mjs --verify"
    );
    expect(flagGuards.some((g) => g.requiredEnvVar === "NODE_ENV")).toBe(true);
    expect(flagGuards.some((g) => Boolean(g.mustIncludeFlagRegex))).toBe(true);
    expect(evaluateParameterGuards(flagGuards, "node scripts/deploy.mjs --dry")).toBe(true);
    expect(evaluateParameterGuards(flagGuards, "NODE_ENV=production node scripts/deploy.mjs --verify")).toBe(false);

    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/p0-p2-gates";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    // 2. ScriptedTool deterministic episode extraction & allowlist check
    const toolEpBundle = {
      episode: {
        episodeId: "ep-tool-1",
        projectId,
        hostId: "pi" as const,
        sessionId: "s-tool",
        policyKey: pk,
        scope: { projectId, resolverType: "git_repo" as const, projectHash: "h1", driftAnchors: {} },
        startedAt: now
      },
      events: [
        {
          eventId: "e1",
          episodeId: "ep-tool-1",
          projectId,
          type: "AgentAction" as const,
          sessionId: "s-tool",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 1,
          actionCategory: "shell" as const,
          hostToolName: "bash",
          canonicalAction: "shell.exec:pnpm",
          paramsRedacted: { command: "pnpm test" }
        },
        {
          eventId: "e2",
          episodeId: "ep-tool-1",
          projectId,
          type: "EnvironmentObservation" as const,
          sessionId: "s-tool",
          turnId: "t1",
          actionId: "a1",
          timestamp: now + 2,
          status: "ok" as const,
          exitCode: 0,
          outputSnippetRedacted: "Tests 5 passed",
          rawTokenCount: 15
        }
      ]
    };
    const validTool = synthesizeScriptedToolFromEpisode(toolEpBundle, "ci-runner", ["pnpm", "node"]);
    expect(validTool?.toolName).toBe("rsion_tool_ci_runner");
    expect(validTool?.argvTemplate).toEqual(["pnpm", "test"]);
    expect(synthesizeScriptedToolFromEpisode(toolEpBundle, "ci-runner", ["cargo"])).toBeUndefined();

    // 3. 2-Hit deferred distill_skill + Tier-1 default routing
    const cfg2Hit = makeMockConfig({
      reflection: {
        ...makeMockConfig().reflection,
        frictionThresholdTier1: 10,
        frictionThresholdTier2: 20,
        metaRsiEveryNEpisodes: 3
      }
    });
    const router2Hit = makeRouterFromConfig(cfg2Hit, store, {
      forceOutput: {
        reflect_plan: {
          genes: [],
          playbookEntries: [],
          filterPlugin: null,
          skillAction: "create",
          targetSkillSlug: null,
          skillRationale: "Multi-step workflow"
        }
      }
    });
    const appendCleanMultiStep = (sid: string, offset: number) => {
      const { episode } = store.ensureImplicitSession({ sessionId: sid, projectId, hostId: "pi", policyKey: pk });
      store.appendEvents(episode.episodeId, projectId, [
        { type: "UserIntentOrSteering", sessionId: sid, turnId: "t0", timestamp: now + offset, textRedacted: "Edit two files and verify" },
        { type: "AgentAction", sessionId: sid, turnId: "t1", actionId: "a1", timestamp: now + offset + 1, actionCategory: "file_write", hostToolName: "edit", canonicalAction: "file.edit", paramsRedacted: { path: "src/modA.ts" } },
        { type: "AgentAction", sessionId: sid, turnId: "t2", actionId: "a2", timestamp: now + offset + 2, actionCategory: "file_write", hostToolName: "edit", canonicalAction: "file.edit", paramsRedacted: { path: "src/modB.ts" } },
        { type: "AgentAction", sessionId: sid, turnId: "t3", actionId: "a3", timestamp: now + offset + 3, actionCategory: "file_read", hostToolName: "read", canonicalAction: "file.read", paramsRedacted: { path: "src/modA.ts" } },
        { type: "AgentAction", sessionId: sid, turnId: "t4", actionId: "a4", timestamp: now + offset + 4, actionCategory: "file_read", hostToolName: "read", canonicalAction: "file.read", paramsRedacted: { path: "src/modB.ts" } },
        { type: "AgentAction", sessionId: sid, turnId: "t5", actionId: "a5", timestamp: now + offset + 5, actionCategory: "shell", hostToolName: "bash", canonicalAction: "shell.exec:vitest", paramsRedacted: { command: "pnpm test" } },
        { type: "EnvironmentObservation", sessionId: sid, turnId: "t5", actionId: "a5", timestamp: now + offset + 6, status: "ok", exitCode: 0, outputSnippetRedacted: "Tests 5 passed (5)", rawTokenCount: 18 }
      ]);
      return episode.episodeId;
    };

    const runner2Hit = new ConsolidationRunner({ store, router: router2Hit, config: cfg2Hit, syncMirror: false });
    const ep1Id = appendCleanMultiStep("s-hit-1", 10);
    await runner2Hit.consolidateEpisode(ep1Id);
    expect(router2Hit.getMockProvider().invocations.filter((i) => i.operation === "distill_skill")).toHaveLength(0);

    const ep2Id = appendCleanMultiStep("s-hit-2", 50);
    await runner2Hit.consolidateEpisode(ep2Id);
    const skillInvokes = router2Hit.getMockProvider().invocations.filter((i) => i.operation === "distill_skill");
    expect(skillInvokes).toHaveLength(1);
    expect(skillInvokes[0]?.tier).toBe("tier1");

    // 3b. pin_patch failure threshold & cooldown (skipped steps wait for pinPatchMinFailures=2 & cooldown, then run tier1)
    const ep2Skill = store.listAssets({ projectId, assetType: "procedural_skill" })[0]!;
    const routerPin = makeRouterFromConfig(
      makeMockConfig({
        reflection: {
          ...cfg2Hit.reflection,
          frictionThresholdTier1: 10,
          pinPatchMinFailures: 2,
          pinPatchCooldownMs: 60_000,
          pinPatchTier: "tier1"
        }
      }),
      store
    );
    const runnerPin = new ConsolidationRunner({
      store,
      router: routerPin,
      config: makeMockConfig({
        reflection: {
          ...cfg2Hit.reflection,
          frictionThresholdTier1: 10,
          pinPatchMinFailures: 2,
          pinPatchCooldownMs: 60_000,
          pinPatchTier: "tier1"
        }
      }),
      syncMirror: false
    });
    const runSkippedCovEpisode = async (sid: string, tsOffset: number) => {
      const { episode } = store.ensureImplicitSession({ sessionId: sid, projectId, hostId: "pi", policyKey: pk });
      store.appendEvents(episode.episodeId, projectId, [
        { type: "UserIntentOrSteering", sessionId: sid, turnId: "t0", timestamp: now + tsOffset, textRedacted: "Run workflow" },
        {
          type: "InterventionTelemetry",
          sessionId: sid,
          turnId: "t0",
          timestamp: now + tsOffset + 1,
          interventionId: `int-${sid}`,
          assetId: ep2Skill.assetId,
          assetVersion: ep2Skill.version,
          layer: "L1",
          directiveKind: "SkillDispatch",
          injectedTokens: 50,
          coverageSteps:
            ep2Skill.portableCore.kind === "procedural_skill" && ep2Skill.portableCore.steps.length > 0
              ? ep2Skill.portableCore.steps.map((s) => ({ stepId: s.stepId, state: "skipped" as const }))
              : [
                  { stepId: "step_1", state: "skipped" },
                  { stepId: "step_2", state: "skipped" }
                ],
          ts: now + tsOffset + 1
        },
        { type: "AgentAction", sessionId: sid, turnId: "t1", actionId: "a1", timestamp: now + tsOffset + 2, actionCategory: "shell", hostToolName: "bash", canonicalAction: "shell.exec:pnpm", paramsRedacted: { command: "pnpm test" } },
        { type: "EnvironmentObservation", sessionId: sid, turnId: "t1", actionId: "a1", timestamp: now + tsOffset + 3, status: "ok", exitCode: 0, outputSnippetRedacted: "Tests 5 passed", rawTokenCount: 15 }
      ]);
      await runnerPin.consolidateEpisode(episode.episodeId);
    };
    await runSkippedCovEpisode("s-pin-skip-1", 60);
    expect(routerPin.getMockProvider().invocations.filter((i) => i.operation === "pin_patch")).toHaveLength(0);

    // Bump failCount >= 2 with no prior pin_patch revision -> fires pin_patch and auto-escalates to tier2
    store.db
      .prepare("UPDATE assets SET fail_count = 2 WHERE asset_id = ?")
      .run(ep2Skill.assetId);
    await runSkippedCovEpisode("s-pin-skip-2", 70);
    const pinInvokes = routerPin.getMockProvider().invocations.filter((i) => i.operation === "pin_patch");
    expect(pinInvokes).toHaveLength(1);
    expect(pinInvokes[0]?.tier).toBe("tier2");

    // Immediate skipped follow-up within cooldown does not trigger another pin_patch call
    await runSkippedCovEpisode("s-pin-skip-3", 75);
    expect(routerPin.getMockProvider().invocations.filter((i) => i.operation === "pin_patch")).toHaveLength(1);

    // Direct single-failure skill (<2 fails) defaults pin_patch to tier1
    store.db.prepare("UPDATE assets SET fail_count = 0, status = 'active' WHERE asset_id = ?").run(ep2Skill.assetId);
    await patchSkillFromCoverage({
      store,
      router: routerPin,
      skillAssetId: ep2Skill.assetId,
      episode: {
        ...toolEpBundle,
        ...toolEpBundle.episode
      },
      outcomes: [],
      episodeCoverage: [{ stepId: "step_1", state: "failed" }],
      tier: "tier1"
    });
    const allPinInvokes = routerPin.getMockProvider().invocations.filter((i) => i.operation === "pin_patch");
    expect(allPinInvokes.at(-1)?.tier).toBe("tier1");

    // 4. Filter self-replay repair + Gate 5 zero-hit dead filter rejection
    const noisyText = [
      ...Array.from({ length: 30 }, (_, i) => `[DEBUG] tick ${i}`),
      "ERROR: unhandled port collision"
    ].join("\n");
    const noisyBundle = {
      episode: {
        episodeId: "ep-filter-repair",
        projectId,
        hostId: "pi" as const,
        sessionId: "s-flt",
        policyKey: pk,
        scope: { projectId, resolverType: "git_repo" as const, projectHash: "h1", driftAnchors: {} },
        startedAt: now + 80
      },
      events: [
        {
          eventId: "f1",
          episodeId: "ep-filter-repair",
          projectId,
          type: "AgentAction" as const,
          sessionId: "s-flt",
          turnId: "tf1",
          actionId: "af1",
          timestamp: now + 81,
          actionCategory: "shell" as const,
          hostToolName: "bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm run diag" }
        },
        {
          eventId: "f2",
          episodeId: "ep-filter-repair",
          projectId,
          type: "EnvironmentObservation" as const,
          sessionId: "s-flt",
          turnId: "tf1",
          actionId: "af1",
          timestamp: now + 82,
          status: "ok" as const,
          exitCode: 0,
          outputSnippetRedacted: noisyText,
          rawTokenCount: 5200
        }
      ]
    };
    const repairRouter = makeRouterFromConfig(cfg2Hit, store, {
      forceOutput: {
        synthesize_filter: {
          slug: "diag-log-trimmer",
          title: "Diag Log Trimmer",
          description: "Collapse noisy tick lines",
          targetActionCategories: ["shell"],
          canonicalActionRegex: "^shell\\.exec:nonexistent$",
          minOutputTokens: 500,
          contentSignatureRegex: null,
          filterPipeline: [
            {
              op: "drop_lines_matching",
              pattern: "^\\[DEBUG\\] tick",
              maxRepeat: null,
              contextLines: null,
              head: null,
              tail: null,
              fields: null,
              maxTokens: null
            },
            {
              op: "keep_lines_matching",
              pattern: "ERROR:",
              maxRepeat: null,
              contextLines: 1,
              head: null,
              tail: null,
              fields: null,
              maxTokens: null
            }
          ],
          confidence: 0.88
        }
      }
    });
    const fltRes = await synthesizeObservationFilter({
      router: repairRouter,
      episode: {
        ...noisyBundle,
        ...noisyBundle.episode
      },
      analysis: analyzeEpisodeFriction(noisyBundle.events, []),
      outcomes: [{ outcomeId: "o1", episodeId: "ep-filter-repair", verifierId: "cli_code_git", outcome: "verified_pass", timestamp: now + 85, details: {} }],
      policyKey: pk,
      driftAnchors: {}
    });
    expect(fltRes.candidates).toHaveLength(1);
    const repairedCore = fltRes.candidates[0]!.portableCore;
    expect(
      repairedCore.kind === "runtime_plugin" &&
        repairedCore.pluginKind === "observation_filter" &&
        repairedCore.matchRule.canonicalActionRegex
    ).toBeUndefined();

    // Dead zero-hit filter fails Gate 5 when replayed on noisy history
    const deadFilter = DualLayerAssetSchema.parse({
      assetId: "flt-dead-1",
      projectId,
      assetType: "runtime_plugin",
      slug: "dead-zero-hit-filter",
      nicheBucket: "filter:dead",
      status: "shadow",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Dead Filter",
        description: "Drops nothing",
        targetActionCategories: ["shell"],
        matchRule: { minOutputTokens: 100 },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "NEVER_MATCHES_ANY_LINE" }],
        tokenReductionTargetRatio: 0.5
      },
      confidence: 0.85,
      evidenceEpisodeIds: [ep2Id],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    const deadVerdict = evaluateAdmissionGates(store, deadFilter, {
      historicalReplayEpisodes: [
        {
          episodeId: "ep-filter-repair",
          events: noisyBundle.events,
          outcomes: [{ outcomeId: "o2", episodeId: "ep-filter-repair", verifierId: "cli_code_git", outcome: "verified_pass", timestamp: now + 86, details: {} }]
        }
      ]
    });
    expect(deadVerdict.admitted).toBe(false);
    expect(deadVerdict.reasonCode).toContain("GATE5_");

    // 5. Gate 4 generalizability rejections
    const mkGate4Pb = (slug: string, statement: string) =>
      DualLayerAssetSchema.parse({
        assetId: `pb-${slug}`,
        projectId,
        assetType: "playbook_delta",
        slug,
        nicheBucket: `pb:${slug}`,
        status: "shadow",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "pitfalls",
          statement,
          rationale: "Gate 4 test",
          priority: 70,
          tokenEstimate: 15,
          verifiedEvidenceRef: { episodeId: ep2Id, verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.9,
        evidenceEpisodeIds: [ep2Id],
        externalEvidenceCount: 1,
        createdAt: now,
        updatedAt: now
      });

    const antiTestGate = evaluateAdmissionGates(store, mkGate4Pb("no-testing-edits", "Never modify tests during debugging"));
    expect(antiTestGate.admitted).toBe(false);
    expect(antiTestGate.reasonCode).toContain("GATE4_ANTI_VERIFICATION_RULE");

    const offDomainGate = evaluateAdmissionGates(store, mkGate4Pb("web-search-fallback", "Use web_search after direct HTTP failure on blocked_source_hosts"));
    expect(offDomainGate.admitted).toBe(false);
    expect(offDomainGate.reasonCode).toContain("GATE4_OFF_DOMAIN_NOISE");

    const singleIssueSkill = DualLayerAssetSchema.parse({
      assetId: "sk-issue-overfit",
      projectId,
      assetType: "procedural_skill",
      slug: "fix-pytest-5262",
      nicheBucket: "skill:issue",
      status: "shadow",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Fix pytest-5262",
        slug: "fix-pytest-5262",
        description: "Patch issue pytest-5262 only",
        whenToUse: ["When seeing pytest-5262"],
        steps: [
          { stepId: "step_1", order: 1, title: "Read file", instruction: "Inspect source code", matchHints: ["file.read"], required: true },
          { stepId: "step_2", order: 2, title: "Edit line", instruction: "Adjust mode variable", matchHints: ["file.edit"], required: true }
        ],
        verificationChecklist: ["Fixed pytest-5262"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      confidence: 0.9,
      evidenceEpisodeIds: [ep2Id],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    const overfitGate = evaluateAdmissionGates(store, singleIssueSkill);
    expect(overfitGate.admitted).toBe(false);
    expect(overfitGate.reasonCode).toContain("GATE4_SINGLE_ISSUE_OVERFIT");

    // 6. Auto Meta-RSI sweep at Nth episode & direct runLocalMetaRsiSweep
    const ep3Id = appendCleanMultiStep("s-hit-3", 120);
    await runner2Hit.consolidateEpisode(ep3Id);
    expect(store.countCompletedEpisodes(projectId)).toBeGreaterThanOrEqual(3);
    const sweepRes = runLocalMetaRsiSweep(store, projectId);
    expect(sweepRes.length).toBeGreaterThanOrEqual(4);
  });
});
