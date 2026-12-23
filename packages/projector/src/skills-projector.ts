import fs from "node:fs";
import path from "node:path";
import { renderSkillMarkdown, writeAtomic } from "@rsion/storage";
import type { DualLayerAsset } from "@rsion/uhal";

export const RSION_SKILL_DIR_PREFIX = "rsion-" as const;

export interface SkillProjectionResult {
  readonly projectedSlugs: readonly string[];
  readonly writtenFiles: readonly string[];
  readonly removedDirs: readonly string[];
}

export function isSkillEligibleForWorkspaceProjection(asset: DualLayerAsset): boolean {
  if (asset.assetType !== "procedural_skill") return false;
  if (asset.portableCore.kind !== "procedural_skill") return false;
  if (asset.muted) return false;
  if (asset.policyKey.sensitivityTier === "restricted") return false;
  return (
    asset.status === "active" ||
    asset.status === "proven" ||
    asset.status === "scripted_tool"
  );
}

function writeIfChanged(filePath: string, content: string): boolean {
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, "utf8");
      if (existing === content) return false;
    } catch {
      // fall through and overwrite atomically
    }
  }
  writeAtomic(filePath, content);
  return true;
}

function removeStaleRsionSkillDirs(baseSkillsDir: string, keepDirNames: ReadonlySet<string>): string[] {
  if (!fs.existsSync(baseSkillsDir)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(baseSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    // STRICT NAMESPACE INVARIANT: never touch non-`rsion-` user-authored skills!
    if (!entry.name.startsWith(RSION_SKILL_DIR_PREFIX)) continue;
    if (keepDirNames.has(entry.name)) continue;

    const fullPath = path.join(baseSkillsDir, entry.name);
    fs.rmSync(fullPath, { recursive: true, force: true });
    removed.push(fullPath);
  }
  return removed;
}

/**
 * Projects eligible Procedural Skills to:
 * - `<workspaceRoot>/.agents/skills/rsion-<slug>/SKILL.md`
 * - `<workspaceRoot>/.claude/skills/rsion-<slug>/SKILL.md` (atomic file copy — NO symlinks!)
 * Cleans up stale `rsion-*` directories without ever touching user-authored skills.
 */
export function projectWorkspaceSkills(
  workspaceRoot: string,
  assets: readonly DualLayerAsset[],
  opts: { mirrorToClaudeDir?: boolean } = {}
): SkillProjectionResult {
  const mirrorClaude = opts.mirrorToClaudeDir !== false;
  const agentsSkillsRoot = path.join(workspaceRoot, ".agents", "skills");
  const claudeSkillsRoot = path.join(workspaceRoot, ".claude", "skills");

  const eligible = assets.filter(isSkillEligibleForWorkspaceProjection);
  const keepDirNames = new Set<string>();
  const projectedSlugs: string[] = [];
  const writtenFiles: string[] = [];

  for (const asset of eligible) {
    if (asset.portableCore.kind !== "procedural_skill") continue;
    const core = asset.portableCore;
    const dirName = `${RSION_SKILL_DIR_PREFIX}${core.slug}`;
    keepDirNames.add(dirName);
    projectedSlugs.push(core.slug);

    const markdown = renderSkillMarkdown(asset, core);

    const agentsSkillFile = path.join(agentsSkillsRoot, dirName, "SKILL.md");
    if (writeIfChanged(agentsSkillFile, markdown)) {
      writtenFiles.push(agentsSkillFile);
    }

    if (mirrorClaude) {
      const claudeSkillFile = path.join(claudeSkillsRoot, dirName, "SKILL.md");
      if (writeIfChanged(claudeSkillFile, markdown)) {
        writtenFiles.push(claudeSkillFile);
      }
    }
  }

  const removedDirs = [
    ...removeStaleRsionSkillDirs(agentsSkillsRoot, keepDirNames),
    ...(mirrorClaude ? removeStaleRsionSkillDirs(claudeSkillsRoot, keepDirNames) : [])
  ];

  return {
    projectedSlugs,
    writtenFiles,
    removedDirs
  };
}

/** Removes ALL `rsion-*` skill directories from `.agents/skills/` and `.claude/skills/`, leaving user skills intact. */
export function cleanProjectedWorkspaceSkills(workspaceRoot: string): readonly string[] {
  const empty = new Set<string>();
  return [
    ...removeStaleRsionSkillDirs(path.join(workspaceRoot, ".agents", "skills"), empty),
    ...removeStaleRsionSkillDirs(path.join(workspaceRoot, ".claude", "skills"), empty)
  ];
}
