import * as fs from "node:fs";
import * as path from "node:path";

const WIN_EXTENDED_UNC_RE = /^\\\\\?\\UNC\\/i;
const WIN_EXTENDED_PREFIX_RE = /^\\\\\?\\/;
const WIN_DRIVE_RE = /^([A-Za-z]):(?:(\/|$))/;

/**
 * Normalizes a filesystem path string to a deterministic POSIX-slash representation:
 * - Strips Windows `\\?\` / `\\?\UNC\` extended prefixes
 * - Replaces backslashes with forward slashes
 * - Collapses redundant slashes (preserving UNC `//server/share`)
 * - Lowercases Windows drive letters (`D:/Foo` -> `d:/Foo`)
 * - Removes trailing slashes (except root `/` or `c:/`)
 */
export function normalizePathString(rawPath: string): string {
  let p = rawPath.trim();
  if (!p) return "";

  if (WIN_EXTENDED_UNC_RE.test(p)) {
    p = "//" + p.slice(8);
  } else if (WIN_EXTENDED_PREFIX_RE.test(p)) {
    p = p.slice(4);
  }

  const isUnc = p.startsWith("\\\\") || p.startsWith("//");
  p = p.replace(/\\/g, "/");

  if (isUnc) {
    p = "//" + p.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  } else {
    p = p.replace(/\/{2,}/g, "/");
  }

  // Lowercase Windows drive letter for cross-call stability (C:/ vs c:/)
  const driveMatch = WIN_DRIVE_RE.exec(p);
  if (driveMatch && driveMatch[1]) {
    const lowerDrive = driveMatch[1].toLowerCase();
    p = `${lowerDrive}:${p.slice(2)}`;
    if (p.length === 2) {
      return `${lowerDrive}:/`;
    }
  }

  // Strip trailing slash except root ("/" or "c:/")
  if (p.length > 1 && p.endsWith("/") && !/^[a-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, "");
  }

  return p;
}

/**
 * Canonicalizes a local filesystem path using `fs.realpathSync.native` (with fallback to
 * `fs.realpathSync` and `path.resolve`), then normalizes slashes and Windows drive casing.
 */
export function canonicalizeFsPath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";

  // If the input is a Windows drive path on POSIX or vice versa without existing on disk,
  // avoid prefixing process.cwd() onto a foreign absolute path.
  const looksLikeForeignWinAbs =
    process.platform !== "win32" && /^[A-Za-z]:[\\/]/.test(trimmed);
  if (looksLikeForeignWinAbs) {
    return normalizePathString(trimmed);
  }

  let resolved: string;
  try {
    resolved =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(trimmed)
        : fs.realpathSync(trimmed);
  } catch {
    resolved = path.resolve(trimmed);
  }

  return normalizePathString(resolved);
}

/**
 * Returns a directory path for `inputPath`: if `inputPath` exists and is a file,
 * returns its parent directory; otherwise returns canonicalized `inputPath`.
 */
export function canonicalizeDirectoryPath(inputPath: string): string {
  const canonical = canonicalizeFsPath(inputPath);
  if (!canonical) return "";
  try {
    const stat = fs.statSync(canonical);
    if (stat.isFile()) {
      return normalizePathString(path.dirname(canonical));
    }
  } catch {
    // Non-existent path: treat as directory path
  }
  return canonical;
}

/**
 * Computes a POSIX-style relative path from `fromDir` to `toPath`, without leading `./`.
 * Returns `""` if both refer to the same path.
 */
export function toPosixRelative(fromDir: string, toPath: string): string {
  const normFrom = normalizePathString(fromDir);
  const normTo = normalizePathString(toPath);
  if (normFrom === normTo) return "";

  const rel = path.relative(normFrom, normTo).replace(/\\/g, "/");
  return rel.replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Returns true if `candidate` is strictly inside `parentDir` (or equal when `allowEqual` is true).
 */
export function isWithinDir(parentDir: string, candidate: string, allowEqual = false): boolean {
  const normParent = normalizePathString(parentDir);
  const normCandidate = normalizePathString(candidate);
  if (!normParent || !normCandidate) return false;

  const isWinPath = /^[a-z]:\//.test(normParent) || /^[a-z]:\//.test(normCandidate);
  const cmpParent = isWinPath ? normParent.toLowerCase() : normParent;
  const cmpCandidate = isWinPath ? normCandidate.toLowerCase() : normCandidate;

  if (cmpParent === cmpCandidate) return allowEqual;
  const prefix = cmpParent.endsWith("/") ? cmpParent : `${cmpParent}/`;
  return cmpCandidate.startsWith(prefix);
}

/**
 * Returns the parent directory of a normalized path, or `null` if already at filesystem root.
 */
export function getParentDir(normalizedPath: string): string | null {
  if (!normalizedPath) return null;
  if (normalizedPath === "/" || /^[a-z]:\/$/.test(normalizedPath)) {
    return null;
  }
  const parent = normalizePathString(path.dirname(normalizedPath));
  if (!parent || parent === normalizedPath) return null;
  return parent;
}
