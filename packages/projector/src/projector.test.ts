import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RsionStore } from "@rsion/storage";
import { DualLayerAssetSchema, type DualLayerAsset } from "@rsion/uhal";
import {
  AGENTS_MD_FENCE_END,
  PROJECTOR_EXCLUDE_END,
  PROJECTOR_EXCLUDE_START,
  WorkspaceProjector,
  projectAgentsMd,
  projectWorkspaceSkills,
  purgeWorkspaceProjection,
  syncWorkspaceProjection
} from "./index.js";

const tempDirs: string[] = [];
const openStores: RsionStore[] = [];

function makeTempDir(prefix = "rsion-proj-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSkillAsset(
  slug: string,
  overrides: Partial<DualLayerAsset> = {}
): DualLayerAsset {
  const now = Date.now();
  const projectId = overrides.projectId ?? "git:github.com/org/proj";
  return DualLayerAssetSchema.parse({
    assetId: overrides.assetId ?? `skill_${slug}`,
    projectId,
    assetType: "procedural_skill",
    slug,
    nicheBucket: "shell:workflow",
    status: overrides.status ?? "active",
    version: overrides.version ?? 1,
    policyKey: overrides.policyKey ?? {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    },
    portableCore: {
      kind: "procedural_skill",
      name: `Skill ${slug}`,
      slug,
      description: `Verified procedure for ${slug}`,
      whenToUse: [`When running ${slug}`],
      preconditions: [],
      steps: [
        { stepId: "step_1", order: 1, title: "Step 1", instruction: "Run pnpm build", matchHints: [], required: true },
        { stepId: "step_2", order: 2, title: "Step 2", instruction: "Run pnpm test", matchHints: [], required: true }
      ],
      antiPatterns: [],
      verificationChecklist: ["Exit code 0"],
      coverageStats: { totalRuns: 0, stepMetrics: {} }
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
    pinned: overrides.pinned ?? false,
    muted: overrides.muted ?? false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });
}

function makeInvariantAsset(
  slug: string,
  statement: string,
  overrides: Partial<DualLayerAsset> = {}
): DualLayerAsset {
  const now = Date.now();
  const projectId = overrides.projectId ?? "git:github.com/org/proj";
  return DualLayerAssetSchema.parse({
    assetId: overrides.assetId ?? `inv_${slug}`,
    projectId,
    assetType: "playbook_delta",
    slug,
    nicheBucket: "commands:core",
    status: overrides.status ?? "proven",
    version: 1,
    policyKey: overrides.policyKey ?? {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    },
    portableCore: {
      kind: "playbook_delta",
      entryKind: "empirical_invariant",
      section: "commands",
      statement,
      rationale: "Externally verified",
      priority: 80,
      tokenEstimate: 18,
      verifiedEvidenceRef: { episodeId: "ep_1", verifierId: "cli_code_git", outcome: "verified_pass" }
    },
    hostOverlays: {},
    confidence: 0.92,
    evidenceEpisodeIds: ["ep_1"],
    externalEvidenceCount: 1,
    hitCount: 0,
    successCount: 0,
    failCount: 0,
    breakEvenRatio: 0,
    roiTokensSaved: 0,
    roiCostUsd: 0,
    pinned: false,
    muted: overrides.muted ?? false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  });
}

describe("@rsion/projector — L2 Workspace Projection", () => {
  it("projects eligible Skills to .agents/skills/rsion-* and .claude/skills/rsion-* via atomic copy, leaves user skills untouched, and cleans stale rsion-* dirs", () => {
    const ws = makeTempDir();

    // Seed user-authored skills in BOTH directories
    const userAgentSkill = path.join(ws, ".agents", "skills", "my-custom-skill", "SKILL.md");
    const userClaudeSkill = path.join(ws, ".claude", "skills", "team-deploy", "SKILL.md");
    fs.mkdirSync(path.dirname(userAgentSkill), { recursive: true });
    fs.mkdirSync(path.dirname(userClaudeSkill), { recursive: true });
    fs.writeFileSync(userAgentSkill, "# User Authored Agent Skill\n", "utf8");
    fs.writeFileSync(userClaudeSkill, "# User Authored Claude Skill\n", "utf8");

    const assets = [
      makeSkillAsset("build-test", { status: "active" }),
      makeSkillAsset("release-pkg", { status: "proven" }),
      makeSkillAsset("candidate-draft", { status: "candidate" }),
      makeSkillAsset("muted-skill", { status: "proven", muted: true }),
      makeSkillAsset("secret-vault", {
        status: "proven",
        policyKey: {
          projectId: "git:github.com/org/proj",
          authContext: "local_dev",
          sensitivityTier: "restricted"
        }
      })
    ];

    const res1 = projectWorkspaceSkills(ws, assets);
    expect(res1.projectedSlugs.sort()).toEqual(["build-test", "release-pkg"]);
    expect(res1.writtenFiles.length).toBe(4); // 2 skills * (.agents + .claude)

    const agentsFile = path.join(ws, ".agents", "skills", "rsion-build-test", "SKILL.md");
    const claudeFile = path.join(ws, ".claude", "skills", "rsion-build-test", "SKILL.md");
    expect(fs.lstatSync(agentsFile).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(claudeFile).isSymbolicLink()).toBe(false);

    const content = fs.readFileSync(agentsFile, "utf8");
    expect(content).toContain("name: rsion-build-test");
    expect(content).toContain("managed_by: rsion");
    expect(fs.readFileSync(claudeFile, "utf8")).toBe(content);

    // Candidate, muted, and restricted skills MUST NOT be projected
    expect(fs.existsSync(path.join(ws, ".agents", "skills", "rsion-candidate-draft"))).toBe(false);
    expect(fs.existsSync(path.join(ws, ".agents", "skills", "rsion-muted-skill"))).toBe(false);
    expect(fs.existsSync(path.join(ws, ".agents", "skills", "rsion-secret-vault"))).toBe(false);

    // Idempotent second run writes 0 files
    const res2 = projectWorkspaceSkills(ws, assets);
    expect(res2.writtenFiles).toEqual([]);

    // Demoting/archiving `release-pkg` removes ONLY `rsion-release-pkg`, preserving user skills!
    const res3 = projectWorkspaceSkills(ws, [makeSkillAsset("build-test", { status: "proven" })]);
    expect(res3.removedDirs.length).toBe(2);
    expect(fs.existsSync(path.join(ws, ".agents", "skills", "rsion-release-pkg"))).toBe(false);
    expect(fs.existsSync(path.join(ws, ".claude", "skills", "rsion-release-pkg"))).toBe(false);
    expect(fs.readFileSync(userAgentSkill, "utf8")).toBe("# User Authored Agent Skill\n");
    expect(fs.readFileSync(userClaudeSkill, "utf8")).toBe("# User Authored Claude Skill\n");
  });

  it("manages AGENTS.md fence idempotently while preserving user text byte-for-byte and CRLF endings", () => {
    const ws = makeTempDir();
    const projectId = "git:github.com/org/proj";
    const inv1 = makeInvariantAsset("tsc-first", "Always run tsc -b before vitest");
    const restrictedInv = makeInvariantAsset("secret-inv", "NEVER_PROJECT_RESTRICTED", {
      policyKey: { projectId, authContext: "local_dev", sensitivityTier: "restricted" }
    });

    // Does NOT create AGENTS.md if missing when createIfMissing is false
    const skipRes = projectAgentsMd(ws, {
      projectId,
      assets: [inv1],
      createIfMissing: false
    });
    expect(skipRes.exists).toBe(false);
    expect(skipRes.updated).toBe(false);

    // Existing AGENTS.md with CRLF endings and user content before & after fence
    const agentsPath = path.join(ws, "AGENTS.md");
    const userBefore = "# Team Agent Guide\r\n\r\nKeep commits atomic.\r\n\r\n";
    const userAfter = "\r\n\r\n## Footer Notes\r\nDo not alter this footer.\r\n";
    fs.writeFileSync(
      agentsPath,
      `${userBefore}<!-- RSION:START v1 project=${projectId} -->\r\nold stuff\r\n${AGENTS_MD_FENCE_END}${userAfter}`,
      "utf8"
    );

    const upd1 = projectAgentsMd(ws, {
      projectId,
      assets: [inv1, restrictedInv]
    });
    expect(upd1.updated).toBe(true);
    expect(upd1.createdAgentsMd).toBe(false);

    const updatedText = fs.readFileSync(agentsPath, "utf8");
    expect(updatedText.startsWith(userBefore)).toBe(true);
    expect(updatedText.endsWith(userAfter)).toBe(true);
    expect(updatedText).toContain("Always run tsc -b before vitest");
    expect(updatedText).not.toContain("NEVER_PROJECT_RESTRICTED");
    expect(updatedText).not.toContain("old stuff");
    // Preserved CRLF line endings inside fence
    expect(updatedText).toContain(`<!-- RSION:START v1 project=${projectId} -->\r\n`);

    // Second run is strictly idempotent
    const upd2 = projectAgentsMd(ws, {
      projectId,
      assets: [inv1, restrictedInv]
    });
    expect(upd2.updated).toBe(false);
  });

  it("updates real Git worktree <commonGitDir>/info/exclude without touching .gitignore and supports full store-backed purge", () => {
    const parentTmp = makeTempDir("rsion-proj-wt-");
    const mainRepo = path.join(parentTmp, "main-repo");
    const worktreeDir = path.join(parentTmp, "linked-wt");
    const rsionHome = path.join(parentTmp, "rsion-home");
    fs.mkdirSync(mainRepo, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, stdio: "ignore" });
    const originalGitignore = "node_modules/\ndist/\n";
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), originalGitignore, "utf8");
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: mainRepo, stdio: "ignore" });

    // Create real linked Git worktree (`.git` is a file pointing into mainRepo/.git/worktrees/...)
    execFileSync("git", ["worktree", "add", "-b", "feat-wt", worktreeDir], {
      cwd: mainRepo,
      stdio: "ignore"
    });
    const worktreeGitignoreBefore = fs.readFileSync(path.join(worktreeDir, ".gitignore"), "utf8");

    const projectId = "git:github.com/org/wt-demo";
    const store = RsionStore.open(path.join(rsionHome, "rsion.db"), {
      role: "worker",
      rsionHome
    });
    openStores.push(store);

    store.upsertProject(
      {
        projectId,
        resolverType: "git_repo",
        workspaceRoot: worktreeDir,
        driftAnchors: {}
      },
      { projectionEnabled: true }
    );
    store.upsertAsset(makeSkillAsset("wt-skill", { projectId, status: "proven" }), {
      changeReason: "seed"
    });
    store.upsertAsset(
      makeInvariantAsset("wt-inv", "Always verify worktree commondir", { projectId }),
      { changeReason: "seed" }
    );

    const projector = new WorkspaceProjector(store);
    const syncRes = projector.syncProject(projectId);
    expect(syncRes).not.toBeNull();
    expect(syncRes!.skills.projectedSlugs).toEqual(["wt-skill"]);
    expect(syncRes!.agentsMd.createdAgentsMd).toBe(true);
    expect(syncRes!.gitExclude?.isGitRepo).toBe(true);
    expect(syncRes!.gitExclude?.isWorktree).toBe(true);

    // Must write into main repo's `<commonGitDir>/info/exclude`
    const mainExcludePath = path.join(mainRepo, ".git", "info", "exclude");
    expect(path.resolve(syncRes!.gitExclude!.excludeFilePath!)).toBe(path.resolve(mainExcludePath));
    const excludeContent = fs.readFileSync(mainExcludePath, "utf8");
    expect(excludeContent).toContain(PROJECTOR_EXCLUDE_START);
    expect(excludeContent).toContain(".agents/skills/rsion-*/");
    expect(excludeContent).toContain(".claude/skills/rsion-*/");
    expect(excludeContent).toContain("AGENTS.md"); // untracked & created by RSION!
    expect(excludeContent).toContain(PROJECTOR_EXCLUDE_END);

    // `.gitignore` MUST be 100% untouched byte-for-byte!
    expect(fs.readFileSync(path.join(worktreeDir, ".gitignore"), "utf8")).toBe(
      worktreeGitignoreBefore
    );

    // `git status --porcelain` in worktree MUST report clean (zero untracked RSION projections!)
    const statusOut = execFileSync("git", ["status", "--porcelain"], {
      cwd: worktreeDir,
      encoding: "utf8"
    }).trim();
    expect(statusOut).toBe("");

    // Full purge cleans rsion-* skills, RSION-created AGENTS.md, and info/exclude fence cleanly
    const purgeRes = purgeWorkspaceProjection({
      projectId,
      workspaceRoot: worktreeDir,
      rsionHome
    });
    expect(purgeRes.removedSkillDirs.length).toBe(2);
    expect(purgeRes.agentsMdFenceRemoved).toBe(true);
    expect(purgeRes.agentsMdDeleted).toBe(true);
    expect(purgeRes.gitExcludeRemoved).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, "AGENTS.md"))).toBe(false);
    expect(fs.readFileSync(mainExcludePath, "utf8")).not.toContain(PROJECTOR_EXCLUDE_START);

    // Direct standalone syncWorkspaceProjection smoke check (without store)
    const direct = syncWorkspaceProjection({
      projectId,
      workspaceRoot: worktreeDir,
      assets: [makeSkillAsset("direct-skill", { projectId, status: "active" })],
      createAgentsMdIfMissing: false
    });
    expect(direct.skills.projectedSlugs).toEqual(["direct-skill"]);
    expect(direct.agentsMd.exists).toBe(false);

    // Tracked AGENTS.md MUST NOT be added to info/exclude
    fs.writeFileSync(path.join(worktreeDir, "AGENTS.md"), "# Tracked Team Guide\n", "utf8");
    execFileSync("git", ["add", "AGENTS.md"], { cwd: worktreeDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "track AGENTS.md"], { cwd: worktreeDir, stdio: "ignore" });
    const trackedSync = syncWorkspaceProjection({
      projectId,
      workspaceRoot: worktreeDir,
      assets: [makeInvariantAsset("tracked-inv", "Tracked invariant", { projectId })],
      createAgentsMdIfMissing: true
    });
    expect(trackedSync.agentsMd.createdAgentsMd).toBe(false);
    expect(trackedSync.gitExclude?.entries).not.toContain("AGENTS.md");
    expect(fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8")).toContain(
      "# Tracked Team Guide"
    );
  });
});
