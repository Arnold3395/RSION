import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { sha256Hex } from "@rsion/uhal";
import {
  canonicalizeDirectoryPath,
  canonicalizeFsPath,
  getParentDir,
  isWithinDir,
  normalizePathString,
  toPosixRelative
} from "./paths.js";

export const MONOREPO_SUBSCOPE_MANIFESTS: readonly string[] = Object.freeze([
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod"
]);

export const RSION_EXCLUDE_START = "# RSION:START";
export const RSION_EXCLUDE_END = "# RSION:END";

export const DEFAULT_RSION_EXCLUDE_ENTRIES: readonly string[] = Object.freeze([
  ".agents/skills/rsion-*/",
  ".claude/skills/rsion-*/"
]);

export interface GitRepoInfo {
  /** Active checkout root directory (for worktrees, the worktree root). */
  repoRoot: string;
  /** The `.git` directory for this checkout (for worktrees, `<main>/.git/worktrees/<name>`). */
  gitDir: string;
  /** Shared common git directory (`<main>/.git` for worktrees, same as `gitDir` for standard repos). */
  commonGitDir: string;
  /** True when checkout is a linked git worktree (`.git` file with `commondir`). */
  isWorktree: boolean;
  /** Raw `remote.origin.url` from `<commonGitDir>/config` if present (may contain credentials — never expose verbatim). */
  originUrl?: string;
  /** Canonical credential-stripped projectId (`git:<host>/<org>/<repo>` or `git-local:<sha256_16>`). */
  projectId: string;
  /** Nearest Monorepo sub-package relative POSIX path, if `cwd` is inside a sub-package distinct from `repoRoot`. */
  subScope?: string;
}

export interface EnsureGitInfoExcludeOptions {
  /** Override base entries inside the `# RSION:START` block (defaults to `DEFAULT_RSION_EXCLUDE_ENTRIES`). */
  entries?: string[];
  /** Additional entries to include inside the managed fence. */
  extraEntries?: string[];
  /** Include `AGENTS.md` in the managed fence (only when RSION created an untracked `AGENTS.md`). */
  includeAgentsMd?: boolean;
  /** When `includeAgentsMd` is true, verify `AGENTS.md` is not tracked by git before adding it (default `true`). */
  checkAgentsMdTracked?: boolean;
}

export interface EnsureGitInfoExcludeResult {
  updated: boolean;
  isGitRepo: boolean;
  isWorktree: boolean;
  commonGitDir: string | null;
  excludeFilePath: string | null;
  entries: string[];
}

export interface RemoveGitInfoExcludeResult {
  removed: boolean;
  isGitRepo: boolean;
  excludeFilePath: string | null;
}

function clampProjectId(projectId: string): string {
  if (projectId.length <= 256) return projectId;
  const suffix = `:${sha256Hex(projectId).slice(0, 16)}`;
  return projectId.slice(0, 256 - suffix.length) + suffix;
}

/**
 * Resolves `.git` directory or `.git` worktree/submodule file at `repoRootDir`.
 * Pure filesystem reads only — zero subprocess spawns.
 */
function inspectDotGit(repoRootDir: string): {
  gitDir: string;
  commonGitDir: string;
  isWorktree: boolean;
} | null {
  const dotGitPath = path.join(repoRootDir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGitPath);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    const gitDir = canonicalizeFsPath(dotGitPath);
    const commonDirFile = path.join(gitDir, "commondir");
    const commonGitDir = readCommonDirFile(gitDir, commonDirFile) ?? gitDir;
    return {
      gitDir,
      commonGitDir,
      isWorktree: commonGitDir !== gitDir
    };
  }

  if (stat.isFile()) {
    let raw: string;
    try {
      raw = fs.readFileSync(dotGitPath, "utf8");
    } catch {
      return null;
    }
    const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
    if (!match || !match[1]) return null;

    const target = match[1].trim();
    const resolvedGitDir = path.isAbsolute(target)
      ? target
      : path.resolve(repoRootDir, target);
    const gitDir = canonicalizeFsPath(resolvedGitDir);

    const commonDirFile = path.join(gitDir, "commondir");
    const resolvedCommon = readCommonDirFile(gitDir, commonDirFile);
    if (resolvedCommon) {
      return {
        gitDir,
        commonGitDir: resolvedCommon,
        isWorktree: true
      };
    }

    // Submodule or standalone `.git` file without `commondir`
    return {
      gitDir,
      commonGitDir: gitDir,
      isWorktree: false
    };
  }

  return null;
}

function readCommonDirFile(gitDir: string, commonDirFilePath: string): string | null {
  try {
    const stat = fs.statSync(commonDirFilePath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(commonDirFilePath, "utf8").trim();
    if (!raw) return null;
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
    return canonicalizeFsPath(resolved);
  } catch {
    return null;
  }
}

/**
 * Strips inline git-config comments (`#` or `;`) outside double quotes and unquotes value.
 */
function parseGitConfigValue(rawValue: string): string {
  let inQuotes = false;
  let escaped = false;
  let result = "";

  for (let i = 0; i < rawValue.length; i++) {
    const ch = rawValue[i]!;
    if (escaped) {
      if (ch === "n") result += "\n";
      else if (ch === "t") result += "\t";
      else result += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inQuotes) {
        escaped = true;
      } else {
        result += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    result += ch;
  }

  return result.trim();
}

/**
 * Parses `remote.<remoteName>.url` directly from a git config file string (pure string parse).
 */
export function parseGitConfigRemoteUrl(configContent: string, remoteName = "origin"): string | undefined {
  const lines = configContent.split(/\r?\n/);
  let inTargetSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("[")) {
      const headerMatch = /^\[([a-zA-Z0-9-]+)(?:\s+"([^"]+)"|\.([a-zA-Z0-9._-]+))?\s*\]/.exec(line);
      if (headerMatch) {
        const section = (headerMatch[1] ?? "").toLowerCase();
        const subsection = headerMatch[2] ?? headerMatch[3] ?? "";
        inTargetSection = section === "remote" && subsection === remoteName;
      } else {
        inTargetSection = false;
      }
      continue;
    }

    if (!inTargetSection) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    if (key !== "url") continue;

    const val = parseGitConfigValue(line.slice(eqIdx + 1));
    if (val) return val;
  }

  return undefined;
}

/**
 * Normalizes a Git remote URL into a canonical, strictly credential-stripped `projectId`:
 * - `https://user:pass@github.com/Org/Repo.git` -> `git:github.com/org/repo`
 * - `git@github.com:Org/Repo.git` -> `git:github.com/org/repo`
 * - `ssh://git@gitlab.corp.com:2222/Team/App.git` -> `git:gitlab.corp.com:2222/team/app`
 * - `file:///path/to/repo.git` or local path -> `git-local:<sha256_16>`
 */
export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Local file:// URL or filesystem path remote
  if (/^file:\/\//i.test(trimmed)) {
    const stripped = trimmed.replace(/^file:\/\//i, "").replace(/^\/([A-Za-z]:[\\/])/, "$1");
    const normLocal = normalizePathString(stripped).replace(/\.git$/i, "");
    if (!normLocal) return null;
    return `git-local:${sha256Hex(normLocal.toLowerCase()).slice(0, 16)}`;
  }

  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed.startsWith(".\\") || trimmed.startsWith("..\\")) {
    const normLocal = normalizePathString(trimmed).replace(/\.git$/i, "");
    return `git-local:${sha256Hex(normLocal.toLowerCase()).slice(0, 16)}`;
  }

  // Standard scheme URL: https://, http://, ssh://, git://, git+ssh://, git+https://
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1] && schemeMatch[2]) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = schemeMatch[2];

    // Split authority from path (first `/`), strip query/fragment
    const withoutQuery = rest.split(/[?#]/)[0] ?? "";
    const firstSlash = withoutQuery.indexOf("/");
    if (firstSlash === -1) return null;

    const rawAuthority = withoutQuery.slice(0, firstSlash);
    const rawPath = withoutQuery.slice(firstSlash + 1);

    // Strip any credentials up to the LAST `@` (handles passwords with unencoded `@`)
    const lastAt = rawAuthority.lastIndexOf("@");
    const hostPort = (lastAt >= 0 ? rawAuthority.slice(lastAt + 1) : rawAuthority).trim().toLowerCase();
    if (!hostPort) return null;

    // Handle host:port vs Azure DevOps `:v3` non-numeric segment
    let normalizedHost = hostPort;
    let extraPathPrefix = "";
    const colonIdx = hostPort.lastIndexOf(":");
    if (colonIdx !== -1 && !hostPort.endsWith("]")) {
      const hostPart = hostPort.slice(0, colonIdx);
      const portOrSeg = hostPort.slice(colonIdx + 1);
      if (/^\d+$/.test(portOrSeg)) {
        const isDefaultPort =
          (portOrSeg === "443" && (scheme === "https" || scheme === "git+https")) ||
          (portOrSeg === "80" && scheme === "http") ||
          (portOrSeg === "22" && (scheme === "ssh" || scheme === "git+ssh")) ||
          (portOrSeg === "9418" && scheme === "git");
        normalizedHost = isDefaultPort ? hostPart : `${hostPart}:${portOrSeg}`;
      } else {
        normalizedHost = hostPart;
        extraPathPrefix = `${portOrSeg}/`;
      }
    }

    const cleanPath = `${extraPathPrefix}${rawPath}`
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/{2,}/g, "/")
      .replace(/\.git$/i, "")
      .toLowerCase();

    if (!normalizedHost || !cleanPath) return null;
    return clampProjectId(`git:${normalizedHost}/${cleanPath}`);
  }

  // SCP-style SSH URL: [user@]host:org/repo(.git)
  const scpMatch = /^(?:[^/\s@]+@)?([^/\s:]+):(.+)$/.exec(trimmed);
  if (scpMatch && scpMatch[1] && scpMatch[2]) {
    const host = scpMatch[1].trim().toLowerCase();
    const rawPath = scpMatch[2].split(/[?#]/)[0] ?? "";
    const cleanPath = rawPath
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/{2,}/g, "/")
      .replace(/\.git$/i, "")
      .toLowerCase();

    if (!host || !cleanPath) return null;
    return clampProjectId(`git:${host}/${cleanPath}`);
  }

  return null;
}

/**
 * Walks from `cwdDir` upward (stopping strictly before `repoRoot`) to find the nearest
 * Monorepo sub-package manifest (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`).
 */
export function detectMonorepoSubScope(cwdDir: string, repoRoot: string): string | undefined {
  const normCwd = canonicalizeDirectoryPath(cwdDir);
  const normRoot = canonicalizeFsPath(repoRoot);
  if (!normCwd || !normRoot || !isWithinDir(normRoot, normCwd, false)) {
    return undefined;
  }

  let cursor: string | null = normCwd;
  while (cursor && isWithinDir(normRoot, cursor, false)) {
    for (const manifest of MONOREPO_SUBSCOPE_MANIFESTS) {
      try {
        const stat = fs.statSync(path.join(cursor, manifest));
        if (stat.isFile()) {
          const rel = toPosixRelative(normRoot, cursor);
          return rel || undefined;
        }
      } catch {
        // Manifest absent at this level
      }
    }
    cursor = getParentDir(cursor);
  }

  return undefined;
}

/**
 * Resolves Git repository metadata (including linked worktree `commondir`, `remote.origin.url`,
 * and Monorepo `subScope`) by walking upward from `cwd`. Zero subprocess spawns (<1ms).
 */
export function resolveGitRepoInfo(cwd: string): GitRepoInfo | null {
  const startDir = canonicalizeDirectoryPath(cwd);
  if (!startDir) return null;

  let cursor: string | null = startDir;
  while (cursor) {
    const git = inspectDotGit(cursor);
    if (git) {
      const repoRoot = canonicalizeFsPath(cursor);
      let originUrl: string | undefined;
      try {
        const configPath = path.join(git.commonGitDir, "config");
        const configText = fs.readFileSync(configPath, "utf8");
        originUrl = parseGitConfigRemoteUrl(configText, "origin");
      } catch {
        // Config missing or unreadable
      }

      const normalizedRemote = originUrl ? normalizeGitRemoteUrl(originUrl) : null;

      // For local-only repos without origin, use the shared main repo identity root
      // so a main checkout and its linked git worktrees resolve to the SAME projectId.
      const identityRoot =
        git.isWorktree && path.basename(git.commonGitDir).toLowerCase() === ".git"
          ? canonicalizeFsPath(path.dirname(git.commonGitDir))
          : git.isWorktree
            ? git.commonGitDir
            : repoRoot;

      const projectId =
        normalizedRemote ?? `git-local:${sha256Hex(identityRoot).slice(0, 16)}`;

      const subScope = detectMonorepoSubScope(startDir, repoRoot);

      return {
        repoRoot,
        gitDir: git.gitDir,
        commonGitDir: git.commonGitDir,
        isWorktree: git.isWorktree,
        ...(originUrl ? { originUrl } : {}),
        projectId,
        ...(subScope ? { subScope } : {})
      };
    }

    cursor = getParentDir(cursor);
  }

  return null;
}

/**
 * Resolves the shared `$GIT_COMMON_DIR` for a workspace path (worktree-aware).
 */
export function resolveGitCommonDir(workspacePath: string): {
  commonGitDir: string;
  gitDir: string;
  repoRoot: string;
  isWorktree: boolean;
} | null {
  const info = resolveGitRepoInfo(workspacePath);
  if (!info) return null;
  return {
    commonGitDir: info.commonGitDir,
    gitDir: info.gitDir,
    repoRoot: info.repoRoot,
    isWorktree: info.isWorktree
  };
}

/**
 * Checks whether a relative file path is tracked by Git (`git ls-files --error-unmatch`).
 * Returns `false` if untracked or if git is unavailable.
 */
export function isFileTrackedByGit(workspaceRoot: string, relativeFilePath: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", relativeFilePath], {
      cwd: workspaceRoot,
      stdio: "ignore",
      windowsHide: true,
      timeout: 3000
    });
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY") {
        break;
      }
      // Brief synchronous spin for Windows antivirus/indexer lock release
      const until = Date.now() + 10;
      while (Date.now() < until) {
        // wait
      }
    }
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

const RSION_START_LINE_RE = /^# RSION:START(?=\r?$)/m;
const RSION_END_LINE_RE = /^# RSION:END(?=\r?$)/m;

function findManagedFenceSpan(content: string): { start: number; end: number } | null {
  const startMatch = RSION_START_LINE_RE.exec(content);
  if (!startMatch || startMatch.index === undefined) return null;
  const tail = content.slice(startMatch.index);
  const endMatch = RSION_END_LINE_RE.exec(tail);
  if (!endMatch || endMatch.index === undefined) return null;
  return {
    start: startMatch.index,
    end: startMatch.index + endMatch.index + endMatch[0].length
  };
}

/**
 * Idempotently updates `<commonGitDir>/info/exclude` (worktree-aware) with RSION's
 * `# RSION:START ... # RSION:END` managed fence. NEVER touches `.gitignore`.
 */
export function ensureGitInfoExclude(
  workspacePath: string,
  options: EnsureGitInfoExcludeOptions = {}
): EnsureGitInfoExcludeResult {
  const git = resolveGitCommonDir(workspacePath);
  if (!git) {
    return {
      updated: false,
      isGitRepo: false,
      isWorktree: false,
      commonGitDir: null,
      excludeFilePath: null,
      entries: []
    };
  }

  const baseEntries = options.entries ?? [...DEFAULT_RSION_EXCLUDE_ENTRIES];
  const combined: string[] = [];
  const seen = new Set<string>();
  const addUnique = (entry: string) => {
    const trimmed = entry.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      combined.push(trimmed);
    }
  };

  for (const e of baseEntries) addUnique(e);
  if (options.includeAgentsMd) {
    const shouldCheck = options.checkAgentsMdTracked ?? true;
    const tracked = shouldCheck ? isFileTrackedByGit(git.repoRoot, "AGENTS.md") : false;
    if (!tracked) {
      addUnique("AGENTS.md");
    }
  }
  if (options.extraEntries) {
    for (const e of options.extraEntries) addUnique(e);
  }

  const excludeFilePath = normalizePathString(path.join(git.commonGitDir, "info", "exclude"));
  let existing = "";
  let fileExists = false;
  try {
    existing = fs.readFileSync(excludeFilePath, "utf8");
    fileExists = true;
  } catch {
    existing = "";
  }

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const fencedBlock = [RSION_EXCLUDE_START, ...combined, RSION_EXCLUDE_END].join(eol);
  const span = findManagedFenceSpan(existing);

  let nextContent: string;
  if (span) {
    const before = existing.slice(0, span.start);
    const after = existing.slice(span.end);
    nextContent = `${before}${fencedBlock}${after}`;
    if (!nextContent.endsWith(eol)) {
      nextContent += eol;
    }
  } else if (existing.length === 0) {
    nextContent = `${fencedBlock}${eol}`;
  } else {
    const separator = existing.endsWith("\n") ? "" : eol;
    nextContent = `${existing}${separator}${fencedBlock}${eol}`;
  }

  if (fileExists && nextContent === existing) {
    return {
      updated: false,
      isGitRepo: true,
      isWorktree: git.isWorktree,
      commonGitDir: git.commonGitDir,
      excludeFilePath,
      entries: combined
    };
  }

  writeFileAtomicSync(excludeFilePath, nextContent);

  return {
    updated: true,
    isGitRepo: true,
    isWorktree: git.isWorktree,
    commonGitDir: git.commonGitDir,
    excludeFilePath,
    entries: combined
  };
}

/**
 * Removes ONLY the `# RSION:START ... # RSION:END` managed fence from `<commonGitDir>/info/exclude`,
 * preserving all user-authored exclude rules untouched.
 */
export function removeGitInfoExclude(workspacePath: string): RemoveGitInfoExcludeResult {
  const git = resolveGitCommonDir(workspacePath);
  if (!git) {
    return { removed: false, isGitRepo: false, excludeFilePath: null };
  }

  const excludeFilePath = normalizePathString(path.join(git.commonGitDir, "info", "exclude"));
  let existing: string;
  try {
    existing = fs.readFileSync(excludeFilePath, "utf8");
  } catch {
    return { removed: false, isGitRepo: true, excludeFilePath };
  }

  const span = findManagedFenceSpan(existing);
  if (!span) {
    return { removed: false, isGitRepo: true, excludeFilePath };
  }

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const before = existing.slice(0, span.start).replace(/(?:\r?\n)+$/, "");
  const after = existing.slice(span.end).replace(/^(?:\r?\n)+/, "");

  let nextContent = "";
  if (before && after) {
    nextContent = `${before}${eol}${after}`;
  } else if (before) {
    nextContent = `${before}${eol}`;
  } else if (after) {
    nextContent = after.endsWith(eol) ? after : `${after}${eol}`;
  }

  writeFileAtomicSync(excludeFilePath, nextContent);
  return { removed: true, isGitRepo: true, excludeFilePath };
}
