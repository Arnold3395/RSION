import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { sha256Hex, type DualLayerAsset, type ProjectScope } from "@rsion/uhal";
import type { DbDsnOrMetaInput } from "./db.js";
import { normalizePathString } from "./paths.js";
import { resolveWebOriginScope } from "./web.js";

/** Maximum file size (2 MiB) read in full for SHA-256 hashing; larger files use fast mtime+size stat hash. */
export const DEFAULT_MAX_DRIFT_FILE_BYTES = 2 * 1024 * 1024;

export const DEFAULT_DRIFT_ANCHOR_FILES: readonly string[] = Object.freeze([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements.txt",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "schema.prisma",
  "prisma/schema.prisma",
  "openapi.yaml",
  "openapi.yml",
  "openapi.json",
  "swagger.yaml",
  "swagger.json",
  "schema.graphql",
  "graphql/schema.graphql"
]);

export interface DriftAnchorContext {
  url?: string;
  domOrStateHash?: string;
  dbDsnOrMeta?: DbDsnOrMetaInput;
  dbSchemaHash?: string;
  backboneModel?: string;
  /** Additional workspace-relative manifest/schema/API files to track. */
  extraFiles?: string[];
  /** Override candidate manifest list (defaults to `DEFAULT_DRIFT_ANCHOR_FILES`). */
  anchorFiles?: readonly string[];
  /** Max bytes to hash directly before switching to fast `stat:<size>:<mtimeMs>` hash (default 2 MiB). */
  maxFileBytes?: number;
}

export type DriftAnchorCategory = "file" | "web" | "db" | "model" | "other";

export interface DriftChange {
  key: string;
  category: DriftAnchorCategory;
  changeType: "modified" | "removed" | "added";
  previousValue?: string;
  currentValue?: string;
}

export interface DriftCompareOptions {
  /** If true, keys added in `current` that were not in `baseline` also trigger `hasDrift` (default `false`). */
  includeAdded?: boolean;
  /** If true, `model:*` changes do not set `hasDrift` (useful for Layer I environment-only checks; default `false`). */
  ignoreModelDrift?: boolean;
  /** Anchor keys to ignore during comparison. */
  ignoreKeys?: readonly string[];
}

export interface DriftComparisonResult {
  /** True if any tracked baseline anchor changed or was removed (or added when `includeAdded=true`). */
  hasDrift: boolean;
  /** True if any non-model anchor (file/web/db/other) drifted (invalidates Layer I PortableCore assumptions). */
  hasEnvironmentDrift: boolean;
  /** True if `model:backbone` (or any `model:*` anchor) drifted (triggers Layer II HostOverlay adaptation check). */
  hasModelDrift: boolean;
  changedKeys: string[];
  modifiedKeys: string[];
  removedKeys: string[];
  addedKeys: string[];
  changes: DriftChange[];
}

const PREFORMATTED_SCHEMA_HASH_RE = /^(?:sha256:[a-f0-9]{16,64}|v?\d+(?:\.\d+)*)$/i;

/**
 * Normalizes a drift anchor key across Windows & POSIX paths so `file:packages\app\package.json`
 * and `file:packages/app/package.json` always match identically.
 */
export function normalizeAnchorKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file:")) {
    const rel = trimmed
      .slice(5)
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "");
    return `file:${rel}`;
  }
  return trimmed.replace(/\\/g, "/");
}

export function classifyAnchorCategory(normalizedKey: string): DriftAnchorCategory {
  if (normalizedKey.startsWith("file:")) return "file";
  if (normalizedKey.startsWith("web:")) return "web";
  if (normalizedKey.startsWith("db:")) return "db";
  if (normalizedKey.startsWith("model:")) return "model";
  return "other";
}

/**
 * Computes a deterministic cross-platform hash for a file buffer:
 * - Normalizes CRLF -> LF on text buffers (no NUL byte) so Windows & POSIX checkouts match.
 * - Returns `sha256:<16-char-hex>`.
 */
function hashFileBuffer(buf: Buffer): string {
  const isLikelyBinary = buf.includes(0);
  const hash = createHash("sha256");
  if (isLikelyBinary) {
    hash.update(buf);
  } else {
    const text = buf.toString("utf8").replace(/\r\n/g, "\n");
    hash.update(text, "utf8");
  }
  return `sha256:${hash.digest("hex").slice(0, 16)}`;
}

function statFastHash(stat: fs.Stats): string {
  return `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

function buildCandidateRelPaths(
  scope: Pick<ProjectScope, "resolverType" | "workspaceRoot" | "subScope">,
  ctx: DriftAnchorContext
): string[] {
  const baseFiles = ctx.anchorFiles ?? DEFAULT_DRIFT_ANCHOR_FILES;
  const relSet = new Set<string>();

  const addRel = (relPath: string) => {
    const clean = relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "");
    if (!clean || clean.split("/").includes("..")) return;
    relSet.add(clean);
  };

  for (const f of baseFiles) addRel(f);
  if (ctx.extraFiles) {
    for (const f of ctx.extraFiles) addRel(f);
  }

  // In Monorepo / subScope checkouts, also anchor manifests inside the active subScope
  const subScope =
    scope.subScope && (scope.resolverType === "git_repo" || scope.resolverType === "explicit_tag" || scope.resolverType === "workspace_dir")
      ? scope.subScope.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : "";

  if (subScope && !subScope.split("/").includes("..")) {
    for (const f of baseFiles) {
      addRel(`${subScope}/${f}`);
    }
  }

  return [...relSet].sort((a, b) => a.localeCompare(b));
}

function populateNonFileAnchors(
  anchors: Record<string, string>,
  scope: Pick<ProjectScope, "projectId" | "resolverType">,
  ctx: DriftAnchorContext
): void {
  // Web / GUI origin + optional DOM structure fingerprint
  const webInfo = ctx.url ? resolveWebOriginScope(ctx.url) : null;
  const originBase =
    webInfo?.origin ??
    (scope.resolverType === "web_origin" ? scope.projectId : undefined);
  const domHash = ctx.domOrStateHash?.trim();

  if (originBase || domHash) {
    const payload =
      originBase && domHash
        ? `${originBase}|${domHash}`
        : (originBase ?? domHash)!;
    anchors["web:origin_fingerprint"] = `sha256:${sha256Hex(payload).slice(0, 16)}`;
  }

  // DB / SQL schema anchor (if observed from introspection / metadata)
  const rawDbSchemaHash =
    ctx.dbSchemaHash?.trim() ??
    (ctx.dbDsnOrMeta && typeof ctx.dbDsnOrMeta === "object"
      ? ctx.dbDsnOrMeta.schemaHash?.trim()
      : undefined);

  if (rawDbSchemaHash) {
    if (PREFORMATTED_SCHEMA_HASH_RE.test(rawDbSchemaHash)) {
      anchors["db:schema_hash"] = /^sha256:/i.test(rawDbSchemaHash)
        ? `sha256:${rawDbSchemaHash.slice(7).toLowerCase()}`
        : rawDbSchemaHash;
    } else {
      anchors["db:schema_hash"] = `sha256:${sha256Hex(rawDbSchemaHash).slice(0, 16)}`;
    }
  }

  // Host backbone model anchor (triggers Layer II HostOverlay adaptation without wiping Layer I)
  const backboneModel = ctx.backboneModel?.trim();
  if (backboneModel) {
    anchors["model:backbone"] = backboneModel;
  }
}

function sortRecordKeys(record: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = record[key]!;
  }
  return sorted;
}

/**
 * Synchronously collects Drift Anchors for a `ProjectScope` (fast `<5ms` path, never reads files > 2 MiB).
 */
export function collectDriftAnchors(
  scope: Pick<ProjectScope, "projectId" | "resolverType" | "workspaceRoot" | "subScope">,
  ctx: DriftAnchorContext = {}
): Record<string, string> {
  const anchors: Record<string, string> = {};
  const maxFileBytes = ctx.maxFileBytes ?? DEFAULT_MAX_DRIFT_FILE_BYTES;

  if (scope.workspaceRoot) {
    const rootDir = normalizePathString(scope.workspaceRoot);
    const candidates = buildCandidateRelPaths(scope, ctx);

    for (const relPosix of candidates) {
      const absPath = path.join(rootDir, ...relPosix.split("/"));
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const key = `file:${relPosix}`;
      if (stat.size > maxFileBytes) {
        anchors[key] = statFastHash(stat);
      } else {
        try {
          const buf = fs.readFileSync(absPath);
          anchors[key] = hashFileBuffer(buf);
        } catch {
          // File disappeared or unreadable — fall back to stat hash
          anchors[key] = statFastHash(stat);
        }
      }
    }
  }

  populateNonFileAnchors(anchors, scope, ctx);
  return sortRecordKeys(anchors);
}

/**
 * Asynchronously collects Drift Anchors for a `ProjectScope` (non-blocking variant for background workers).
 */
export async function collectDriftAnchorsAsync(
  scope: Pick<ProjectScope, "projectId" | "resolverType" | "workspaceRoot" | "subScope">,
  ctx: DriftAnchorContext = {}
): Promise<Record<string, string>> {
  const anchors: Record<string, string> = {};
  const maxFileBytes = ctx.maxFileBytes ?? DEFAULT_MAX_DRIFT_FILE_BYTES;

  if (scope.workspaceRoot) {
    const rootDir = normalizePathString(scope.workspaceRoot);
    const candidates = buildCandidateRelPaths(scope, ctx);

    await Promise.all(
      candidates.map(async (relPosix) => {
        const absPath = path.join(rootDir, ...relPosix.split("/"));
        let stat: fs.Stats;
        try {
          stat = await fsp.stat(absPath);
        } catch {
          return;
        }
        if (!stat.isFile()) return;

        const key = `file:${relPosix}`;
        if (stat.size > maxFileBytes) {
          anchors[key] = statFastHash(stat);
        } else {
          try {
            const buf = await fsp.readFile(absPath);
            anchors[key] = hashFileBuffer(buf);
          } catch {
            anchors[key] = statFastHash(stat);
          }
        }
      })
    );
  }

  populateNonFileAnchors(anchors, scope, ctx);
  return sortRecordKeys(anchors);
}

/**
 * Compares a baseline `driftAnchorSnapshot` against current `driftAnchors`,
 * normalizing Windows & POSIX path keys and distinguishing environment drift (Layer I)
 * from backbone model drift (Layer II).
 */
export function compareDriftAnchors(
  baseline: Record<string, string>,
  current: Record<string, string>,
  options: DriftCompareOptions = {}
): DriftComparisonResult {
  const includeAdded = options.includeAdded ?? false;
  const ignoreModelDrift = options.ignoreModelDrift ?? false;
  const ignoredSet = new Set((options.ignoreKeys ?? []).map((k) => normalizeAnchorKey(k)));

  const normBaseline = new Map<string, string>();
  for (const [k, v] of Object.entries(baseline)) {
    const nk = normalizeAnchorKey(k);
    if (nk && !ignoredSet.has(nk)) {
      normBaseline.set(nk, v);
    }
  }

  const normCurrent = new Map<string, string>();
  for (const [k, v] of Object.entries(current)) {
    const nk = normalizeAnchorKey(k);
    if (nk && !ignoredSet.has(nk)) {
      normCurrent.set(nk, v);
    }
  }

  const modifiedKeys: string[] = [];
  const removedKeys: string[] = [];
  const addedKeys: string[] = [];
  const changes: DriftChange[] = [];

  for (const [key, prevVal] of normBaseline) {
    const currVal = normCurrent.get(key);
    const category = classifyAnchorCategory(key);
    if (currVal === undefined) {
      removedKeys.push(key);
      changes.push({
        key,
        category,
        changeType: "removed",
        previousValue: prevVal
      });
    } else if (currVal !== prevVal) {
      modifiedKeys.push(key);
      changes.push({
        key,
        category,
        changeType: "modified",
        previousValue: prevVal,
        currentValue: currVal
      });
    }
  }

  for (const [key, currVal] of normCurrent) {
    if (!normBaseline.has(key)) {
      addedKeys.push(key);
      changes.push({
        key,
        category: classifyAnchorCategory(key),
        changeType: "added",
        currentValue: currVal
      });
    }
  }

  modifiedKeys.sort((a, b) => a.localeCompare(b));
  removedKeys.sort((a, b) => a.localeCompare(b));
  addedKeys.sort((a, b) => a.localeCompare(b));
  changes.sort((a, b) => a.key.localeCompare(b.key));

  const effectiveChanges = changes.filter((c) => {
    if (c.changeType === "added" && !includeAdded) return false;
    return true;
  });

  const hasModelDrift = effectiveChanges.some((c) => c.category === "model");
  const hasEnvironmentDrift = effectiveChanges.some((c) => c.category !== "model");

  const changedKeys = effectiveChanges
    .filter((c) => !(ignoreModelDrift && c.category === "model"))
    .map((c) => c.key)
    .sort((a, b) => a.localeCompare(b));

  const hasDrift = ignoreModelDrift ? hasEnvironmentDrift : changedKeys.length > 0;

  return {
    hasDrift,
    hasEnvironmentDrift,
    hasModelDrift,
    changedKeys,
    modifiedKeys,
    removedKeys,
    addedKeys,
    changes
  };
}

/** Convenience boolean predicate for checking whether two anchor snapshots have drifted. */
export function hasAnchorDrift(
  baseline: Record<string, string>,
  current: Record<string, string>,
  options?: DriftCompareOptions
): boolean {
  return compareDriftAnchors(baseline, current, options).hasDrift;
}

const RUNTIME_SHELL_ENV_RULE_RE =
  /(?:\b(?:MSYS_NO_PATHCONV|MSYS2?|Git\s+Bash|docker\s+exec|working\s+directory|checkout\s+path|path\s+conversion|CRLF|WSL2?|PowerShell)\b|(?:^|[\s`"'(])\/testbed\b)/i;
const MANIFEST_BUILD_SCRIPT_RE =
  /\b(?:package\.json|seal-v\d|npm\s+run|pnpm\s+run|cargo\s+test|go\s+test|schema\.prisma|openapi\.ya?ml)\b/i;
const EXPLICIT_CONTAINER_ENV_ANCHOR_RE =
  /(?:\bMSYS_NO_PATHCONV\b|(?:^|[\s`"'(])\/testbed\b)/i;

/**
 * Identifies OS/shell/container runtime environment invariants (e.g., `MSYS_NO_PATHCONV`, `/testbed` root)
 * that remain valid across ordinary project manifest/lockfile changes.
 */
export function isRuntimeShellEnvironmentRule(
  asset: Pick<DualLayerAsset, "portableCore">
): boolean {
  const core = asset.portableCore;
  let text = "";
  if (core.kind === "playbook_delta") {
    text = `${core.statement} ${core.rationale}`;
  } else if (core.kind === "strategy_gene") {
    text = [
      core.title,
      core.summary,
      ...core.actionPolicy ? [core.actionPolicy.rule, core.actionPolicy.verifiedFix] : [],
      ...(core.commandOrActionPatterns ?? [])
    ].join(" ");
  } else {
    return false;
  }

  if (!RUNTIME_SHELL_ENV_RULE_RE.test(text)) {
    return false;
  }
  if (MANIFEST_BUILD_SCRIPT_RE.test(text) && !EXPLICIT_CONTAINER_ENV_ANCHOR_RE.test(text)) {
    return false;
  }
  return true;
}

/**
 * Determines whether an asset depends directly on manifest/build/script anchors
 * (`commands` playbooks, scripted skills, or `block_recommended` genes)
 * vs portable architectural/domain insights, advisory genes, or shell/container runtime rules
 * that should survive ordinary multi-commit repo history and rely on RoVeRSI outcome feedback.
 */
export function isManifestDriftSensitiveAsset(
  asset: Pick<DualLayerAsset, "status" | "portableCore">
): boolean {
  if (isRuntimeShellEnvironmentRule(asset)) {
    return false;
  }
  const core = asset.portableCore;
  if (core.kind === "playbook_delta") {
    if (core.entryKind === "user_preference") return false;
    return core.section === "commands";
  }
  if (core.kind === "procedural_skill") {
    return (
      asset.status === "proven" ||
      asset.status === "scripted_tool" ||
      Boolean(core.scriptedToolSpec)
    );
  }
  if (core.kind === "strategy_gene") {
    return core.actionPolicy.mode === "block_recommended";
  }
  return false;
}
