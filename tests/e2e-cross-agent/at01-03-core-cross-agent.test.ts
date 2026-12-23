import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRsionPiExtension } from "@rsion/adapter-pi";
import { syncWorkspaceProjection } from "@rsion/projector";
import { resolveProjectScope } from "@rsion/scope";
import {
  DualLayerAssetSchema,
  computeErrorSignature
} from "@rsion/uhal";
import { MockPiHost, TestSandbox, httpJson } from "./helpers.js";

describe("E2E Acceptance Suite: AT-01 .. AT-03 (Pitfall Immunity, CJK + Skill Projection, Cross-Agent Brain)", () => {
  const sandbox = new TestSandbox();

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("AT-01: Repeated Pitfall Immunity — Claude Code fail -> recover -> real worker consolidation -> immediate rescue in new session", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at01-ws-");
    const tok = daemon.tokens.authToken;

    const errText = "ERR_PNPM_LOCKFILE_OUTDATED: Cannot install with frozen-lockfile because package.json changed";
    const expectedSig = computeErrorSignature(errText, "shell");

    // Session 1: Claude Code encounters failure, then recovers with verified fix
    const s1Start = await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/SessionStart`,
      token: tok,
      body: { session_id: "at01-claude-1", cwd: workspace, source: "startup" }
    });
    expect(s1Start.status).toBe(200);

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/UserPromptSubmit`,
      token: tok,
      body: {
        session_id: "at01-claude-1",
        cwd: workspace,
        prompt: "Install dependencies and run unit tests"
      }
    });

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "at01-claude-1",
        cwd: workspace,
        tool_use_id: "tu_1",
        tool_name: "Bash",
        tool_input: { command: "pnpm install --frozen-lockfile" }
      }
    });

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUseFailure`,
      token: tok,
      body: {
        session_id: "at01-claude-1",
        cwd: workspace,
        tool_use_id: "tu_1",
        tool_name: "Bash",
        tool_input: { command: "pnpm install --frozen-lockfile" },
        error: errText
      }
    });

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "at01-claude-1",
        cwd: workspace,
        tool_use_id: "tu_2",
        tool_name: "Bash",
        tool_input: { command: "pnpm install --no-frozen-lockfile && vitest run" }
      }
    });

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUse`,
      token: tok,
      body: {
        session_id: "at01-claude-1",
        cwd: workspace,
        tool_use_id: "tu_2",
        tool_name: "Bash",
        tool_input: { command: "pnpm install --no-frozen-lockfile && vitest run" },
        tool_response: { stdout: "Test Files 1 passed (1)\nTests 6 passed (6)", exit_code: 0 }
      }
    });

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/Stop`,
      token: tok,
      body: { session_id: "at01-claude-1", cwd: workspace }
    });

    // Real worker_threads consolidation runs off main thread and invalidates project hot index
    const flush = await httpJson<{ processed: number }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: {}
    });
    expect(flush.status).toBe(200);

    // Verify SQLite WAL mode & distilled gene stored
    const walRow = daemon.store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(walRow.journal_mode.toLowerCase()).toBe("wal");

    const assetsRes = await httpJson<{
      assets: Array<{ assetType: string; portableCore: { kind: string; errorSignatures?: string[] } }>;
    }>({
      url: `${daemon.baseUrl}/v1/assets`,
      token: tok
    });
    expect(assetsRes.data.assets.length).toBeGreaterThanOrEqual(1);
    const hasGene = assetsRes.data.assets.some(
      (a) =>
        a.assetType === "strategy_gene" &&
        a.portableCore.kind === "strategy_gene" &&
        (a.portableCore.errorSignatures?.includes(expectedSig) ?? false)
    );
    expect(hasGene).toBe(true);

    // Session 2 (new Claude Code session): hits same error -> immediate PostFailureRescue!
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/SessionStart`,
      token: tok,
      body: { session_id: "at01-claude-2", cwd: workspace, source: "startup" }
    });

    const rescueRes = await httpJson<{
      hookSpecificOutput?: { hookEventName: string; additionalContext?: string };
    }>({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUseFailure`,
      token: tok,
      body: {
        session_id: "at01-claude-2",
        cwd: workspace,
        tool_use_id: "tu_3",
        tool_name: "Bash",
        tool_input: { command: "pnpm install --frozen-lockfile" },
        error: errText
      }
    });
    expect(rescueRes.status).toBe(200);
    expect(rescueRes.data.hookSpecificOutput?.additionalContext).toContain("<rsion_rescue>");
    expect(rescueRes.data.hookSpecificOutput?.additionalContext).toContain("pnpm install --no-frozen-lockfile");
  }, 45_000);

  it("AT-02: EN + Natural Chinese (CJK trigram & 2-char LIKE) retrieval + SKILL-KD crystallization & safe .agents/skills projection", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at02-git-");
    const tok = daemon.tokens.authToken;

    // Initialize real git repo with a user-authored skill and existing .gitignore
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    const gitignorePath = path.join(workspace, ".gitignore");
    const origGitignore = "node_modules/\ndist/\n";
    fs.writeFileSync(gitignorePath, origGitignore, "utf8");

    const userSkillDir = path.join(workspace, ".agents", "skills", "my-custom-skill");
    fs.mkdirSync(userSkillDir, { recursive: true });
    const userSkillFile = path.join(userSkillDir, "SKILL.md");
    const userSkillContent = "---\nname: my-custom-skill\n---\n# User Authored Skill\n";
    fs.writeFileSync(userSkillFile, userSkillContent, "utf8");

    const scope = resolveProjectScope({ cwd: workspace }, { collectDriftAnchors: false });
    const projectId = scope.projectId;
    daemon.store.upsertProject({
      projectId,
      resolverType: scope.resolverType,
      workspaceRoot: workspace,
      projectionEnabled: true,
      driftAnchors: {}
    });

    // Seed a bilingual EN + Chinese StrategyGene AND a ProceduralSkill to test hybrid FTS5 + trigram + 2-char CJK LIKE
    const now = Date.now();
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at02-cjk-gene",
        projectId,
        assetType: "strategy_gene",
        slug: "pnpm-cjk-eperm-fix",
        nicheBucket: "shell:install",
        status: "proven",
        version: 1,
        policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
        portableCore: {
          kind: "strategy_gene",
          title: "pnpm 安装依赖报错 EPERM 修复方案",
          summary: "Windows 下 pnpm 安装依赖报错 EPERM 时关闭文件占用进程并重试",
          triggerCategories: ["shell"],
          triggerKeywords: ["pnpm", "安装依赖", "依赖报错", "EPERM"],
          errorSignatures: [computeErrorSignature("pnpm 安装依赖报错 EPERM", "shell")],
          actionPolicy: {
            mode: "advise",
            rule: "关闭占用句柄后执行 pnpm install --prefer-offline",
            verifiedFix: "pnpm store prune && pnpm install --prefer-offline"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
        },
        confidence: 0.94,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_cjk" }
    );

    // Trigger real worker SKILL-KD crystallization via multi-step verified episode (5+ steps -> Tier 2!)
    const { episode } = daemon.store.ensureImplicitSession({
      sessionId: "at02-skill-sess",
      projectId,
      hostId: "claude-code",
      workspaceRoot: workspace
    });
    const events = [];
    for (let step = 1; step <= 5; step++) {
      events.push(
        {
          type: "AgentAction" as const,
          sessionId: "at02-skill-sess",
          turnId: `t-${step}`,
          actionId: `a-${step}`,
          timestamp: now + step * 10,
          actionCategory: "shell" as const,
          hostToolName: "Bash",
          canonicalAction: step === 5 ? "shell.exec:vitest" : `shell.exec:step${step}`,
          paramsRedacted: { command: step === 5 ? "vitest run" : `pnpm run step-${step}` }
        },
        {
          type: "EnvironmentObservation" as const,
          sessionId: "at02-skill-sess",
          turnId: `t-${step}`,
          actionId: `a-${step}`,
          timestamp: now + step * 10 + 5,
          status: step === 2 ? ("error" as const) : ("ok" as const),
          exitCode: step === 2 ? 1 : 0,
          ...(step === 2 ? { errorSignature: computeErrorSignature("step-2 missing dist", "shell") } : {}),
          outputSnippetRedacted: step === 5 ? "Tests 12 passed (12)" : `step ${step} output`,
          rawTokenCount: 40
        }
      );
    }
    daemon.store.appendEvents(episode.episodeId, projectId, events);
    daemon.store.enqueueReflectionJob({ episodeId: episode.episodeId, projectId });

    const flush = await httpJson<{ processed: number }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: { projectId }
    });
    expect(flush.status).toBe(200);
    daemon.engine.invalidateProject(projectId);

    // Verify 2-char CJK query ("依赖") AND 3-char trigram query ("依赖报") AND hostile FTS5 punctuation ALL work via /v1/fastpath/intent!
    for (const [idx, query] of [
      "帮我解决 依赖 问题",
      "为什么 依赖报 错",
      'hostile:punct (foo)* "bar" pnpm'
    ].entries()) {
      const intentRes = await httpJson<{
        directives: Array<{ kind: string; content?: string }>;
        failOpen: boolean;
      }>({
        url: `${daemon.baseUrl}/v1/fastpath/intent`,
        token: tok,
        body: {
          sessionId: `at02-query-sess-${idx}`,
          turnId: "t1",
          text: query,
          scopeInput: { cwd: workspace },
          dedupPerSession: false
        }
      });
      expect(intentRes.status).toBe(200);
      expect(intentRes.data.failOpen).toBe(false);
      expect(JSON.stringify(intentRes.data.directives)).toContain("pnpm-cjk-eperm-fix");
    }

    // Ensure crystallized procedural_skill exists (promote from shadow if needed and project to workspace)
    const allAssets = daemon.store.listAssets({ projectId });
    const skill = allAssets.find((a) => a.assetType === "procedural_skill");
    expect(skill).toBeDefined();
    if (skill && skill.status === "shadow") {
      daemon.store.updateAssetStatus(skill.assetId, "active");
    }

    const activeAssets = daemon.store.listAssets({ projectId });
    const projResult = syncWorkspaceProjection({
      projectId,
      workspaceRoot: workspace,
      assets: activeAssets,
      enableAgentsMd: true,
      createAgentsMdIfMissing: true
    });
    expect(projResult.skills.projectedSlugs.length).toBeGreaterThanOrEqual(1);

    const projectedSlug = projResult.skills.projectedSlugs[0]!;
    const agentsSkillPath = path.join(workspace, ".agents", "skills", `rsion-${projectedSlug}`, "SKILL.md");
    const claudeSkillPath = path.join(workspace, ".claude", "skills", `rsion-${projectedSlug}`, "SKILL.md");
    expect(fs.existsSync(agentsSkillPath)).toBe(true);
    expect(fs.existsSync(claudeSkillPath)).toBe(true);
    // Atomic file copy — NOT a symlink (Windows-safe!)
    expect(fs.lstatSync(claudeSkillPath).isSymbolicLink()).toBe(false);
    // User-authored skill untouched!
    expect(fs.readFileSync(userSkillFile, "utf8")).toBe(userSkillContent);
    // .gitignore untouched; .git/info/exclude updated!
    expect(fs.readFileSync(gitignorePath, "utf8")).toBe(origGitignore);
    const excludeContent = fs.readFileSync(path.join(workspace, ".git", "info", "exclude"), "utf8");
    expect(excludeContent).toContain(".agents/skills/rsion-*/");
    expect(excludeContent).toContain(".claude/skills/rsion-*/");
  }, 45_000);

  it("AT-03: Cross-Agent Shared Brain — Claude Code learns -> Codex CLI AND Pi Extension inherit Layer I portableCore while isolating Layer II host_overlay", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at03-ws-");
    const tok = daemon.tokens.authToken;

    const sharedErr = "TS2307: Cannot find module '@app/shared/dist/index.js' or its type declarations";

    // 1. Claude Code experiences & recovers from build error -> real worker consolidates DualLayerAsset
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/SessionStart`,
      token: tok,
      body: { session_id: "at03-claude", cwd: workspace, source: "startup" }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "at03-claude",
        cwd: workspace,
        tool_use_id: "tu_c1",
        tool_name: "Bash",
        tool_input: { command: "tsc --noEmit" }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUseFailure`,
      token: tok,
      body: {
        session_id: "at03-claude",
        cwd: workspace,
        tool_use_id: "tu_c1",
        tool_name: "Bash",
        tool_input: { command: "tsc --noEmit" },
        error: sharedErr
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "at03-claude",
        cwd: workspace,
        tool_use_id: "tu_c2",
        tool_name: "Bash",
        tool_input: { command: "pnpm --filter @app/shared build && tsc --noEmit" }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUse`,
      token: tok,
      body: {
        session_id: "at03-claude",
        cwd: workspace,
        tool_use_id: "tu_c2",
        tool_name: "Bash",
        tool_input: { command: "pnpm --filter @app/shared build && tsc --noEmit" },
        tool_response: { stdout: "0 errors", exit_code: 0 }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/Stop`,
      token: tok,
      body: { session_id: "at03-claude", cwd: workspace }
    });
    await httpJson({ url: `${daemon.baseUrl}/v1/reflect/flush`, token: tok, body: {} });

    // Attach a Claude-only Layer II host_overlay to prove Layer II isolation!
    const scope = resolveProjectScope({ cwd: workspace }, { collectDriftAnchors: false });
    const genes = daemon.store.listAssets({ projectId: scope.projectId, assetType: "strategy_gene" });
    expect(genes.length).toBeGreaterThanOrEqual(1);
    const gene = genes[0]!;
    daemon.store.upsertAsset(
      {
        ...gene,
        status: "proven",
        version: gene.version + 1,
        hostOverlays: {
          ...gene.hostOverlays,
          "claude-code": {
            hostId: "claude-code",
            toolNameMap: { "shell.exec": "Bash" },
            paramNameMap: {},
            formatGuardrails: ["CLAUDE_ONLY_OVERLAY_MARKER"],
            updatedAt: Date.now()
          }
        },
        updatedAt: Date.now()
      },
      { changeReason: "add_claude_overlay" }
    );
    daemon.engine.invalidateProject(scope.projectId);

    // 2. Codex CLI opens new session on same workspace -> inherits Layer I portableCore WITHOUT Claude overlay!
    const codexStart = await httpJson<{ hookSpecificOutput?: { additionalContext?: string } }>({
      url: `${daemon.baseUrl}/v1/hooks/codex/SessionStart`,
      token: tok,
      body: { session_id: "at03-codex", cwd: workspace }
    });
    expect(codexStart.status).toBe(200);
    expect(codexStart.data.hookSpecificOutput?.additionalContext).toBeTruthy();
    expect(codexStart.data.hookSpecificOutput?.additionalContext).not.toContain("CLAUDE_ONLY_OVERLAY_MARKER");

    const codexRescue = await httpJson<{ hookSpecificOutput?: { additionalContext?: string } }>({
      url: `${daemon.baseUrl}/v1/hooks/codex/PostToolUse`,
      token: tok,
      body: {
        session_id: "at03-codex",
        cwd: workspace,
        tool_name: "bash",
        tool_input: { command: "tsc --noEmit" },
        exit_code: 1,
        output: sharedErr
      }
    });
    expect(codexRescue.status).toBe(200);
    expect(codexRescue.data.hookSpecificOutput?.additionalContext).toContain("<rsion_rescue>");
    expect(codexRescue.data.hookSpecificOutput?.additionalContext).toContain("pnpm --filter @app/shared build");
    expect(codexRescue.data.hookSpecificOutput?.additionalContext).not.toContain("CLAUDE_ONLY_OVERLAY_MARKER");

    // 3. Pi L4 Extension mounts against the SAME real rsiond -> inherits L0 + PostFailureRescue WITHOUT Claude overlay!
    const piHost = new MockPiHost();
    const piExt = createRsionPiExtension({
      clientOptions: { baseUrl: daemon.baseUrl, authToken: tok, fastPathTimeoutMs: 2000 }
    });
    piExt(piHost.api);
    const piCtx = piHost.makeContext("at03-pi", workspace);

    await piHost.emit("session_start", { type: "session_start", reason: "startup" }, piCtx);
    const beforeRes = await piHost.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", prompt: "Fix TS build", systemPrompt: "Pi base prompt" },
      piCtx
    );
    expect(beforeRes?.systemPrompt).toContain("Pi base prompt");
    expect(beforeRes?.systemPrompt).not.toContain("CLAUDE_ONLY_OVERLAY_MARKER");

    const piToolRes = await piHost.emit<{
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: unknown;
    }>(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "pi_tc_1",
        toolName: "powershell",
        input: { command: "tsc --noEmit" },
        content: [{ type: "text", text: sharedErr }],
        isError: true
      },
      piCtx
    );
    expect(JSON.stringify(piToolRes?.content)).toContain("pnpm --filter @app/shared build");
    expect(JSON.stringify(piToolRes?.content)).not.toContain("CLAUDE_ONLY_OVERLAY_MARKER");
    expect(piToolRes?.structuredContent).toBeUndefined();
  }, 45_000);
});
