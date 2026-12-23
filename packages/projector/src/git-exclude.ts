import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "@rsion/storage";

export const PROJECTOR_EXCLUDE_START = "# RSION:START";
export const PROJECTOR_EXCLUDE_END = "# RSION:END";

export const DEFAULT_PROJECTOR_EXCLUDE_ENTRIES: readonly string[] = Object.freeze([
  ".agents/skills/rsion-*/",
  ".claude/skills/rsion-*/"
]);

export interface ResolvedGitDirs {
  readonly repoRoot: string;
  readonly gitDir: string;
  readonly commonGitDir: string;
  readonly isWorktree: boolean;
}

export interface EnsureProjectorGitExcludeOptions {
  /** Extra entries to include inside `# RSION:START .. # RSION:END`. */
  readonly extraEntries?: readonly string[];
  /** Include `AGENTS.md` ONLY if RSION created an untracked `AGENTS.md` itself. */
  readonly includeAgentsMd?: boolean;
  /** Verify `AGENTS.md` is not tracked by git before adding it (default `true`). */
  readonly checkAgentsMdTracked?: boolean;
}

export interface EnsureProjectorGitExcludeResult {
  readonly isGitRepo: boolean;
  readonly isWorktree: boolean;
  readonly updated: boolean;
  readonly commonGitDir: string | null;
  readonly excludeFilePath: string | null;
  readonly entries: readonly string[];
}

function readCommonDirFile(gitDir: string): string | null {
  const commonFile = path.join(gitDir, "commondir");
  try {
    const stat = fs.statSync(commonFile);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(commonFile, "utf8").trim();
    if (!raw) return null;
    return path.resolve(gitDir, raw);
  } catch {
    return null;
  }
}

function inspectDotGitAt(dir: string): ResolvedGitDirs | null {
  const dotGit = path.join(dir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    const gitDir = path.resolve(dotGit);
    const common = readCommonDirFile(gitDir) ?? gitDir;
    return {
      repoRoot: path.resolve(dir),
      gitDir,
      commonGitDir: common,
      isWorktree: path.resolve(common) !== gitDir
    };
  }

  if (stat.isFile()) {
    let raw: string;
    try {
      raw = fs.readFileSync(dotGit, "utf8");
    } catch {
      return null;
    }
    const m = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
    if (!m?.[1]) return null;
    const gitDir = path.resolve(dir, m[1].trim());
    const common = readCommonDirFile(gitDir);
    return {
      repoRoot: path.resolve(dir),
      gitDir,
      commonGitDir: common ?? gitDir,
      isWorktree: common !== null
    };
  }

  return null;
}

/**
 * Walks upward from `workspaceRoot` resolving `.git` directory or linked worktree
 * `.git` file + `commondir` purely via filesystem reads (TECH_SPEC §3.5(3)).
 */
export function resolveWorkspaceGitCommonDir(workspaceRoot: string): ResolvedGitDirs | null {
  let current = path.resolve(workspaceRoot);
  while (true) {
    const found = inspectDotGitAt(current);
    if (found) return found;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Returns `true` if `relFile` is tracked by git (`git ls-files --error-unmatch`). */
export function isWorkspaceFileTrackedByGit(repoRoot: string, relFile: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", relFile], {
      cwd: repoRoot,
      stdio: "ignore",
      timeout: 2000,
      windowsHide: true
    });
    return true;
  } catch {
    return false;
  }
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Idempotently updates `<commonGitDir>/info/exclude` (creating `info/` if absent)
 * with `# RSION:START .. # RSION:END` while NEVER touching `.gitignore`.
 */
export function ensureProjectorGitExclude(
  workspaceRoot: string,
  options: EnsureProjectorGitExcludeOptions = {}
): EnsureProjectorGitExcludeResult {
  const gitInfo = resolveWorkspaceGitCommonDir(workspaceRoot);
  if (!gitInfo) {
    return {
      isGitRepo: false,
      isWorktree: false,
      updated: false,
      commonGitDir: null,
      excludeFilePath: null,
      entries: []
    };
  }

  const entries: string[] = [...DEFAULT_PROJECTOR_EXCLUDE_ENTRIES];
  if (options.includeAgentsMd) {
    const shouldCheck = options.checkAgentsMdTracked !== false;
    const tracked = shouldCheck && isWorkspaceFileTrackedByGit(gitInfo.repoRoot, "AGENTS.md");
    if (!tracked && !entries.includes("AGENTS.md")) {
      entries.push("AGENTS.md");
    }
  }
  if (options.extraEntries) {
    for (const extra of options.extraEntries) {
      const trimmed = extra.trim();
      if (trimmed && !entries.includes(trimmed)) {
        entries.push(trimmed);
      }
    }
  }

  const excludeFilePath = path.join(gitInfo.commonGitDir, "info", "exclude");
  const existing = fs.existsSync(excludeFilePath)
    ? fs.readFileSync(excludeFilePath, "utf8")
    : "";
  const eol = existing ? detectEol(existing) : "\n";

  const managedBlock = [PROJECTOR_EXCLUDE_START, ...entries, PROJECTOR_EXCLUDE_END].join(eol);
  const fenceRe = new RegExp(
    `^[ \\t]*${PROJECTOR_EXCLUDE_START}[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*${PROJECTOR_EXCLUDE_END}[ \\t]*$`,
    "m"
  );

  let next: string;
  if (fenceRe.test(existing)) {
    next = existing.replace(fenceRe, managedBlock);
  } else if (existing.length === 0) {
    next = `${managedBlock}${eol}`;
  } else {
    const trimmedEnd = existing.replace(/(?:\r?\n)+$/, "");
    next = `${trimmedEnd}${eol}${eol}${managedBlock}${eol}`;
  }

  const updated = next !== existing;
  if (updated) {
    writeAtomic(excludeFilePath, next);
  }

  return {
    isGitRepo: true,
    isWorktree: gitInfo.isWorktree,
    updated,
    commonGitDir: gitInfo.commonGitDir,
    excludeFilePath,
    entries
  };
}

/** Removes only the `# RSION:START .. # RSION:END` block from `<commonGitDir>/info/exclude`. */
export function removeProjectorGitExclude(workspaceRoot: string): {
  readonly isGitRepo: boolean;
  readonly removed: boolean;
  readonly excludeFilePath: string | null;
} {
  const gitInfo = resolveWorkspaceGitCommonDir(workspaceRoot);
  if (!gitInfo) {
    return { isGitRepo: false, removed: false, excludeFilePath: null };
  }
  const excludeFilePath = path.join(gitInfo.commonGitDir, "info", "exclude");
  if (!fs.existsSync(excludeFilePath)) {
    return { isGitRepo: true, removed: false, excludeFilePath };
  }
  const existing = fs.readFileSync(excludeFilePath, "utf8");
  const eol = detectEol(existing);
  const fenceRe = new RegExp(
    `(?:\\r?\\n)*^[ \\t]*${PROJECTOR_EXCLUDE_START}[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*${PROJECTOR_EXCLUDE_END}[ \\t]*(?:\\r?\\n)?`,
    "m"
  );
  if (!fenceRe.test(existing)) {
    return { isGitRepo: true, removed: false, excludeFilePath };
  }
  const stripped = existing.replace(fenceRe, eol).replace(/^\r?\n+/, "");
  const normalized = stripped.trim().length === 0 ? "" : `${stripped.replace(/(?:\r?\n)+$/, "")}${eol}`;
  writeAtomic(excludeFilePath, normalized);
  return { isGitRepo: true, removed: true, excludeFilePath };
}
