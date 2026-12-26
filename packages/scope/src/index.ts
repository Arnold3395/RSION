export {
  canonicalizeDirectoryPath,
  canonicalizeFsPath,
  getParentDir,
  isWithinDir,
  normalizePathString,
  toPosixRelative
} from "./paths.js";

export {
  DEFAULT_RSION_EXCLUDE_ENTRIES,
  MONOREPO_SUBSCOPE_MANIFESTS,
  RSION_EXCLUDE_END,
  RSION_EXCLUDE_START,
  detectMonorepoSubScope,
  ensureGitInfoExclude,
  isFileTrackedByGit,
  normalizeGitRemoteUrl,
  parseGitConfigRemoteUrl,
  removeGitInfoExclude,
  resolveGitCommonDir,
  resolveGitRepoInfo,
  type EnsureGitInfoExcludeOptions,
  type EnsureGitInfoExcludeResult,
  type GitRepoInfo,
  type RemoveGitInfoExcludeResult
} from "./git.js";

export { resolveWebOriginScope, type WebOriginScopeInfo } from "./web.js";

export {
  resolveDbSchemaScope,
  stripDsnCredentials,
  type DbDsnOrMetaInput,
  type DbMetaInput,
  type SanitizedDbScope
} from "./db.js";

export {
  extractIntentClusterTokens,
  resolveSessionClusterProjectId
} from "./cluster.js";

export {
  DEFAULT_DRIFT_ANCHOR_FILES,
  DEFAULT_MAX_DRIFT_FILE_BYTES,
  classifyAnchorCategory,
  collectDriftAnchors,
  collectDriftAnchorsAsync,
  compareDriftAnchors,
  hasAnchorDrift,
  isManifestDriftSensitiveAsset,
  isRuntimeShellEnvironmentRule,
  normalizeAnchorKey,
  type DriftAnchorCategory,
  type DriftAnchorContext,
  type DriftChange,
  type DriftCompareOptions,
  type DriftComparisonResult
} from "./drift.js";

export {
  resolveProjectScope,
  type ResolveProjectScopeOptions,
  type ScopeResolveInput
} from "./resolver.js";
