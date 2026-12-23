import {
  ProjectScopeSchema,
  sha256Hex,
  slugify,
  type ProjectScope,
  type ScopeResolveInput as UhalScopeResolveInput
} from "@rsion/uhal";
import { resolveSessionClusterProjectId } from "./cluster.js";
import { resolveDbSchemaScope, type DbDsnOrMetaInput } from "./db.js";
import { collectDriftAnchors, type DriftAnchorContext } from "./drift.js";
import { resolveGitRepoInfo } from "./git.js";
import { canonicalizeDirectoryPath } from "./paths.js";
import { resolveWebOriginScope } from "./web.js";

/**
 * Extended scope resolution input compatible with `@rsion/uhal`'s `ScopeResolveInput`,
 * additionally accepting raw DB DSN strings, optional DOM/schema drift hashes, and custom env maps.
 */
export interface ScopeResolveInput extends Omit<UhalScopeResolveInput, "dbDsnOrMeta"> {
  dbDsnOrMeta?: DbDsnOrMetaInput;
  domOrStateHash?: string;
  dbSchemaHash?: string;
  /** Override environment map (defaults to `process.env`) for `RSION_PROJECT_ID` lookup. */
  env?: Record<string, string | undefined>;
}

export interface ResolveProjectScopeOptions {
  /** Whether to collect drift anchors automatically (default `true`). */
  collectDriftAnchors?: boolean;
  /** Extra drift anchor options (e.g. `extraFiles`, `maxFileBytes`). */
  driftContext?: Omit<
    DriftAnchorContext,
    "url" | "domOrStateHash" | "dbDsnOrMeta" | "dbSchemaHash" | "backboneModel"
  >;
}

function formatExplicitProjectId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes(":")) {
    if (trimmed.length <= 256) return trimmed;
    const suffix = `:${sha256Hex(trimmed).slice(0, 16)}`;
    return trimmed.slice(0, 256 - suffix.length) + suffix;
  }
  return `custom:${slugify(trimmed, 64)}`;
}

/**
 * Resolves a domain-agnostic `ProjectScope` following the deterministic 6-domain priority chain
 * specified in TECH_SPEC §5.1:
 *   1. `explicit_tag` (`explicitProjectId` or `RSION_PROJECT_ID` env var)
 *   2. `git_repo` (local `.git` dir or worktree `.git` file + `commondir` + Monorepo `subScope`)
 *   3. `web_origin` (`http:` / `https:` URL origin + non-generic tenant segment)
 *   4. `db_schema` (credential-stripped DB DSN / schema metadata fingerprint)
 *   5. `workspace_dir` (canonicalized local directory hash)
 *   6. `session_cluster` (fallback top-6 normalized intent tokens hash or `cluster:default`)
 */
export function resolveProjectScope(
  input: ScopeResolveInput = {},
  options: ResolveProjectScopeOptions = {}
): ProjectScope {
  const envMap = input.env ?? process.env;
  const shouldCollectDrift = options.collectDriftAnchors ?? true;

  let baseScope: Omit<ProjectScope, "driftAnchors">;

  // 1. explicit_tag
  const rawExplicit =
    input.explicitProjectId?.trim() || envMap["RSION_PROJECT_ID"]?.trim() || "";
  if (rawExplicit) {
    let workspaceRoot: string | undefined;
    let subScope: string | undefined;

    if (input.cwd?.trim()) {
      const gitInfo = resolveGitRepoInfo(input.cwd);
      if (gitInfo) {
        workspaceRoot = gitInfo.repoRoot;
        subScope = gitInfo.subScope;
      } else {
        workspaceRoot = canonicalizeDirectoryPath(input.cwd) || undefined;
      }
    }

    baseScope = {
      projectId: formatExplicitProjectId(rawExplicit),
      resolverType: "explicit_tag",
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(subScope ? { subScope } : {})
    };
  } else {
    // 2. git_repo
    const gitInfo = input.cwd?.trim() ? resolveGitRepoInfo(input.cwd) : null;
    if (gitInfo) {
      baseScope = {
        projectId: gitInfo.projectId,
        resolverType: "git_repo",
        workspaceRoot: gitInfo.repoRoot,
        ...(gitInfo.subScope ? { subScope: gitInfo.subScope } : {})
      };
    } else {
      // 3. web_origin
      const webInfo = input.url?.trim() ? resolveWebOriginScope(input.url) : null;
      if (webInfo) {
        baseScope = {
          projectId: webInfo.projectId,
          resolverType: "web_origin",
          ...(webInfo.subScope ? { subScope: webInfo.subScope } : {})
        };
      } else {
        // 4. db_schema
        const dbInfo = input.dbDsnOrMeta ? resolveDbSchemaScope(input.dbDsnOrMeta) : null;
        if (dbInfo) {
          baseScope = {
            projectId: dbInfo.projectId,
            resolverType: "db_schema",
            ...(dbInfo.subScope ? { subScope: dbInfo.subScope } : {})
          };
        } else if (input.cwd?.trim()) {
          // 5. workspace_dir
          const canonicalDir = canonicalizeDirectoryPath(input.cwd);
          baseScope = {
            projectId: `dir:${sha256Hex(canonicalDir).slice(0, 16)}`,
            resolverType: "workspace_dir",
            workspaceRoot: canonicalDir
          };
        } else {
          // 6. session_cluster fallback
          const cluster = resolveSessionClusterProjectId(input.intentText);
          baseScope = {
            projectId: cluster.projectId,
            resolverType: "session_cluster"
          };
        }
      }
    }
  }

  const driftAnchors = shouldCollectDrift
    ? collectDriftAnchors(baseScope, {
        ...options.driftContext,
        ...(input.url ? { url: input.url } : {}),
        ...(input.domOrStateHash ? { domOrStateHash: input.domOrStateHash } : {}),
        ...(input.dbDsnOrMeta ? { dbDsnOrMeta: input.dbDsnOrMeta } : {}),
        ...(input.dbSchemaHash ? { dbSchemaHash: input.dbSchemaHash } : {}),
        ...(input.backboneModel ? { backboneModel: input.backboneModel } : {})
      })
    : {};

  return ProjectScopeSchema.parse({
    ...baseScope,
    driftAnchors
  });
}
