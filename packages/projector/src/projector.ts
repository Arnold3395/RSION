import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  getProjectMirrorPaths,
  writeAtomic,
  type RsionStore
} from "@rsion/storage";
import type { DualLayerAsset } from "@rsion/uhal";
import {
  projectAgentsMd,
  removeAgentsMdFence,
  type AgentsMdProjectionResult
} from "./agents-md.js";
import {
  ensureProjectorGitExclude,
  removeProjectorGitExclude,
  type EnsureProjectorGitExcludeResult
} from "./git-exclude.js";
import {
  cleanProjectedWorkspaceSkills,
  projectWorkspaceSkills,
  type SkillProjectionResult
} from "./skills-projector.js";

export interface SyncWorkspaceProjectionOptions {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly assets: readonly DualLayerAsset[];
  /** Mirror `.agents/skills/rsion-*` to `.claude/skills/rsion-*` via atomic copy (default `true`). */
  readonly mirrorToClaudeDir?: boolean;
  /** Create `AGENTS.md` if missing (default `false`; set `true` when Codex/L2 projection enabled). */
  readonly createAgentsMdIfMissing?: boolean;
  /** Update `<commonGitDir>/info/exclude` when inside a Git repo/worktree (default `true`). */
  readonly updateGitExclude?: boolean;
  /** Optional override for `~/.rsion/` home to persist `createdAgentsMd` flag in `manifest.yaml`. */
  readonly rsionHome?: string;
  /** Optional custom L0 summary body for `AGENTS.md`. */
  readonly l0SummaryOverride?: string;
  /** Max token budget for `AGENTS.md` L0 summary (default `800`). */
  readonly maxAgentsMdTokens?: number;
}

export interface SyncWorkspaceProjectionResult {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly skills: SkillProjectionResult;
  readonly agentsMd: AgentsMdProjectionResult;
  readonly gitExclude: EnsureProjectorGitExcludeResult | null;
}

export interface PurgeWorkspaceProjectionResult {
  readonly removedSkillDirs: readonly string[];
  readonly agentsMdFenceRemoved: boolean;
  readonly agentsMdDeleted: boolean;
  readonly gitExcludeRemoved: boolean;
}

function readCreatedAgentsMdFromManifest(projectId: string, rsionHome?: string): boolean {
  try {
    const { manifestYaml } = getProjectMirrorPaths(projectId, rsionHome);
    if (!fs.existsSync(manifestYaml)) return false;
    const parsed = parseYaml(fs.readFileSync(manifestYaml, "utf8")) as Record<string, unknown> | null;
    return parsed?.["createdAgentsMd"] === true;
  } catch {
    return false;
  }
}

function persistCreatedAgentsMdFlag(
  projectId: string,
  createdAgentsMd: boolean,
  rsionHome?: string
): void {
  if (!createdAgentsMd) return;
  try {
    const { manifestYaml } = getProjectMirrorPaths(projectId, rsionHome);
    let data: Record<string, unknown> = { projectId };
    if (fs.existsSync(manifestYaml)) {
      const parsed = parseYaml(fs.readFileSync(manifestYaml, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    }
    data["createdAgentsMd"] = true;
    writeAtomic(manifestYaml, stringifyYaml(data));
  } catch {
    // Non-fatal if manifest dir isn't writable/present.
  }
}

/**
 * Full idempotent L2 Workspace Projection sync (TECH_SPEC §3.5):
 * 1. Projects eligible active/proven/scripted_tool non-restricted Skills to `.agents/skills/rsion-*` + `.claude/skills/rsion-*`.
 * 2. Updates `AGENTS.md` managed fence (preserving all user text outside fence).
 * 3. Updates worktree-aware `<commonGitDir>/info/exclude` (NEVER touches `.gitignore`).
 */
export function syncWorkspaceProjection(
  options: SyncWorkspaceProjectionOptions
): SyncWorkspaceProjectionResult {
  const workspaceRoot = path.resolve(options.workspaceRoot);

  const skills = projectWorkspaceSkills(workspaceRoot, options.assets, {
    mirrorToClaudeDir: options.mirrorToClaudeDir
  });

  const agentsMd = projectAgentsMd(workspaceRoot, {
    projectId: options.projectId,
    assets: options.assets,
    createIfMissing: options.createAgentsMdIfMissing,
    l0SummaryOverride: options.l0SummaryOverride,
    maxTokens: options.maxAgentsMdTokens
  });

  if (agentsMd.createdAgentsMd) {
    persistCreatedAgentsMdFlag(options.projectId, true, options.rsionHome);
  }

  const previouslyCreatedAgentsMd =
    agentsMd.createdAgentsMd ||
    readCreatedAgentsMdFromManifest(options.projectId, options.rsionHome);

  const gitExclude =
    options.updateGitExclude === false
      ? null
      : ensureProjectorGitExclude(workspaceRoot, {
          includeAgentsMd: previouslyCreatedAgentsMd,
          checkAgentsMdTracked: true
        });

  return {
    projectId: options.projectId,
    workspaceRoot,
    skills,
    agentsMd,
    gitExclude
  };
}

/**
 * Purges ALL RSION-managed workspace projections (`rsion-*` skills, `AGENTS.md` fence,
 * and `# RSION:START..# RSION:END` inside `<commonGitDir>/info/exclude`), leaving user files untouched.
 */
export function purgeWorkspaceProjection(params: {
  projectId: string;
  workspaceRoot: string;
  rsionHome?: string;
}): PurgeWorkspaceProjectionResult {
  const workspaceRoot = path.resolve(params.workspaceRoot);
  const removedSkillDirs = cleanProjectedWorkspaceSkills(workspaceRoot);
  const createdByRsion = readCreatedAgentsMdFromManifest(params.projectId, params.rsionHome);
  const agentsRes = removeAgentsMdFence(workspaceRoot, createdByRsion);
  const excludeRes = removeProjectorGitExclude(workspaceRoot);

  return {
    removedSkillDirs,
    agentsMdFenceRemoved: agentsRes.removed,
    agentsMdDeleted: agentsRes.deletedFile,
    gitExcludeRemoved: excludeRes.removed
  };
}

/**
 * Store-backed WorkspaceProjector class for `@rsion/daemon` worker and `@rsion/cli`.
 */
export class WorkspaceProjector {
  private readonly store: RsionStore;

  constructor(store: RsionStore) {
    this.store = store;
  }

  syncProject(
    projectId: string,
    opts: {
      workspaceRoot?: string;
      force?: boolean;
      createAgentsMdIfMissing?: boolean;
      mirrorToClaudeDir?: boolean;
      updateGitExclude?: boolean;
    } = {}
  ): SyncWorkspaceProjectionResult | null {
    const project = this.store.getProject(projectId);
    if (!project) return null;
    if (!opts.force && !project.projectionEnabled) return null;

    const workspaceRoot = opts.workspaceRoot ?? project.workspaceRoot;
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return null;

    const assets = this.store.listAssets({
      projectId,
      includeMuted: true,
      limit: 1000
    });

    return syncWorkspaceProjection({
      projectId,
      workspaceRoot,
      assets,
      mirrorToClaudeDir: opts.mirrorToClaudeDir,
      createAgentsMdIfMissing: opts.createAgentsMdIfMissing ?? project.projectionEnabled,
      updateGitExclude: opts.updateGitExclude,
      rsionHome: this.store.rsionHome
    });
  }

  purgeProject(projectId: string, workspaceRoot?: string): PurgeWorkspaceProjectionResult | null {
    const project = this.store.getProject(projectId);
    const root = workspaceRoot ?? project?.workspaceRoot;
    if (!root || !fs.existsSync(root)) return null;

    return purgeWorkspaceProjection({
      projectId,
      workspaceRoot: root,
      rsionHome: this.store.rsionHome
    });
  }
}
