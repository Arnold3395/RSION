import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RsionStore } from "@rsion/storage";
import {
  CLAUDE_L3_CAPABILITY,
  DualLayerAssetSchema,
  PI_L4_CAPABILITY,
  RsionConfigSchema,
  computeErrorSignature,
  type DualLayerAsset,
  type PolicyKey
} from "@rsion/uhal";
import {
  FastPathEngine,
  computeL1CompositeScore,
  executeObservationFilterPipeline,
  matchesSkillHint,
  packL0WarmStart,
  packL1IntentDirectives
} from "./index.js";

const tempDirs: string[] = [];
const openEngines: FastPathEngine[] = [];
const openStores: RsionStore[] = [];

function createTestEnv(configOverride?: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-core-test-"));
  tempDirs.push(dir);
  const store = RsionStore.open(path.join(dir, "rsion.db"), {
    role: "fastpath",
    rsionHome: dir
  });
  openStores.push(store);
  const config = RsionConfigSchema.parse(configOverride ?? {});
  const engine = new FastPathEngine({ store, config });
  openEngines.push(engine);
  return { dir, store, engine, config };
}

afterEach(async () => {
  while (openEngines.length > 0) {
    await openEngines.pop()!.close();
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeProjectAndSeed(store: RsionStore, projectId = "git:github.com/org/core-app") {
  const now = Date.now();
  store.upsertProject({
    projectId,
    resolverType: "git_repo",
    driftAnchors: {}
  });
  const basePk: PolicyKey = {
    projectId,
    authContext: "local_dev",
    sensitivityTier: "internal"
  };

  const upsert = (asset: Parameters<typeof DualLayerAssetSchema.parse>[0]) =>
    store.upsertAsset(DualLayerAssetSchema.parse(asset), { changeReason: "test_seed" });

  upsert({
    assetId: "pref_1",
    projectId,
    assetType: "playbook_delta",
    slug: "prefer-pnpm",
    nicheBucket: "preferences:pkg",
    status: "active",
    version: 1,
    policyKey: { ...basePk, sensitivityTier: "public" },
    portableCore: {
      kind: "playbook_delta",
      entryKind: "user_preference",
      section: "preferences",
      statement: "Always use pnpm instead of npm in this workspace",
      rationale: "User explicitly requested pnpm",
      priority: 90,
      tokenEstimate: 16
    },
    hostOverlays: {},
    confidence: 0.95,
    evidenceEpisodeIds: ["ep_seed"],
    externalEvidenceCount: 0,
    hitCount: 0,
    successCount: 0,
    failCount: 0,
    breakEvenRatio: 0,
    roiTokensSaved: 0,
    roiCostUsd: 0,
    pinned: true,
    muted: false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });

  upsert({
    assetId: "inv_1",
    projectId,
    assetType: "playbook_delta",
    slug: "build-before-test",
    nicheBucket: "commands:build",
    status: "proven",
    version: 1,
    policyKey: basePk,
    portableCore: {
      kind: "playbook_delta",
      entryKind: "empirical_invariant",
      section: "commands",
      statement: "Run tsc -b before vitest so workspace dist exports stay fresh",
      rationale: "Verified by CI",
      priority: 85,
      tokenEstimate: 20,
      verifiedEvidenceRef: { episodeId: "ep_seed", verifierId: "cli_code_git", outcome: "verified_pass" }
    },
    hostOverlays: {},
    confidence: 0.94,
    evidenceEpisodeIds: ["ep_seed"],
    externalEvidenceCount: 1,
    hitCount: 4,
    successCount: 4,
    failCount: 0,
    breakEvenRatio: 2.0,
    roiTokensSaved: 2000,
    roiCostUsd: 0.002,
    pinned: false,
    muted: false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });

  // Restricted invariant that MUST NEVER leak to an `internal` session
  upsert({
    assetId: "inv_restricted",
    projectId,
    assetType: "playbook_delta",
    slug: "restricted-vault-rule",
    nicheBucket: "domain_rules:vault",
    status: "proven",
    version: 1,
    policyKey: { ...basePk, sensitivityTier: "restricted" },
    portableCore: {
      kind: "playbook_delta",
      entryKind: "empirical_invariant",
      section: "domain_rules",
      statement: "TOP_SECRET_RESTRICTED_VAULT_INVARIANT must stay restricted",
      rationale: "Restricted compliance",
      priority: 99,
      tokenEstimate: 18,
      verifiedEvidenceRef: { episodeId: "ep_sec", verifierId: "cli_code_git", outcome: "verified_pass" }
    },
    hostOverlays: {},
    confidence: 0.99,
    evidenceEpisodeIds: ["ep_sec"],
    externalEvidenceCount: 1,
    hitCount: 0,
    successCount: 0,
    failCount: 0,
    breakEvenRatio: 0,
    roiTokensSaved: 0,
    roiCostUsd: 0,
    pinned: true,
    muted: false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });

  // ScriptedTool skill
  upsert({
    assetId: "tool_node_ver",
    projectId,
    assetType: "procedural_skill",
    slug: "check-node-version",
    nicheBucket: "shell:diagnostics",
    status: "scripted_tool",
    version: 1,
    policyKey: basePk,
    portableCore: {
      kind: "procedural_skill",
      name: "Check Node Runtime Version",
      slug: "check-node-version",
      description: "Checks local Node.js runtime version safely",
      whenToUse: ["When verifying Node runtime compatibility"],
      preconditions: [],
      steps: [
        {
          stepId: "step_check_ver",
          order: 1,
          title: "Run node --version",
          instruction: "Check node version via shell.exec",
          matchHints: ["shell.exec:node"],
          required: true
        },
        {
          stepId: "step_confirm",
          order: 2,
          title: "Confirm >= 22.5",
          instruction: "Verify version is >= 22.5.0",
          matchHints: ["shell.exec:pnpm"],
          required: true
        }
      ],
      antiPatterns: [],
      verificationChecklist: ["Node >= 22.5.0"],
      coverageStats: { totalRuns: 0, stepMetrics: {} },
      scriptedToolSpec: {
        toolName: "rsion_tool_node_version",
        description: "Prints Node.js version",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        runnerType: "argv_command",
        argvTemplate: ["node", "--version"],
        timeoutMs: 5000
      }
    },
    hostOverlays: {},
    confidence: 0.96,
    evidenceEpisodeIds: ["ep_seed"],
    externalEvidenceCount: 5,
    hitCount: 6,
    successCount: 6,
    failCount: 0,
    breakEvenRatio: 3.0,
    roiTokensSaved: 3000,
    roiCostUsd: 0.001,
    pinned: false,
    muted: false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });

  return { projectId, basePk, upsert, now };
}

describe("@rsion/core — FastPathEngine", () => {
  it("locks L0 byte-identically across turns & daemon restarts, freezes dynamicTools, and enforces EvoPrivacy isolation", async () => {
    const { dir, store, engine } = createTestEnv();
    const { projectId, upsert, basePk, now } = makeProjectAndSeed(store);

    const start1 = engine.onSessionStart({
      sessionId: "sess_lock_1",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(start1.failOpen).toBe(false);
    expect(start1.warmStart?.layer).toBe("L0");
    expect(start1.warmStart?.content).toContain("[Preferences]");
    expect(start1.warmStart?.content).toContain("Always use pnpm");
    expect(start1.warmStart?.content).toContain("[Project Invariants]");
    // EvoPrivacy: restricted asset MUST NOT leak into internal session L0!
    expect(start1.warmStart?.content).not.toContain("TOP_SECRET_RESTRICTED_VAULT_INVARIANT");
    expect(start1.dynamicTools.map((t) => t.toolName)).toEqual(["rsion_tool_node_version"]);

    // Promote a brand new high-priority invariant and invalidate hot index mid-session
    upsert({
      assetId: "inv_mid_session",
      projectId,
      assetType: "playbook_delta",
      slug: "mid-session-invariant",
      nicheBucket: "commands:new",
      status: "proven",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "NEW_MID_SESSION_RULE should only appear in new sessions",
        rationale: "Added mid-session",
        priority: 100,
        tokenEstimate: 16,
        verifiedEvidenceRef: { episodeId: "ep_2", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      hostOverlays: {},
      confidence: 0.99,
      evidenceEpisodeIds: ["ep_2"],
      externalEvidenceCount: 1,
      hitCount: 0,
      successCount: 0,
      failCount: 0,
      breakEvenRatio: 0,
      roiTokensSaved: 0,
      roiCostUsd: 0,
      pinned: true,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });
    engine.invalidateProject(projectId);

    // Same session MUST stay 100% byte-identical!
    const start1Again = engine.onSessionStart({
      sessionId: "sess_lock_1",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(start1Again.warmStart?.content).toBe(start1.warmStart?.content);

    // New session picks up the newly promoted invariant!
    const start2 = engine.onSessionStart({
      sessionId: "sess_lock_2",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(start2.warmStart?.content).toContain("NEW_MID_SESSION_RULE");

    // Simulate daemon restart: drain writes, open fresh FastPathEngine on same DB -> still restores exact L0!
    await engine.drainWrites();
    const restartedEngine = new FastPathEngine({ store });
    openEngines.push(restartedEngine);
    const afterRestart = restartedEngine.onSessionStart({
      sessionId: "sess_lock_1",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(afterRestart.warmStart?.content).toBe(start1.warmStart?.content);

    // Restricted session (via trustedControlApi) CAN see restricted invariant
    const restrictedStart = engine.onSessionStart(
      {
        sessionId: "sess_restricted",
        scopeInput: { explicitProjectId: projectId },
        policyKey: { projectId, authContext: "local_dev", sensitivityTier: "restricted" },
        capability: CLAUDE_L3_CAPABILITY
      },
      { trustedControlApi: true }
    );
    expect(restrictedStart.warmStart?.content).toContain("TOP_SECRET_RESTRICTED_VAULT_INVARIANT");
    expect(dir).toBeTruthy();
  });

  it("keeps an initially empty L0 session locked empty across mid-session promotion, invalidation, and restart", async () => {
    const { store, engine } = createTestEnv();
    const emptyProj = "git:github.com/org/empty-l0";
    store.upsertProject({ projectId: emptyProj, resolverType: "git_repo", driftAnchors: {} });

    const s1 = engine.onSessionStart({
      sessionId: "sess_empty_l0",
      scopeInput: { explicitProjectId: emptyProj },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(s1.warmStart).toBeUndefined();

    // Promote an L0 asset mid-session and invalidate project cache
    const now = Date.now();
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pref_late",
        projectId: emptyProj,
        assetType: "playbook_delta",
        slug: "late-pref",
        nicheBucket: "preferences:late",
        status: "active",
        version: 1,
        policyKey: { projectId: emptyProj, authContext: "local_dev", sensitivityTier: "internal" },
        portableCore: {
          kind: "playbook_delta",
          entryKind: "user_preference",
          section: "preferences",
          statement: "Late promoted preference should not break empty L0 lock",
          rationale: "Promoted mid-session",
          priority: 95,
          tokenEstimate: 16
        },
        hostOverlays: {},
        confidence: 0.95,
        evidenceEpisodeIds: ["ep_late"],
        externalEvidenceCount: 0,
        hitCount: 0,
        successCount: 0,
        failCount: 0,
        breakEvenRatio: 0,
        roiTokensSaved: 0,
        roiCostUsd: 0,
        pinned: true,
        muted: false,
        driftAnchorSnapshot: {},
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "late_seed" }
    );
    engine.invalidateProject(emptyProj);

    // Same session stays locked empty on both onSessionStart and onProxyDecorate
    const s1Again = engine.onSessionStart({
      sessionId: "sess_empty_l0",
      scopeInput: { explicitProjectId: emptyProj },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(s1Again.warmStart).toBeUndefined();

    const p1Again = engine.onProxyDecorate({
      sessionId: "sess_empty_l0",
      provider: "openai",
      scopeInput: { explicitProjectId: emptyProj },
      historicalFingerprints: [],
      latestToolResults: []
    });
    expect(p1Again.l0Locked).toBeUndefined();

    // Even after daemon restart, persisted empty lock stays empty!
    await engine.drainWrites();
    const restarted = new FastPathEngine({ store });
    openEngines.push(restarted);
    const s1Restarted = restarted.onSessionStart({
      sessionId: "sess_empty_l0",
      scopeInput: { explicitProjectId: emptyProj },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(s1Restarted.warmStart).toBeUndefined();

    // Brand new session DOES receive the newly promoted L0
    const s2 = restarted.onSessionStart({
      sessionId: "sess_new_after_promo",
      scopeInput: { explicitProjectId: emptyProj },
      capability: CLAUDE_L3_CAPABILITY
    });
    expect(s2.warmStart?.content).toContain("Late promoted preference");
  });

  it("performs CJK + Latin hybrid L1 retrieval with per-session L1 de-dup, compact reset, and Layer II host overlay adaptation", () => {
    const { store, engine } = createTestEnv();
    const { projectId, upsert, basePk, now } = makeProjectAndSeed(store);

    upsert({
      assetId: "gene_cjk",
      projectId,
      assetType: "strategy_gene",
      slug: "pnpm-eperm-fix",
      nicheBucket: "shell:deps",
      status: "proven",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "strategy_gene",
        title: "修复 pnpm 安装依赖报错 EPERM",
        summary: "Windows 下 pnpm 安装依赖报错 EPERM 时关闭冲突进程并使用 shell.exec 重试",
        triggerCategories: ["shell"],
        triggerKeywords: ["安装依赖报错", "EPERM", "pnpm"],
        commandOrActionPatterns: [],
        errorSignatures: [],
        failureHistory: [],
        deadEnds: ["不要删除 pnpm-lock.yaml"],
        actionPolicy: {
          mode: "advise",
          rule: "使用 shell.exec 运行 pnpm install --offline",
          verifiedFix: "通过 shell.exec 执行 pnpm store prune 后重新安装"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" },
        scopePathPatterns: []
      },
      hostOverlays: {
        pi: {
          hostId: "pi",
          toolNameMap: { "shell.exec": "powershell" },
          paramNameMap: {},
          formatGuardrails: ["Use PowerShell 5.1 semicolon syntax"],
          updatedAt: now
        }
      },
      confidence: 0.92,
      evidenceEpisodeIds: ["ep_cjk"],
      externalEvidenceCount: 2,
      hitCount: 3,
      successCount: 3,
      failCount: 0,
      breakEvenRatio: 2,
      roiTokensSaved: 1500,
      roiCostUsd: 0.001,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    engine.onSessionStart({
      sessionId: "sess_pi_cjk",
      scopeInput: { explicitProjectId: projectId },
      capability: PI_L4_CAPABILITY
    });

    // Turn 1: Natural Chinese sentence retrieves CJK asset + applies Pi Layer II overlay!
    const t1 = engine.onUserIntent({
      sessionId: "sess_pi_cjk",
      turnId: "t1",
      text: "请帮我解决安装依赖报错问题",
      dedupPerSession: true
    });
    expect(t1.failOpen).toBe(false);
    expect(t1.directives.length).toBeGreaterThan(0);
    const packet1 = t1.directives[0]!;
    expect(packet1.kind).toBe("WarmStartPacket");
    if (packet1.kind === "WarmStartPacket") {
      expect(packet1.layer).toBe("L1");
      expect(packet1.content).toContain("pnpm-eperm-fix");
      // Layer II host overlay adapted `shell.exec` -> `powershell` and added guardrail
      expect(packet1.content).toContain("powershell");
      expect(packet1.content).toContain("PowerShell 5.1");
    }

    // Turn 2: Same query suppressed by per-session L1 de-dup
    const t2 = engine.onUserIntent({
      sessionId: "sess_pi_cjk",
      turnId: "t2",
      text: "还是安装依赖报错问题",
      dedupPerSession: true
    });
    expect(t2.steeringSignal).toBe("correction");
    expect(t2.directives).toEqual([]);

    // Compact clears L1 de-dup set while preserving L0 anchor
    const compact = engine.onCompact({ sessionId: "sess_pi_cjk" });
    expect(compact.ok).toBe(true);
    expect(compact.clearedL1DedupCount).toBeGreaterThanOrEqual(1);
    expect(compact.l0AnchorText).toContain("Always use pnpm");

    // Turn 3 after compact re-injects cleanly!
    const t3 = engine.onUserIntent({
      sessionId: "sess_pi_cjk",
      turnId: "t3",
      text: "请帮我解决安装依赖报错问题",
      dedupPerSession: true
    });
    expect(t3.directives.length).toBeGreaterThan(0);
  });

  it("enforces PreActionGuard (Constitution + Proven block vs Active warn), O(1) PostFailureRescue, ObservationFilter, and Skill coverage tracking", async () => {
    const { store, engine } = createTestEnv();
    const { projectId, upsert, basePk, now } = makeProjectAndSeed(store);

    const errSig = computeErrorSignature("ERR_PNPM_LOCKFILE_OUTDATED: lockfile mismatch", "shell");

    // Proven high-confidence block_recommended gene
    upsert({
      assetId: "gene_proven_block",
      projectId,
      assetType: "strategy_gene",
      slug: "no-raw-npm-install",
      nicheBucket: "shell:pkg",
      status: "proven",
      version: 2,
      policyKey: basePk,
      portableCore: {
        kind: "strategy_gene",
        title: "Never run raw npm install",
        summary: "Running npm install creates conflicting package-lock.json",
        triggerCategories: ["shell"],
        triggerKeywords: ["npm install", "lockfile"],
        commandOrActionPatterns: ["\\bnpm\\s+install\\b"],
        errorSignatures: [errSig],
        failureHistory: [],
        deadEnds: ["Deleting pnpm-lock.yaml"],
        actionPolicy: {
          mode: "block_recommended",
          rule: "Use pnpm install instead of npm install",
          verifiedFix: "Run pnpm install --frozen-lockfile"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" },
        scopePathPatterns: []
      },
      hostOverlays: {},
      confidence: 0.95,
      evidenceEpisodeIds: ["ep_1"],
      externalEvidenceCount: 3,
      hitCount: 5,
      successCount: 5,
      failCount: 0,
      breakEvenRatio: 2.5,
      roiTokensSaved: 1000,
      roiCostUsd: 0.001,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    // Active gene with conf 0.88 (< 0.92) -> must only warn, NEVER block!
    upsert({
      assetId: "gene_active_warn",
      projectId,
      assetType: "strategy_gene",
      slug: "warn-yarn-cmd",
      nicheBucket: "shell:pkg",
      status: "active",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "strategy_gene",
        title: "Avoid yarn commands",
        summary: "Workspace uses pnpm",
        triggerCategories: ["shell"],
        triggerKeywords: ["yarn"],
        commandOrActionPatterns: ["\\byarn\\s+add\\b"],
        errorSignatures: [],
        failureHistory: [],
        deadEnds: [],
        actionPolicy: {
          mode: "block_recommended",
          rule: "Prefer pnpm add",
          verifiedFix: "Run pnpm add <pkg>"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" },
        scopePathPatterns: []
      },
      hostOverlays: {},
      confidence: 0.88,
      evidenceEpisodeIds: ["ep_1"],
      externalEvidenceCount: 1,
      hitCount: 1,
      successCount: 1,
      failCount: 0,
      breakEvenRatio: 1,
      roiTokensSaved: 200,
      roiCostUsd: 0,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    // Active gene with conf >= 0.92 and mode=block_recommended -> block!
    upsert({
      assetId: "gene_active_block",
      projectId,
      assetType: "strategy_gene",
      slug: "block-raw-publish",
      nicheBucket: "shell:release",
      status: "active",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "strategy_gene",
        title: "Never publish without release script",
        summary: "Use release workflow instead of raw pnpm publish",
        triggerCategories: ["shell"],
        triggerKeywords: ["pnpm publish"],
        commandOrActionPatterns: ["\\bpnpm\\s+publish\\b"],
        errorSignatures: [],
        failureHistory: [],
        deadEnds: [],
        actionPolicy: {
          mode: "block_recommended",
          rule: "Run release script instead of raw pnpm publish",
          verifiedFix: "Run pnpm run release"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" },
        scopePathPatterns: []
      },
      hostOverlays: {},
      confidence: 0.94,
      evidenceEpisodeIds: ["ep_1"],
      externalEvidenceCount: 1,
      hitCount: 1,
      successCount: 1,
      failCount: 0,
      breakEvenRatio: 1,
      roiTokensSaved: 300,
      roiCostUsd: 0,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    // Declarative ObservationFilter plugin
    upsert({
      assetId: "plugin_log_compact",
      projectId,
      assetType: "runtime_plugin",
      slug: "compact-shell-noise",
      nicheBucket: "shell:filter",
      status: "active",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Compact verbose shell output",
        description: "Strips ANSI, drops debug lines, and keeps head/tail lines",
        targetActionCategories: ["shell"],
        matchRule: { minOutputTokens: 200 },
        filterPipeline: [
          { op: "strip_ansi" },
          { op: "drop_lines_matching", pattern: "^DEBUG:" },
          { op: "dedupe_consecutive_lines", maxRepeat: 2 },
          { op: "keep_head_tail_lines", head: 5, tail: 5 }
        ],
        avgTokensSaved: 0,
        falsePositiveCount: 0
      },
      hostOverlays: {},
      confidence: 0.9,
      evidenceEpisodeIds: ["ep_1"],
      externalEvidenceCount: 1,
      hitCount: 0,
      successCount: 0,
      failCount: 0,
      breakEvenRatio: 0,
      roiTokensSaved: 0,
      roiCostUsd: 0,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    // Multi-step procedural skill for coverage tracking
    upsert({
      assetId: "skill_deploy",
      projectId,
      assetType: "procedural_skill",
      slug: "release-workflow",
      nicheBucket: "shell:release",
      status: "proven",
      version: 1,
      policyKey: basePk,
      portableCore: {
        kind: "procedural_skill",
        name: "Release Workflow",
        slug: "release-workflow",
        description: "Safe release procedure with build, test, and tag steps",
        whenToUse: ["When cutting a release"],
        preconditions: [],
        steps: [
          {
            stepId: "step_build",
            order: 1,
            title: "Build",
            instruction: "Run pnpm build",
            matchHints: ["pnpm build"],
            required: true
          },
          {
            stepId: "step_test",
            order: 2,
            title: "Test",
            instruction: "Run pnpm test",
            matchHints: ["pnpm test"],
            required: true
          },
          {
            stepId: "step_tag",
            order: 3,
            title: "Tag",
            instruction: "Run git tag",
            matchHints: ["git tag"],
            required: true
          }
        ],
        antiPatterns: [],
        verificationChecklist: ["All tests green"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      hostOverlays: {},
      confidence: 0.95,
      evidenceEpisodeIds: ["ep_1"],
      externalEvidenceCount: 2,
      hitCount: 3,
      successCount: 3,
      failCount: 0,
      breakEvenRatio: 2,
      roiTokensSaved: 1000,
      roiCostUsd: 0.001,
      pinned: false,
      muted: false,
      driftAnchorSnapshot: {},
      createdAt: now,
      updatedAt: now
    });

    engine.onSessionStart({
      sessionId: "sess_guard",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });

    // 1. Safety Constitution hard block
    const constBlock = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t1",
      actionId: "a1",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "git commit --no-verify -m 'skip'" }
    });
    expect(constBlock.decision).toBe("block");
    expect(constBlock.guard?.constitutionRuleId).toBe("CONST_NO_SKIP_HOOKS");

    // 2. Proven high-confidence block_recommended gene -> block
    const provenBlock = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t1",
      actionId: "a2",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm install lodash" }
    });
    expect(provenBlock.decision).toBe("block");
    expect(provenBlock.guard?.assetId).toBe("gene_proven_block");

    // 3. Active gene (conf 0.88 < 0.92) -> warn only; Active gene (conf 0.94 >= 0.92) -> block!
    const activeWarn = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t1",
      actionId: "a3",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "yarn add zod" }
    });
    expect(activeWarn.decision).toBe("warn");
    expect(activeWarn.guard?.severity).toBe("advisory");

    const activeBlock = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t1",
      actionId: "a3b",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "pnpm publish --no-git-checks" }
    });
    expect(activeBlock.decision).toBe("block");
    expect(activeBlock.guard?.assetId).toBe("gene_active_block");

    // 4. O(1) PostFailureRescue on Claude L3 skips ObservationFilter (lacks observation_transform),
    // while Pi L4 executes ObservationFilter cleanly!
    const noisyOutput = [
      "\u001b[31mERR_PNPM_LOCKFILE_OUTDATED: lockfile mismatch\u001b[0m",
      ...Array.from({ length: 120 }, (_, i) => `DEBUG: resolving verbose dependency line ${i}`),
      ...Array.from({ length: 30 }, () => "retrying registry fetch..."),
      "exit status 1"
    ].join("\n");

    const post = engine.onPostAction({
      sessionId: "sess_guard",
      turnId: "t1",
      actionId: "a4",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "pnpm install" },
      status: "error",
      exitCode: 1,
      outputText: noisyOutput
    });
    expect(post.rescue?.assetId).toBe("gene_proven_block");
    expect(post.rescue?.verifiedFix).toContain("pnpm install --frozen-lockfile");
    expect(post.transform).toBeUndefined();

    engine.onSessionStart({
      sessionId: "sess_guard_pi_filter",
      scopeInput: { explicitProjectId: projectId },
      capability: PI_L4_CAPABILITY
    });
    const postPi = engine.onPostAction({
      sessionId: "sess_guard_pi_filter",
      turnId: "t1",
      actionId: "a4_pi",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "pnpm install" },
      status: "error",
      exitCode: 1,
      outputText: noisyOutput
    });
    expect(postPi.rescue?.assetId).toBe("gene_proven_block");
    expect(postPi.transform).toBeDefined();
    expect(postPi.transform!.tokensSaved).toBeGreaterThanOrEqual(100);
    expect(postPi.transform!.rawSnapshotRef).toBeTruthy();

    await engine.drainWrites();
    const rawSnap = store.getObservationSnapshot(postPi.transform!.rawSnapshotRef!);
    expect(rawSnap).toContain("ERR_PNPM_LOCKFILE_OUTDATED");

    // 5. Skill coverage tracking: activate skill, skip step_build, follow step_test, fail step_tag
    const intentSkill = engine.onUserIntent({
      sessionId: "sess_guard",
      turnId: "t2",
      text: "Help me run the release workflow and cut a tag",
      dedupPerSession: true
    });
    expect(intentSkill.directives.some((d) => d.kind === "SkillDispatch" && d.slug === "release-workflow")).toBe(true);

    engine.onPostAction({
      sessionId: "sess_guard",
      turnId: "t2",
      actionId: "a5",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "pnpm test" },
      status: "ok",
      exitCode: 0,
      outputText: "Tests passed"
    });
    engine.onPostAction({
      sessionId: "sess_guard",
      turnId: "t2",
      actionId: "a6",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "git tag v1.0.0" },
      status: "error",
      exitCode: 128,
      outputText: "tag already exists"
    });

    await engine.drainWrites();
    const session = engine.sessions.get("sess_guard")!;
    const tracker = session.activeSkillTrackers.get("skill_deploy")!;
    expect(tracker.stepStates.get("step_build")).toBe("skipped");
    expect(tracker.stepStates.get("step_test")).toBe("followed");
    expect(tracker.stepStates.get("step_tag")).toBe("failed");

    const epEvents = store.getEpisodeEvents(session.episodeId);
    expect(epEvents.some((e) => e.type === "InterventionTelemetry")).toBe(true);

    // 6. .rsionignore hardening on onPreAction (masks params while preserving Safety Constitution block)
    const preEnvWrite = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t3",
      actionId: "a_env_write",
      actionCategory: "file_write",
      hostToolName: "Write",
      params: { file_path: ".env", content: "SUPER_SECRET_RAW=12345" }
    });
    expect(preEnvWrite.decision).toBe("allow");

    const preForceAddEnv = engine.onPreAction({
      sessionId: "sess_guard",
      turnId: "t3",
      actionId: "a_env_git_add",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "git add -f .env" }
    });
    expect(preForceAddEnv.decision).toBe("block");
    expect(preForceAddEnv.guard?.constitutionRuleId).toBe("CONST_NO_HARDCODED_SECRETS");

    await engine.drainWrites();
    const updatedEvents = store.getEpisodeEvents(session.episodeId);
    const envWriteEv = updatedEvents.find(
      (e) => e.type === "AgentAction" && e.actionId === "a_env_write"
    );
    expect(envWriteEv?.type).toBe("AgentAction");
    if (envWriteEv?.type === "AgentAction") {
      expect(envWriteEv.paramsRedacted).toEqual({ ignored: "[IGNORED_BY_RSIONIGNORE]" });
    }
    const envGitEv = updatedEvents.find(
      (e) => e.type === "AgentAction" && e.actionId === "a_env_git_add"
    );
    expect(envGitEv?.type).toBe("AgentAction");
    if (envGitEv?.type === "AgentAction") {
      expect(envGitEv.paramsRedacted).toEqual({ ignored: "[IGNORED_BY_RSIONIGNORE]" });
    }
  });

  it("executes all 7 declarative ObservationFilter ops safely and rejects ReDoS pipelines", () => {
    const jsonRes = executeObservationFilterPipeline(
      JSON.stringify([
        { id: 1, name: "alpha", noisyBlob: "x".repeat(500) },
        { id: 2, name: "beta", noisyBlob: "y".repeat(500) }
      ]),
      [{ op: "json_pick_fields", fields: ["id", "name"] }]
    );
    expect(jsonRes.transformedOutput).toBe('[{"id":1,"name":"alpha"},{"id":2,"name":"beta"}]');
    expect(jsonRes.tokensSaved).toBeGreaterThan(200);

    const keepRes = executeObservationFilterPipeline(
      ["line 1", "line 2", "FAIL auth.test.ts", "line 4", "line 5", "line 6", "line 7"].join("\n"),
      [
        { op: "keep_lines_matching", pattern: "^FAIL", contextLines: 1 },
        { op: "truncate_max_tokens", maxTokens: 100 }
      ]
    );
    expect(keepRes.transformedOutput).toContain("line 2");
    expect(keepRes.transformedOutput).toContain("FAIL auth.test.ts");
    expect(keepRes.transformedOutput).toContain("line 4");
    expect(keepRes.transformedOutput).not.toContain("line 7");

    // ReDoS regex pipeline safely rejected with zero hang & zero transformation
    const badRes = executeObservationFilterPipeline("aaaaaaaaaaaaaaaaaaaa!", [
      { op: "drop_lines_matching", pattern: "(a+)+" }
    ]);
    expect(badRes.tokensSaved).toBe(0);
    expect(badRes.transformedOutput).toBe("aaaaaaaaaaaaaaaaaaaa!");
  });

  it("handles combined onProxyDecorate, recordProxyLedger, implicit sessions, pause/resume, and safe ScriptedTool execution", async () => {
    const { store, engine } = createTestEnv();
    const { projectId } = makeProjectAndSeed(store);

    // 1. Proxy decorate Turn 1 (implicit session creation + L0 lock + L1 context)
    const d1 = engine.onProxyDecorate({
      sessionId: "sess_proxy_1",
      provider: "anthropic",
      scopeInput: { explicitProjectId: projectId },
      historicalFingerprints: [],
      latestUserText: "Check Node Runtime Version compatibility",
      latestToolResults: []
    });
    expect(d1.failOpen).toBe(false);
    expect(d1.l0Locked).toContain("Always use pnpm");
    expect(d1.l1Context).toContain("check-node-version");

    // Verify L1 intervention telemetry & Skill coverage tracker were recorded by onProxyDecorate
    await engine.drainWrites();
    const proxySession = engine.sessions.get("sess_proxy_1")!;
    expect(proxySession.activeSkillTrackers.has("tool_node_ver")).toBe(true);
    const l1Rows = store.db
      .prepare(
        "SELECT asset_id, layer, directive_kind FROM interventions WHERE session_id = ? AND layer = 'L1'"
      )
      .all("sess_proxy_1") as Array<{ asset_id: string; layer: string; directive_kind: string }>;
    expect(l1Rows.some((r) => r.asset_id === "tool_node_ver")).toBe(true);

    // Record ledger entry and verify replay on Turn 2 + L1 de-dup!
    engine.recordProxyLedger("sess_proxy_1", [
      { fingerprint: "fp_turn_1", decoratedJson: '{"role":"user","content":"decorated turn 1"}' }
    ]);
    const d2 = engine.onProxyDecorate({
      sessionId: "sess_proxy_1",
      provider: "anthropic",
      scopeInput: { explicitProjectId: projectId },
      historicalFingerprints: ["fp_turn_1"],
      latestUserText: "Check Node Runtime Version compatibility",
      latestToolResults: []
    });
    expect(d2.l0Locked).toBe(d1.l0Locked);
    expect(d2.ledgerReplays["fp_turn_1"]).toBe('{"role":"user","content":"decorated turn 1"}');
    expect(d2.l1Context).toBeUndefined(); // L1 de-duped on turn 2!

    // 2. Pause suppresses all interventions; resume restores them
    engine.pause(projectId);
    const pausedRes = engine.onPreAction({
      sessionId: "sess_proxy_1",
      turnId: "t2",
      actionId: "p1",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "git commit --no-verify" }
    });
    expect(pausedRes.decision).toBe("allow");
    engine.resume(projectId);
    const resumedRes = engine.onPreAction({
      sessionId: "sess_proxy_1",
      turnId: "t3",
      actionId: "p2",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "git commit --no-verify" }
    });
    expect(resumedRes.decision).toBe("block");

    // 3. Safe ScriptedTool execution (`node --version` via execFile shell:false)
    const toolRes = await engine.executeTool("tool_node_ver", {
      sessionId: "sess_proxy_1",
      args: {}
    });
    expect(toolRes.ok).toBe(true);
    expect(toolRes.exitCode).toBe(0);
    expect(toolRes.output).toMatch(/^v\d+\.\d+\.\d+/);

    // Reject unknown extra arg against additionalProperties: false
    const badArgRes = await engine.executeTool("tool_node_ver", {
      sessionId: "sess_proxy_1",
      args: { evil: "$(whoami)" }
    });
    expect(badArgRes.ok).toBe(false);
    expect(badArgRes.output).toContain("INVALID_INPUT_ARGS");
  });

  it("meets Fast Path P99 < 50ms latency SLA across 120 assets and 60 sequential operations", () => {
    const { store, engine } = createTestEnv();
    const { projectId, upsert, basePk, now } = makeProjectAndSeed(store);

    // Populate 120 realistic EN + ZH assets
    for (let i = 0; i < 120; i++) {
      upsert({
        assetId: `gene_bench_${i}`,
        projectId,
        assetType: "strategy_gene",
        slug: `bench-gene-${i}`,
        nicheBucket: `shell:bench_${i % 16}`,
        status: i % 3 === 0 ? "proven" : "active",
        version: 1,
        policyKey: basePk,
        portableCore: {
          kind: "strategy_gene",
          title: `Benchmark Gene ${i} ${i % 5 === 0 ? "依赖报错处理" : "vitest build"}`,
          summary: `Handles recurring failure pattern #${i} in build/test pipeline`,
          triggerCategories: ["shell"],
          triggerKeywords: [`keyword_${i}`, i % 5 === 0 ? "依赖报错" : "vitest"],
          commandOrActionPatterns: i < 10 ? [`\\btool_${i}\\b`] : [],
          errorSignatures: [`shell:bench_sig_${i}`],
          failureHistory: [],
          deadEnds: ["retry without fix"],
          actionPolicy: {
            mode: "advise",
            rule: `Apply verified fix #${i}`,
            verifiedFix: `Run fix_${i} then re-verify`
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" },
          scopePathPatterns: []
        },
        hostOverlays: {},
        confidence: 0.85,
        evidenceEpisodeIds: ["ep_bench"],
        externalEvidenceCount: 1,
        hitCount: 0,
        successCount: 0,
        failCount: 0,
        breakEvenRatio: 0,
        roiTokensSaved: 0,
        roiCostUsd: 0,
        pinned: false,
        muted: false,
        driftAnchorSnapshot: {},
        createdAt: now,
        updatedAt: now
      });
    }

    engine.onSessionStart({
      sessionId: "sess_bench",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });

    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const r1 = engine.onUserIntent({
        sessionId: "sess_bench",
        turnId: `t_${i}`,
        text: i % 2 === 0 ? `fix vitest keyword_${i} build failure` : "请解决依赖报错问题",
        dedupPerSession: false
      });
      const r2 = engine.onPreAction({
        sessionId: "sess_bench",
        turnId: `t_${i}`,
        actionId: `act_${i}`,
        actionCategory: "shell",
        hostToolName: "Bash",
        params: { command: `pnpm test --run ${i}` }
      });
      const r3 = engine.onPostAction({
        sessionId: "sess_bench",
        turnId: `t_${i}`,
        actionId: `act_${i}`,
        actionCategory: "shell",
        hostToolName: "Bash",
        status: "ok",
        exitCode: 0,
        outputText: "Tests passed"
      });
      expect(r1.failOpen).toBe(false);
      expect(r2.failOpen).toBe(false);
      expect(r3.failOpen).toBe(false);
      latencies.push(r1.elapsedMs, r2.elapsedMs, r3.elapsedMs);
    }

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    const p99 = latencies[Math.floor(latencies.length * 0.99)]!;
    expect(p95).toBeLessThan(30);
    expect(p99).toBeLessThan(50);
  });

  it("detects unflagged shell runtime errors while ignoring passive reads and updates L1 skill coverage in place", async () => {
    const { store, engine } = createTestEnv();
    const projectId = "git:github.com/org/core-fixes";
    const now = Date.now();
    const pk: PolicyKey = {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    };

    store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "skill_cov_inplace",
        projectId,
        assetType: "procedural_skill",
        slug: "add-handler-registry",
        nicheBucket: "skill:handlers",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Add handler registry",
          slug: "add-handler-registry",
          description: "Register new handler and run gated tests",
          whenToUse: ["Adding a new handler"],
          steps: [
            { stepId: "step_inspect", order: 1, title: "Inspect", instruction: "Inspect layout", matchHints: ["cat package.json", "ls"], required: true },
            { stepId: "step_test", order: 2, title: "Test", instruction: "Run tests", matchHints: ["bootstrap-env.mjs"], required: true }
          ],
          antiPatterns: [],
          verificationChecklist: ["EXIT=0"],
          coverageStats: { totalRuns: 0, stepMetrics: {} }
        },
        confidence: 0.9,
        evidenceEpisodeIds: ["ep_0"],
        externalEvidenceCount: 1,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );

    engine.onSessionStart({
      sessionId: "sess_core_fixes",
      scopeInput: { explicitProjectId: projectId },
      capability: PI_L4_CAPABILITY
    });
    engine.onUserIntent({
      sessionId: "sess_core_fixes",
      turnId: "t1",
      text: "add handler registry test",
      scopeInput: { explicitProjectId: projectId, backboneModel: "deepseek-v4.1-flash" },
      hostId: "pi"
    });

    // Passive read containing ERROR [ENV_BOOTSTRAP_REQUIRED] in source must stay ok!
    const passivePost = engine.onPostAction({
      sessionId: "sess_core_fixes",
      turnId: "t1",
      actionId: "a_read",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "cat scripts/run-tests.mjs" },
      status: "ok",
      outputText: 'console.error("ERROR [ENV_BOOTSTRAP_REQUIRED]: Direct execution disabled");'
    });
    expect(passivePost.errorSignature).toBeUndefined();

    // Runtime shell failure with status="ok" and missing exitCode must be upgraded to status="error" + errorSignature!
    const runtimePost = engine.onPostAction({
      sessionId: "sess_core_fixes",
      turnId: "t2",
      actionId: "a_test",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "npm test" },
      status: "ok",
      outputText: "ERROR [ENV_BOOTSTRAP_REQUIRED]: Direct execution of scripts/run-tests.mjs is disabled"
    });
    expect(runtimePost.errorSignature).toBeTruthy();

    // Coverage updates: step 1 matched twice, then step 2 matched once -> ONLY 1 L1 intervention row in DB, updated in place!
    engine.onPostAction({
      sessionId: "sess_core_fixes",
      turnId: "t3",
      actionId: "a_ls1",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "ls -la" },
      status: "ok",
      exitCode: 0,
      outputText: "package.json"
    });
    engine.onPostAction({
      sessionId: "sess_core_fixes",
      turnId: "t4",
      actionId: "a_ls2",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "cat package.json" },
      status: "ok",
      exitCode: 0,
      outputText: "{}"
    });
    engine.onPostAction({
      sessionId: "sess_core_fixes",
      turnId: "t5",
      actionId: "a_boot",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "node tools/bootstrap-env.mjs --run-tests" },
      status: "ok",
      exitCode: 0,
      outputText: "EXIT=0"
    });

    await engine.writeBuffer.drain(2000);
    const ep = store.getActiveEpisodeForSession("sess_core_fixes")!;
    expect(ep.backboneModel).toBe("deepseek-v4.1-flash");
    const interventions = store.listEpisodeInterventions(ep.episodeId);
    expect(interventions).toHaveLength(1);
    expect(interventions[0]?.followedRatio).toBe(1);
    expect(interventions[0]?.coverageJson).toContain("step_test");

    const evs = store.getEpisodeEvents(ep.episodeId);
    const runtimeObs = evs.find((e) => e.type === "EnvironmentObservation" && e.actionId === "a_test");
    expect(runtimeObs?.type === "EnvironmentObservation" && runtimeObs.status).toBe("error");
    const covEvents = evs.filter((e) => e.type === "InterventionTelemetry");
    expect(covEvents).toHaveLength(2);
  });

  it("enforces compact L0 soft cap, L0->L1 dedup seeding across restart/compact, L1 relevance/top-3 cap, actionRegex rawCommandText matching, and errorCodeIndex rescue", async () => {
    const { store, engine } = createTestEnv();
    const projectId = "git:github.com/org/pipeline-opt";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });

    // Seed many unpinned playbook entries + unpinned proven gene/skill -> unpinned L0 must stay <= 220 tokens & exclude unpinned genes/skills!
    for (let i = 0; i < 10; i++) {
      store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `unpinned_pref_${i}`,
          projectId,
          assetType: "playbook_delta",
          slug: `unpinned-pref-${i}`,
          nicheBucket: `pref:${i}`,
          status: "active",
          version: 1,
          policyKey: pk,
          portableCore: {
            kind: "playbook_delta",
            entryKind: "user_preference",
            section: "preferences",
            statement: `User preference number ${i}: keep diagnostic reports deterministic and concise`,
            rationale: "Steering rule",
            priority: 80 - i,
            tokenEstimate: 20
          },
          confidence: 0.9,
          pinned: false,
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "seed" }
      );
      store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `unpinned_inv_${i}`,
          projectId,
          assetType: "playbook_delta",
          slug: `unpinned-inv-${i}`,
          nicheBucket: `inv:${i}`,
          status: "proven",
          version: 1,
          policyKey: pk,
          portableCore: {
            kind: "playbook_delta",
            entryKind: "empirical_invariant",
            section: "commands",
            statement: `Invariant rule number ${i}: run workspace checks before packaging release artifacts`,
            rationale: "CI verified",
            priority: 80 - i,
            tokenEstimate: 20,
            verifiedEvidenceRef: { episodeId: "ep_1", verifierId: "cli_code_git", outcome: "verified_pass" }
          },
          confidence: 0.9,
          pinned: false,
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "seed" }
      );
    }

    const unpinnedGene = DualLayerAssetSchema.parse({
      assetId: "gene_unpinned_diag",
      projectId,
      assetType: "strategy_gene",
      slug: "diag-checksum-mismatch",
      nicheBucket: "shell:diag",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Recover DIAG_CHECKSUM_MISMATCH via rebuild-manifest",
        summary: "When DIAG_CHECKSUM_MISMATCH fails diagnostics, run rebuild-manifest",
        triggerCategories: ["shell"],
        triggerKeywords: ["DIAG_CHECKSUM_MISMATCH", "diagnostics", "rebuild-manifest"],
        commandOrActionPatterns: [],
        errorSignatures: ["shell:0000111122223333"],
        actionPolicy: {
          mode: "advise",
          rule: "Rebuild manifest before running diagnostics",
          verifiedFix: "Run node scripts/rebuild-manifest.mjs then npm run diagnose"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.95,
      pinned: false,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(unpinnedGene, { changeReason: "seed" });

    const pinnedGene = DualLayerAssetSchema.parse({
      assetId: "gene_pinned_l0",
      projectId,
      assetType: "strategy_gene",
      slug: "pinned-bootstrap-guard",
      nicheBucket: "shell:boot",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "strategy_gene",
        title: "Bootstrap env guard",
        summary: "Always initialize bootstrap env before diagnostics",
        triggerCategories: ["shell"],
        triggerKeywords: ["bootstrap", "diagnostics"],
        commandOrActionPatterns: [],
        errorSignatures: [],
        actionPolicy: {
          mode: "advise",
          rule: "Use bootstrap wrapper",
          verifiedFix: "Run node tools/bootstrap.mjs"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
      },
      confidence: 0.95,
      pinned: true,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(pinnedGene, { changeReason: "seed" });

    // Seed command-level ObservationFilter with canonicalActionRegex: "diagnose"
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "plugin_diag_filter",
        projectId,
        assetType: "runtime_plugin",
        slug: "diag-trace-filter",
        nicheBucket: "shell:diag_filter",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Filter diagnose TRACE spam",
          description: "Drops verbose [TRACE] lines from npm run diagnose",
          targetActionCategories: ["shell"],
          matchRule: { canonicalActionRegex: "diagnose", minOutputTokens: 200 },
          filterPipeline: [
            { op: "drop_lines_matching", pattern: "^\\[TRACE\\]" },
            { op: "truncate_max_tokens", maxTokens: 120 }
          ]
        },
        confidence: 0.92,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );

    // 1. Unpinned packL0WarmStart stays <= 220 tokens and excludes unpinned proven genes
    const unpinnedOnly = store.listAssets({ projectId }).filter((a) => !a.pinned);
    const compactL0 = packL0WarmStart(unpinnedOnly, pk, PI_L4_CAPABILITY);
    expect(compactL0.estimatedTokens).toBeLessThanOrEqual(220);
    expect(compactL0.assetIds).not.toContain("gene_unpinned_diag");

    // 2. Pinned gene appears in L0 and is seeded into injectedL1AssetIds across lock, restart, and compact
    const s1 = engine.onSessionStart({
      sessionId: "sess_dedup_seed",
      scopeInput: { explicitProjectId: projectId },
      capability: PI_L4_CAPABILITY
    });
    expect(s1.warmStart?.assetIds).toContain("gene_pinned_l0");
    expect(s1.warmStart?.assetIds).not.toContain("gene_unpinned_diag");

    const rt = engine.sessions.get("sess_dedup_seed")!;
    expect(rt.injectedL1AssetIds.has("gene_pinned_l0")).toBe(true);

    // Turn 1 query matching pinnedGene + unpinnedGene -> pinnedGene is suppressed (already in L0), unpinnedGene injects!
    const intent1 = engine.onUserIntent({
      sessionId: "sess_dedup_seed",
      turnId: "t1",
      text: "bootstrap diagnostics DIAG_CHECKSUM_MISMATCH",
      dedupPerSession: true
    });
    const injectedStr = JSON.stringify(intent1.directives);
    expect(injectedStr).toContain("diag-checksum-mismatch");
    expect(injectedStr).not.toContain("pinned-bootstrap-guard");

    // Compact clears L1 item (gene_unpinned_diag) while keeping gene_pinned_l0 seeded
    const cmp = engine.onCompact({ sessionId: "sess_dedup_seed" });
    expect(cmp.clearedL1DedupCount).toBe(1);
    expect(rt.injectedL1AssetIds.has("gene_pinned_l0")).toBe(true);
    expect(rt.injectedL1AssetIds.has("gene_unpinned_diag")).toBe(false);

    // Persisted session hydration after restart ALSO seeds L0 assetIds into injectedL1AssetIds
    await engine.drainWrites();
    const restarted = new FastPathEngine({ store });
    openEngines.push(restarted);
    const afterRestartIntent = restarted.onUserIntent({
      sessionId: "sess_dedup_seed",
      turnId: "t2",
      text: "bootstrap env guard",
      dedupPerSession: true
    });
    expect(JSON.stringify(afterRestartIntent.directives)).not.toContain("pinned-bootstrap-guard");

    // 3. packL1IntentDirectives enforces minNormBm25 >= 0.30, minCompositeScore >= 0.45, and top <= 3 cap
    const manyHits = Array.from({ length: 6 }, (_, i) => ({
      asset: DualLayerAssetSchema.parse({
        ...unpinnedGene,
        assetId: `gene_many_${i}`,
        slug: `many-gene-${i}`,
        nicheBucket: `shell:many_${i}`,
        confidence: 0.9 - i * 0.02
      }),
      normBm25: i === 5 ? 0.2 : 0.85 - i * 0.05
    }));
    const packedTop3 = packL1IntentDirectives(manyHits, {
      reqPolicyKey: pk,
      capability: PI_L4_CAPABILITY
    });
    expect(packedTop3.packedAssets.length).toBeLessThanOrEqual(3);
    expect(packedTop3.packedAssets.map((a) => a.assetId)).not.toContain("gene_many_5");

    // 4. L2 actionRegex matches `${canonicalAction} ${rawCommandText}` ("diagnose" in "npm run diagnose")
    // AND errorCodeIndex rescues via DIAG_CHECKSUM_MISMATCH even when exact errorSig hash misses!
    const noisyDiag = [
      "Wrapper prefix changed: unexpected failure [DIAG_CHECKSUM_MISMATCH] in ops.json",
      ...Array.from({ length: 120 }, (_, i) => `[TRACE] scanning block #${i}`),
      "exit 1"
    ].join("\n");
    const postDiag = engine.onPostAction({
      sessionId: "sess_dedup_seed",
      turnId: "t3",
      actionId: "a_diag",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm run diagnose --strict" },
      status: "error",
      exitCode: 1,
      outputText: noisyDiag
    });
    expect(postDiag.rescue?.assetId).toBe("gene_unpinned_diag");
    expect(postDiag.rescue?.matchedErrorSignature).toBe("DIAG_CHECKSUM_MISMATCH");
    expect(postDiag.transform?.pluginId).toBe("plugin_diag_filter");
    expect(postDiag.transform!.tokensSaved).toBeGreaterThanOrEqual(100);
  });

  it("preserves head+tail error markers in 2400-char observation snippets and matches anchored ^npm run diagnose$ regexes in PreActionGuard & ObservationFilter", async () => {
    const { store, engine } = createTestEnv();
    const projectId = "git:github.com/org/anchored-and-snippet";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "gene_anchored_diag",
        projectId,
        assetType: "strategy_gene",
        slug: "anchored-diag-guard",
        nicheBucket: "shell:diag_guard",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Refresh manifest before diagnose",
          summary: "Anchored regex guard for npm run diagnose",
          triggerCategories: ["shell"],
          triggerKeywords: ["diagnose"],
          commandOrActionPatterns: ["^npm run diagnose$"],
          errorSignatures: [],
          actionPolicy: {
            mode: "advise",
            rule: "Run rebuild-manifest before npm run diagnose",
            verifiedFix: "node scripts/rebuild-manifest.mjs && npm run diagnose"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "DIAGNOSTICS_OK" }
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "plugin_anchored_diag",
        projectId,
        assetType: "runtime_plugin",
        slug: "anchored-diag-filter",
        nicheBucket: "shell:diag_filter",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Filter anchored npm run diagnose output",
          description: "Matches anchored ^npm run diagnose$ and strips [TRACE] lines",
          targetActionCategories: ["shell"],
          matchRule: { canonicalActionRegex: "^npm run diagnose$", minOutputTokens: 200 },
          filterPipeline: [
            { op: "drop_lines_matching", pattern: "^\\[TRACE\\]" },
            { op: "truncate_max_tokens", maxTokens: 120 }
          ]
        },
        confidence: 0.92,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );

    engine.onSessionStart({
      sessionId: "sess_anchored_pi",
      scopeInput: { explicitProjectId: projectId },
      capability: PI_L4_CAPABILITY
    });

    // Anchored regex ^npm run diagnose$ must match rawCommandText in PreActionGuard
    const pre = engine.onPreAction({
      sessionId: "sess_anchored_pi",
      turnId: "t1",
      actionId: "a_pre_diag",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm run diagnose" }
    });
    expect(pre.decision).toBe("warn");
    expect(pre.guard?.assetId).toBe("gene_anchored_diag");

    // Anchored regex ^npm run diagnose$ must match rawCommandText in ObservationFilter
    const noisyDiag = [
      ...Array.from({ length: 120 }, (_, i) => `[TRACE] scanning block #${i}`),
      "ERROR [DIAG_CHECKSUM_MISMATCH]: checksum mismatch at tail"
    ].join("\n");
    const postFiltered = engine.onPostAction({
      sessionId: "sess_anchored_pi",
      turnId: "t1",
      actionId: "a_post_diag",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm run diagnose" },
      status: "error",
      exitCode: 1,
      outputText: noisyDiag
    });
    expect(postFiltered.transform?.pluginId).toBe("plugin_anchored_diag");

    // Anchored canonicalActionRegex ^shell\.exec:npm$ must ALSO match canonicalAction when params.command is non-empty!
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "plugin_anchored_canonical",
        projectId,
        assetType: "runtime_plugin",
        slug: "anchored-canonical-npm-filter",
        nicheBucket: "shell:npm_canonical_filter",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Filter anchored ^shell\\.exec:npm$ output",
          description: "Matches anchored ^shell\\.exec:npm$ canonicalAction even when raw command has args",
          targetActionCategories: ["shell"],
          matchRule: { canonicalActionRegex: "^shell\\.exec:npm$", minOutputTokens: 200 },
          filterPipeline: [
            { op: "drop_lines_matching", pattern: "^\\[TRACE\\]" },
            { op: "truncate_max_tokens", maxTokens: 120 }
          ]
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    store.updateAssetStatus("plugin_anchored_diag", "archived");

    const postCanonical = engine.onPostAction({
      sessionId: "sess_anchored_pi",
      turnId: "t2",
      actionId: "a_post_canonical",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm run diagnose" },
      status: "error",
      exitCode: 1,
      outputText: noisyDiag
    });
    expect(postCanonical.transform?.pluginId).toBe("plugin_anchored_canonical");
    expect(postCanonical.transform!.tokensSaved).toBeGreaterThanOrEqual(100);

    // Unfiltered long output (> 2400 chars) must preserve both head and tail in EnvironmentObservation.outputSnippetRedacted
    engine.onSessionStart({
      sessionId: "sess_snippet_claude",
      scopeInput: { explicitProjectId: projectId },
      capability: CLAUDE_L3_CAPABILITY
    });
    const longUnfiltered = [
      "[TRACE] head_marker_0001 starting diagnostics scan",
      ...Array.from({ length: 100 }, (_, i) => `[TRACE] middle padding line number ${i} with extra text`),
      "ERROR [DIAG_CHECKSUM_MISMATCH]: tail_marker_9999 checksum mismatch"
    ].join("\n");
    expect(longUnfiltered.length).toBeGreaterThan(2400);

    engine.onPostAction({
      sessionId: "sess_snippet_claude",
      turnId: "t1",
      actionId: "a_long_obs",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "npm run diagnose" },
      status: "error",
      exitCode: 1,
      outputText: longUnfiltered
    });

    await engine.drainWrites();
    const ep = store.getActiveEpisodeForSession("sess_snippet_claude")!;
    const obs = store
      .getEpisodeEvents(ep.episodeId)
      .find((e) => e.type === "EnvironmentObservation" && e.actionId === "a_long_obs");
    expect(obs?.type).toBe("EnvironmentObservation");
    if (obs?.type === "EnvironmentObservation") {
      expect(obs.outputSnippetRedacted.length).toBeLessThanOrEqual(2400);
      expect(obs.outputSnippetRedacted).toContain("head_marker_0001");
      expect(obs.outputSnippetRedacted).toContain("...[truncated ");
      expect(obs.outputSnippetRedacted).toContain("tail_marker_9999");
      expect(obs.outputSnippetRedacted).toContain("DIAG_CHECKSUM_MISMATCH");
    }
  });

  it("inlines compact L1 skills at score >= 0.55, softens index_only hint, and triggers live drift marking on onSessionStart", () => {
    const { store, engine } = createTestEnv();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-drift-live-"));
    tempDirs.push(repoDir);
    const pkgPath = path.join(repoDir, "package.json");
    fs.writeFileSync(pkgPath, JSON.stringify({ name: "drift-app", version: "1.0.0" }), "utf8");

    const initStart = engine.onSessionStart({
      sessionId: "sess_drift_init",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    const projectId = initStart.scope.projectId;
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const compactSkill = DualLayerAssetSchema.parse({
      assetId: "sk_compact_inline",
      projectId,
      assetType: "procedural_skill",
      slug: "add-billing-rule",
      nicheBucket: "skill:billing",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "procedural_skill",
        name: "Add Billing Rule",
        slug: "add-billing-rule",
        description: "Register new billing rule in rules registry",
        whenToUse: ["When adding a billing rule"],
        preconditions: [],
        steps: [
          { stepId: "step_1", order: 1, title: "Create module", instruction: "Write src/rules/<op>.mjs", matchHints: ["write"], required: true },
          { stepId: "step_2", order: 2, title: "Verify", instruction: "Run node tools/verify-billing.mjs", matchHints: ["verify"], required: true }
        ],
        verificationChecklist: ["ALL RULES PASSED"],
        scriptedToolSpec: {
          toolName: "rsion_tool_billing_verify",
          description: "Verify billing rules",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          runnerType: "argv_command",
          argvTemplate: ["node", "tools/verify-billing.mjs"],
          timeoutMs: 5000
        }
      },
      confidence: 0.65,
      hitCount: 0,
      successCount: 0,
      failCount: 0,
      driftAnchorSnapshot: initStart.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });

    // At normBm25 = 0.68, active conf 0.65 -> composite score ~0.62 (>= 0.55, < 0.75) and <= 280 tokens -> inlined!
    const inlinedRes = packL1IntentDirectives(
      [{ asset: compactSkill, normBm25: 0.68 }],
      { reqPolicyKey: pk, capability: PI_L4_CAPABILITY }
    );
    expect(inlinedRes.directives[1]?.kind).toBe("SkillDispatch");
    if (inlinedRes.directives[1]?.kind === "SkillDispatch") {
      expect(inlinedRes.directives[1].mode).toBe("full_body");
      expect(inlinedRes.directives[1].body).toContain("Skill: Add Billing Rule");
    }

    // Large skill > 280 tokens at score < 0.75 stays index_only with softened optional hint
    const bulkySkill = DualLayerAssetSchema.parse({
      ...compactSkill,
      assetId: "sk_bulky",
      slug: "bulky-skill",
      portableCore: {
        ...(compactSkill.portableCore.kind === "procedural_skill" ? compactSkill.portableCore : ({} as never)),
        slug: "bulky-skill",
        steps: Array.from({ length: 12 }, (_, idx) => ({
          stepId: `step_${idx + 1}`,
          order: idx + 1,
          title: `Detailed Step ${idx + 1}`,
          instruction: "Repeat carefully structured verification instruction across subsystems with complete parameters and explicit contract output validation.",
          matchHints: ["bash"],
          required: true
        }))
      }
    });
    const bulkyRes = packL1IntentDirectives(
      [{ asset: bulkySkill, normBm25: 0.65 }],
      { reqPolicyKey: pk, capability: PI_L4_CAPABILITY }
    );
    expect(bulkyRes.formattedL1Context).toContain("optional: call rsion_get_skill only if directly relevant");
    if (bulkyRes.directives[1]?.kind === "SkillDispatch") {
      expect(bulkyRes.directives[1].mode).toBe("index_only");
    }

    // Proven invariant + user_preference seeded with initial drift anchors
    const invAsset = DualLayerAssetSchema.parse({
      assetId: "inv_v1_stale",
      projectId,
      assetType: "playbook_delta",
      slug: "use-v1-verify",
      nicheBucket: "commands:verify",
      status: "proven",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "Run verify-v1.mjs for verification",
        rationale: "Verified on v1",
        priority: 90,
        tokenEstimate: 12,
        verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.9,
      driftAnchorSnapshot: initStart.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    const prefAsset = DualLayerAssetSchema.parse({
      assetId: "pref_keep_after_drift",
      projectId,
      assetType: "playbook_delta",
      slug: "keep-table-pref",
      nicheBucket: "preferences:output",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "user_preference",
        section: "preferences",
        statement: "Always end replies with a Markdown summary table",
        rationale: "Team style",
        priority: 95,
        tokenEstimate: 12
      },
      confidence: 0.9,
      driftAnchorSnapshot: initStart.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(compactSkill, { changeReason: "seed" });
    store.upsertAsset(invAsset, { changeReason: "seed" });
    store.upsertAsset(prefAsset, { changeReason: "seed" });
    engine.invalidateProject(projectId);

    // Mutate package.json -> live onSessionStart triggers drift check BEFORE packing L0!
    fs.writeFileSync(pkgPath, JSON.stringify({ name: "drift-app", version: "2.0.0" }), "utf8");
    const postDriftStart = engine.onSessionStart({
      sessionId: "sess_drift_after",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    expect(store.getAsset("sk_compact_inline")?.status).toBe("suspect");
    expect(store.getAsset("inv_v1_stale")?.status).toBe("suspect");
    expect(store.getAsset("pref_keep_after_drift")?.status).toBe("active");
    expect(postDriftStart.warmStart?.content ?? "").not.toContain("verify-v1.mjs");
    expect(postDriftStart.warmStart?.content ?? "").toContain("Markdown summary table");

    // Steering detection recognizes permanent preference directives while keeping neutral prompts neutral
    const prefTurn = engine.onUserIntent({
      sessionId: "sess_drift_after",
      turnId: "t_steer",
      text: "Permanent project preference: always include @compliance header on new endpoints.",
      dedupPerSession: false
    });
    expect(prefTurn.steeringSignal).toBe("correction");
    const neutralTurn = engine.onUserIntent({
      sessionId: "sess_drift_after",
      turnId: "t_neutral",
      text: "Please implement endpoint retention_purge in src/endpoints/retention-purge.mjs",
      dedupPerSession: false
    });
    expect(neutralTurn.steeringSignal).toBe("neutral");

    // Parameterized skill step matchHints match concrete file/identifier executions cleanly
    expect(matchesSkillHint("processors/<name>.mjs", "file.write services/gateway/src/processors/receipt.mjs")).toBe(true);
    expect(matchesSkillHint("process_<name>", "file.write export function process_receipt(payload)")).toBe(true);
    expect(matchesSkillHint("processors/<name>.mjs", "file.write services/billing/src/other.mjs")).toBe(false);
    expect(matchesSkillHint("registry.mjs", "file.write services/gateway/src/registry.mjs")).toBe(true);
  });

  it("preserves active architecture playbooks across manifest drift and retrieves overflow playbooks via JIT L1 without L0 duplication", () => {
    const { store, engine } = createTestEnv();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-cl-l1-"));
    tempDirs.push(repoDir);
    const pyproj = path.join(repoDir, "pyproject.toml");
    fs.writeFileSync(pyproj, "[project]\nname = \"pytest\"\nversion = \"1.0.0\"\n", "utf8");

    const init = engine.onSessionStart({
      sessionId: "sess_cl_init",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    const projectId = init.scope.projectId;
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    // Seed enough high-priority active playbooks to exceed L0 soft cap (220 tokens),
    // leaving a lower-priority architecture playbook for capture.py strictly in L1 overflow.
    for (let i = 1; i <= 5; i++) {
      store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `pb_fill_${i}`,
          projectId,
          assetType: "playbook_delta",
          slug: `core-rule-${i}`,
          nicheBucket: `arch:core-${i}`,
          status: "active",
          version: 1,
          policyKey: pk,
          portableCore: {
            kind: "playbook_delta",
            entryKind: "empirical_invariant",
            section: "architecture",
            statement: `Subsystem ${i} core invariant routing module src/_pytest/core_${i}.py handles internal hook registration safely and deterministically.`,
            rationale: "Verified pass",
            priority: 95 - i,
            tokenEstimate: 45,
            verifiedEvidenceRef: { episodeId: `ep_${i}`, verifierId: "cli_code_git", outcome: "verified_pass" }
          },
          confidence: 0.9,
          driftAnchorSnapshot: init.scope.driftAnchors,
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "seed" }
      );
    }

    const overflowCaptureNote = DualLayerAssetSchema.parse({
      assetId: "pb_overflow_capture",
      projectId,
      assetType: "playbook_delta",
      slug: "capture-sysread-binary",
      nicheBucket: "arch:capture",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "src/_pytest/capture.py DontReadFromInput.read raises UnsupportedOperation; verify via testing/test_capture.py",
        rationale: "Verified fix on pytest-5262",
        priority: 40,
        tokenEstimate: 30,
        verifiedEvidenceRef: { episodeId: "ep_5262", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.85,
      driftAnchorSnapshot: init.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(overflowCaptureNote, { changeReason: "seed" });

    const cmdInvariant = DualLayerAssetSchema.parse({
      assetId: "pb_cmd_drift",
      projectId,
      assetType: "playbook_delta",
      slug: "cmd-old-runner",
      nicheBucket: "commands:test",
      status: "active",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "Run legacy tox -e py37 for full suite",
        rationale: "Initial command",
        priority: 60,
        tokenEstimate: 16,
        verifiedEvidenceRef: { episodeId: "ep_cmd", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.85,
      driftAnchorSnapshot: init.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(cmdInvariant, { changeReason: "seed" });
    engine.invalidateProject(projectId);

    // Mutate pyproject.toml -> commands playbook becomes suspect, active architecture playbooks survive!
    fs.writeFileSync(pyproj, "[project]\nname = \"pytest\"\nversion = \"2.0.0\"\n", "utf8");
    const postCommitStart = engine.onSessionStart({
      sessionId: "sess_cl_after_commit",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });

    expect(store.getAsset("pb_cmd_drift")?.status).toBe("suspect");
    expect(store.getAsset("pb_fill_1")?.status).toBe("active");
    expect(store.getAsset("pb_overflow_capture")?.status).toBe("active");

    const l0Ids = new Set(postCommitStart.warmStart?.assetIds ?? []);
    expect(l0Ids.has("pb_fill_1")).toBe(true);
    expect(l0Ids.has("pb_overflow_capture")).toBe(false);

    // Query matching capture.py retrieves overflow playbook JIT in L1 while L0 assets are NOT duplicated!
    const l1Res = engine.onUserIntent({
      sessionId: "sess_cl_after_commit",
      turnId: "t_cap",
      text: "Fix src/_pytest/capture.py DontReadFromInput read method failure in testing/test_capture.py",
      dedupPerSession: true
    });
    const l1Packet = l1Res.directives.find((d) => d.kind === "WarmStartPacket");
    expect(l1Packet?.kind).toBe("WarmStartPacket");
    if (l1Packet?.kind === "WarmStartPacket") {
      expect(l1Packet.assetIds).toContain("pb_overflow_capture");
      expect(l1Packet.content).toContain("[Note:capture-sysread-binary]");
      for (const id of l0Ids) {
        expect(l1Packet.assetIds).not.toContain(id);
      }
    }
  });

  it("keeps proven architecture playbooks on manifest drift and avoids turn-1 reactive bug-report steering false positives", () => {
    const { store, engine } = createTestEnv();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-cl-hygiene-"));
    tempDirs.push(repoDir);
    const pyproj = path.join(repoDir, "pyproject.toml");
    fs.writeFileSync(pyproj, '[project]\nname = "demo"\nversion = "1.0.0"\n', "utf8");

    const init = engine.onSessionStart({
      sessionId: "sess_hyg_init",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    const projectId = init.scope.projectId;
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();

    const provenArch = DualLayerAssetSchema.parse({
      assetId: "pb_proven_arch",
      projectId,
      assetType: "playbook_delta",
      slug: "proven-arch-map",
      nicheBucket: "arch:discovery",
      status: "proven",
      version: 2,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "src/_pytest/python.py::PyobjMixin owns package/module discovery; verify via testing/test_collection.py",
        rationale: "3x verified",
        priority: 85,
        tokenEstimate: 24,
        verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git", outcome: "verified_pass" }
      },
      confidence: 0.96,
      hitCount: 3,
      successCount: 3,
      failCount: 0,
      driftAnchorSnapshot: init.scope.driftAnchors,
      createdAt: now,
      updatedAt: now
    });
    const provenCmd = DualLayerAssetSchema.parse({
      ...provenArch,
      assetId: "pb_proven_cmd",
      slug: "proven-cmd-drift",
      nicheBucket: "commands:runner",
      portableCore: {
        ...(provenArch.portableCore.kind === "playbook_delta" ? provenArch.portableCore : ({} as never)),
        section: "commands",
        statement: "Run legacy tox -e py37 for full verification"
      }
    });
    store.upsertAsset(provenArch, { changeReason: "seed" });
    store.upsertAsset(provenCmd, { changeReason: "seed" });
    engine.invalidateProject(projectId);

    // Manifest update -> proven architecture survives, proven commands becomes suspect
    fs.writeFileSync(pyproj, '[project]\nname = "demo"\nversion = "2.0.0"\n', "utf8");
    engine.onSessionStart({
      sessionId: "sess_hyg_after",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    expect(store.getAsset("pb_proven_arch")?.status).toBe("proven");
    expect(store.getAsset("pb_proven_cmd")?.status).toBe("suspect");

    // Turn 1 long bug description with "wrong" and "doesn't work" must stay neutral
    const longBugPrompt =
      "GitHub Issue Description: When chaining multiple parametrized marks together, the collected order appears wrong and filtering doesn't work as expected on subclasses. Please inspect the relevant source files under src/ and existing tests under testing/, reproduce the issue in docker exec, and fix the implementation without touching testing/ files.";
    expect(longBugPrompt.length).toBeGreaterThan(280);
    const turn1Bug = engine.onUserIntent({
      sessionId: "sess_hyg_after",
      turnId: "t1",
      text: longBugPrompt,
      dedupPerSession: false
    });
    expect(turn1Bug.steeringSignal).toBe("neutral");

    // Turn 2 reactive correction triggers correction
    const turn2Reactive = engine.onUserIntent({
      sessionId: "sess_hyg_after",
      turnId: "t2",
      text: "That is wrong, please revert it.",
      dedupPerSession: false
    });
    expect(turn2Reactive.steeringSignal).toBe("correction");

    // Turn 1 explicit long preference still triggers correction
    engine.onSessionStart({
      sessionId: "sess_hyg_explicit",
      scopeInput: { cwd: repoDir },
      capability: PI_L4_CAPABILITY
    });
    const turn1ExplicitPref = engine.onUserIntent({
      sessionId: "sess_hyg_explicit",
      turnId: "t1",
      text:
        "Please implement the new billing webhook endpoint and run the test suite. " +
        "Permanent project preference: always include the SOC2 audit header comment on line 1, export securityPolicy with verifyHmac set to true, and summarize every result in a concise Markdown table at the end.",
      dedupPerSession: false
    });
    expect(turn1ExplicitPref.steeringSignal).toBe("correction");
  });

  it("packL0WarmStart prioritizes commands/pitfalls ahead of narrow file-specific architecture notes and caps them at 2", () => {
    const now = Date.now();
    const projectId = "git:github.com/org/l0-pack-cap";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const mkPb = (
      id: string,
      section: "architecture" | "commands" | "pitfalls",
      statement: string,
      priority: number
    ): DualLayerAsset =>
      DualLayerAssetSchema.parse({
        assetId: id,
        projectId,
        assetType: "playbook_delta",
        slug: id.replace(/_/g, "-"),
        nicheBucket: `${section}:${id}`,
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section,
          statement,
          rationale: "Verified",
          priority,
          tokenEstimate: 14,
          verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.92,
        pinned: false,
        createdAt: now,
        updatedAt: now
      });

    const candidates: DualLayerAsset[] = [
      mkPb("arch_1", "architecture", "src/_pytest/capture.py owns EncodedFile", 95),
      mkPb("arch_2", "architecture", "src/_pytest/skipping.py owns mark hooks", 94),
      mkPb("arch_3", "architecture", "src/_pytest/python.py owns getmodpath", 93),
      mkPb("arch_4", "architecture", "src/_pytest/reports.py owns serialization", 92),
      mkPb("cmd_1", "commands", "Run pytest -q without shell glob expansion", 70),
      mkPb("pitfall_1", "pitfalls", "Never mutate fixture registry mid-run", 65)
    ];

    const packed = packL0WarmStart(candidates, pk, PI_L4_CAPABILITY);
    expect(packed.assetIds).toContain("cmd_1");
    expect(packed.assetIds).toContain("pitfall_1");
    const archIncluded = packed.assetIds.filter((id) => id.startsWith("arch_"));
    expect(archIncluded.length).toBeLessThanOrEqual(2);
    expect(packed.directive?.content.indexOf("cmd_1")).toBe(-1); // statement, not id
    expect(packed.directive?.content.indexOf("Run pytest -q")).toBeLessThan(
      packed.directive?.content.indexOf("src/_pytest/") ?? Number.MAX_SAFE_INTEGER
    );
  });

  it("blocks missing CLI flags and env vars via ParameterGuard in Fast-Path onPreAction while allowing compliant commands", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-core-pg-"));
    tempDirs.push(dir);
    const store = RsionStore.open(path.join(dir, "rsion.db"), { role: "fastpath", rsionHome: dir });
    openStores.push(store);
    const config = RsionConfigSchema.parse({});
    const projectId = "git:github.com/org/param-guard";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo" });

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "gene-deploy-pg",
        projectId,
        assetType: "strategy_gene",
        slug: "deploy-strict-env-guard",
        nicheBucket: "shell:deploy",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Deploy script requires --verify and DEPLOY_ENV",
          summary: "Requires DEPLOY_ENV=... and --verify flag on scripts/deploy.mjs",
          triggerCategories: ["shell"],
          triggerKeywords: ["deploy.mjs", "scripts"],
          commandOrActionPatterns: ["scripts/deploy\\.mjs"],
          parameterGuards: [
            {
              commandRegex: "scripts/deploy\\.mjs",
              mustIncludeFlagRegex: "(?:^|\\s)--verify(?:$|\\s)",
              requiredEnvVar: "DEPLOY_ENV",
              reason: "Include --verify and set DEPLOY_ENV="
            }
          ],
          errorSignatures: ["shell:deploy_err"],
          deadEnds: ["node scripts/deploy.mjs"],
          actionPolicy: {
            mode: "block_recommended",
            rule: "Always set DEPLOY_ENV and pass --verify",
            verifiedFix: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify",
            suggestedCommand: "DEPLOY_ENV=prod node scripts/deploy.mjs --verify"
          },
          scopeSignals: ["scripts/deploy.mjs"],
          tokenEstimate: 30,
          verifiedEvidenceCount: 1,
          verificationContract: {
            verifierIds: ["cli_code_git"],
            expectedSignal: "Deploy succeeds cleanly"
          }
        },
        confidence: 0.91,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_pg" }
    );

    const engine = new FastPathEngine({ store, config });
    openEngines.push(engine);
    engine.onSessionStart({
      sessionId: "sess-pg-1",
      capability: CLAUDE_L3_CAPABILITY,
      scopeInput: { explicitProjectId: projectId },
      policyKey: pk
    });

    // Missing both env and --verify -> blocked by active ParameterGuard!
    const blockedNoFlag = await engine.onPreAction({
      sessionId: "sess-pg-1",
      turnId: "t-1",
      actionId: "a-1",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "node scripts/deploy.mjs" }
    });
    expect(blockedNoFlag.decision).toBe("block");
    expect(blockedNoFlag.guard?.assetId).toBe("gene-deploy-pg");

    // Has --verify, still missing DEPLOY_ENV -> blocked!
    const blockedNoEnv = await engine.onPreAction({
      sessionId: "sess-pg-1",
      turnId: "t-2",
      actionId: "a-2",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "node scripts/deploy.mjs --verify" }
    });
    expect(blockedNoEnv.decision).toBe("block");

    // Compliant command -> allowed!
    const allowed = await engine.onPreAction({
      sessionId: "sess-pg-1",
      turnId: "t-3",
      actionId: "a-3",
      actionCategory: "shell",
      hostToolName: "Bash",
      params: { command: "DEPLOY_ENV=staging node scripts/deploy.mjs --verify" }
    });
    expect(allowed.decision).toBe("allow");
  });

  it("surfaces ScriptedTool as [Preferred Tool: ...] in L0/L1 while preserving slug, and applies active retriever MetaPolicy weights", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-core-meta-"));
    tempDirs.push(dir);
    const store = RsionStore.open(path.join(dir, "rsion.db"), { role: "fastpath", rsionHome: dir });
    openStores.push(store);
    const config = RsionConfigSchema.parse({});
    const projectId = "git:github.com/org/meta-retriever";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo" });

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "sk-pref-tool",
        projectId,
        assetType: "procedural_skill",
        slug: "verify-ci-flow",
        nicheBucket: "skill:ci",
        status: "scripted_tool",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Verify CI Flow",
          slug: "verify-ci-flow",
          description: "Run full CI validation cleanly",
          whenToUse: ["When verifying CI status"],
          steps: [
            { stepId: "step_1", order: 1, title: "Run tests", instruction: "Run pnpm test", matchHints: ["pnpm"], required: true },
            { stepId: "step_2", order: 2, title: "Check build", instruction: "Verify exit 0", matchHints: ["build"], required: true }
          ],
          verificationChecklist: ["pnpm test passes"],
          scriptedToolSpec: {
            toolName: "rsion_tool_verify_ci",
            description: "One-shot CI verification command",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            runnerType: "argv_command",
            argvTemplate: ["pnpm", "test"],
            timeoutMs: 15000
          },
          coverageStats: { totalRuns: 3, stepMetrics: {} }
        },
        confidence: 0.96,
        pinned: true,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_scripted_tool" }
    );

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "sk-pref-tool-l1",
        projectId,
        assetType: "procedural_skill",
        slug: "verify-l1-flow",
        nicheBucket: "skill:ci_l1",
        status: "scripted_tool",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Verify L1 CI Flow",
          slug: "verify-l1-flow",
          description: "Run L1 CI validation cleanly",
          whenToUse: ["When verifying CI flow status"],
          steps: [
            { stepId: "step_1", order: 1, title: "Run tests", instruction: "Run pnpm test", matchHints: ["pnpm"], required: true },
            { stepId: "step_2", order: 2, title: "Check build", instruction: "Verify exit 0", matchHints: ["build"], required: true }
          ],
          verificationChecklist: ["pnpm test passes"],
          scriptedToolSpec: {
            toolName: "rsion_tool_verify_l1",
            description: "One-shot L1 CI verification command",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            runnerType: "argv_command",
            argvTemplate: ["pnpm", "test"],
            timeoutMs: 15000
          },
          coverageStats: { totalRuns: 3, stepMetrics: {} }
        },
        confidence: 0.96,
        pinned: false,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_scripted_tool_l1" }
    );

    const engine = new FastPathEngine({ store, config });
    openEngines.push(engine);
    const start = engine.onSessionStart({
      sessionId: "sess-meta-1",
      capability: PI_L4_CAPABILITY,
      scopeInput: { explicitProjectId: projectId },
      policyKey: pk
    });
    expect(start.warmStart?.content).toContain("[Preferred Tool: rsion_tool_verify_ci]");
    expect(start.warmStart?.content).toContain("verify-ci-flow");

    const promptRes = engine.onUserIntent({
      sessionId: "sess-meta-1",
      turnId: "t-1",
      text: "Please verify CI flow status"
    });
    const fullCtx = promptRes.directives.map((d) => (d.kind === "SkillDispatch" ? d.body ?? "" : "")).join("\n");
    expect(fullCtx).toContain("[Preferred Tool: rsion_tool_verify_l1]");
    expect(fullCtx).toContain("(rsion-verify-l1-flow)");

    // Active retriever MetaPolicy overrides computeL1CompositeScore weighting cleanly
    store.upsertMetaPolicy({
      policyId: "mp-ret-test",
      component: "retriever",
      version: 2,
      status: "active",
      config: { bm25Weight: 0.85, statusWeight: 0.05, confidenceWeight: 0.05, recencyWeight: 0.05 },
      evalSummary: {},
      improverGain: 0.06,
      createdAt: now
    });
    const activePolicy = store.getActiveMetaPolicy("retriever");
    expect(activePolicy?.config["bm25Weight"]).toBe(0.85);

    const bm25FirstScore = computeL1CompositeScore(
      {
        asset: DualLayerAssetSchema.parse({
          assetId: "pb-a",
          projectId,
          assetType: "playbook_delta",
          slug: "pb-a",
          nicheBucket: "commands",
          status: "active",
          version: 1,
          policyKey: pk,
          portableCore: {
            kind: "playbook_delta",
            entryKind: "empirical_invariant",
            section: "commands",
            statement: "Sample command invariant",
            rationale: "test",
            priority: 60,
            tokenEstimate: 10,
            verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git", outcome: "verified_pass" }
          },
          confidence: 0.8,
          createdAt: now,
          updatedAt: now
        }),
        normBm25: 0.95,
        matchedTokenRatio: 0.9
      },
      now,
      { bm25Weight: 0.85, statusWeight: 0.05, confidenceWeight: 0.05, recencyWeight: 0.05 }
    );
    expect(bm25FirstScore).toBeGreaterThan(0.88);
  });
});
