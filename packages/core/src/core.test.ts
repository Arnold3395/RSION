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
  executeObservationFilterPipeline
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

  const upsert = (asset: DualLayerAsset) =>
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

    // Active (non-proven) gene -> must only warn, NEVER block!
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
      confidence: 0.95,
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

    // 3. Active (not proven) gene -> warn only!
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

    // 4. O(1) PostFailureRescue + ObservationFilter on verbose noisy error output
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
    expect(post.transform).toBeDefined();
    expect(post.transform!.tokensSaved).toBeGreaterThanOrEqual(100);
    expect(post.transform!.rawSnapshotRef).toBeTruthy();

    await engine.drainWrites();
    const rawSnap = store.getObservationSnapshot(post.transform!.rawSnapshotRef!);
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
});
