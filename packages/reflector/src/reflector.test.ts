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
  checkAndMarkDrift,
  ensureDefaultMetaPolicies,
  evaluateAdmissionGates,
  evaluateMetaPolicyShadowReplay,
  factorFailureDomain,
  patchSkillFromCoverage,
  recordOutcomeAndTransition,
  runMetaRsiCycle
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
});
