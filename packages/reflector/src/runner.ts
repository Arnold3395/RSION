import { execFileSync } from "node:child_process";
import type { CloudRouter } from "@rsion/cloud-router";
import { isCloudReflectionAllowed, validateSafeRegex } from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import type {
  AdmissionReport,
  CanonicalEvent,
  CoverageStepRecord,
  DualLayerAsset,
  ExternalOutcomeEvent,
  RsionConfig
} from "@rsion/uhal";
import {
  createDefaultVerifierRegistry,
  type EpisodeBundle,
  type VerifierContext,
  type VerifierRegistry
} from "@rsion/verifiers";
import {
  evaluateAdmissionGates,
  hasGenePatternMatchingOkActionInProject
} from "./admission.js";
import {
  curatePlaybookDeltas,
  distillContrastiveSkill,
  distillStrategyGene,
  planEpisodeReflection,
  synthesizeObservationFilter,
  type HostOverlayUpdate
} from "./distillers.js";
import { analyzeEpisodeFriction, selectReflectionTier } from "./friction.js";
import {
  checkAndMarkDrift,
  patchSkillFromCoverage,
  recordOutcomeAndTransition
} from "./plasticity.js";
import { runLocalMetaRsiSweep } from "./meta-rsi.js";

const PLAYBOOK_OVERLAP_STOPWORDS = new Set([
  "src",
  "lib",
  "app",
  "dist",
  "test",
  "tests",
  "testing",
  "pytest",
  "py",
  "ts",
  "js",
  "mjs",
  "json",
  "yaml",
  "toml",
  "owns",
  "with",
  "from",
  "this",
  "that",
  "when",
  "into",
  "only",
  "must",
  "should",
  "always",
  "never",
  "avoid",
  "verify",
  "verified",
  "check",
  "checks",
  "behavior",
  "related",
  "regression",
  "coverage",
  "invariant",
  "module",
  "files",
  "file",
  "testbed",
  "location",
  "report",
  "use",
  "run",
  "via"
]);

const GENERIC_BASENAME_ANCHORS = new Set([
  "tests.py",
  "runtests.py",
  "conftest.py",
  "__init__.py",
  "setup.py",
  "index.ts",
  "index.tsx",
  "index.js",
  "index.mjs",
  "mod.rs",
  "lib.rs",
  "main.go"
]);

function hasPlaybookEpisodeOverlap(
  asset: DualLayerAsset,
  events: readonly CanonicalEvent[]
): boolean {
  if (asset.portableCore.kind !== "playbook_delta") return true;
  const statement = `${asset.slug} ${asset.portableCore.statement}`.toLowerCase();

  // Prefer concrete file/path anchors (e.g. `models/query.py`, `_pytest/skipping.py`) when present
  // and avoid stripping to overly generic single-word stems like `query` / `models` / `base` / `config`
  // or generic bare filenames like `tests.py` / `index.ts`.
  const pathMatches =
    statement.match(/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/g) ?? [];
  const tokens = new Set<string>();
  for (const pm of pathMatches) {
    const clean = pm.replace(/^\/+|\/+$/g, "");
    const parts = clean.split("/").filter(Boolean);
    const base = parts[parts.length - 1] ?? clean;
    if (base.length >= 4 && !GENERIC_BASENAME_ANCHORS.has(base)) {
      tokens.add(base);
    }
    if (parts.length >= 2) {
      tokens.add(`${parts[parts.length - 2]}/${base}`);
    }
  }
  if (tokens.size === 0) {
    for (const w of statement.match(/[a-z0-9_]{4,}/g) ?? []) {
      if (!PLAYBOOK_OVERLAP_STOPWORDS.has(w)) {
        tokens.add(w);
      }
    }
  }
  if (tokens.size === 0) return false;

  const epChunks: string[] = [];
  for (const ev of events) {
    if (ev.type === "UserIntentOrSteering") {
      epChunks.push(ev.textRedacted.toLowerCase());
    } else if (ev.type === "AgentAction") {
      epChunks.push(JSON.stringify(ev.paramsRedacted).toLowerCase());
    }
  }
  const epCorpus = epChunks.join("\n");
  for (const tok of tokens) {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[\\s"'\\/:\\\\])${escaped}(?:$|[\\s"',:;\\)\\]])`).test(epCorpus)) {
      return true;
    }
  }
  return false;
}

function extractEditedSourceFileAnchors(events: readonly CanonicalEvent[]): string[] {
  const seen = new Set<string>();
  const pathRe = /(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/gi;
  for (const ev of events) {
    if (ev.type !== "AgentAction" || ev.actionCategory !== "file_write") continue;
    const params = ev.paramsRedacted as Record<string, unknown>;
    const rawCandidates: string[] = [];
    for (const key of ["path", "file_path", "filePath", "target_file", "target"]) {
      const val = params[key];
      if (typeof val === "string" && val.trim().length > 0) {
        rawCandidates.push(val);
      }
    }
    const serialized = JSON.stringify(params);
    for (const m of serialized.match(pathRe) ?? []) {
      rawCandidates.push(m);
    }
    for (const raw of rawCandidates) {
      const normalized = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const lower = normalized.toLowerCase();
      if (
        lower.includes("/tests/") ||
        lower.includes("/testing/") ||
        lower.startsWith("tests/") ||
        lower.startsWith("testing/")
      ) {
        continue;
      }
      const parts = lower.split("/").filter(Boolean);
      const base = parts[parts.length - 1] ?? lower;
      if (base.length < 4 || /^test_/.test(base) || /\.(?:test|spec)\.[a-z]+$/.test(base)) {
        continue;
      }
      seen.add(base);
    }
  }
  return [...seen];
}

const REUSABLE_SUBSYSTEM_DIRS = new Set([
  "handlers",
  "exporters",
  "importers",
  "routes",
  "controllers",
  "migrations",
  "validators",
  "serializers",
  "middleware",
  "services",
  "adapters"
]);

function extractEpisodeFilePaths(events: readonly CanonicalEvent[]): string[] {
  const seen = new Set<string>();
  const pathRe = /(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/gi;
  for (const ev of events) {
    if (ev.type !== "AgentAction") continue;
    if (ev.actionCategory !== "file_write" && ev.actionCategory !== "file_read") continue;
    const params = ev.paramsRedacted as Record<string, unknown>;
    const rawCandidates: string[] = [];
    for (const key of ["path", "file_path", "filePath", "target_file", "target"]) {
      const val = params[key];
      if (typeof val === "string" && val.trim().length > 0) {
        rawCandidates.push(val);
      }
    }
    const serialized = JSON.stringify(params);
    for (const m of serialized.match(pathRe) ?? []) {
      rawCandidates.push(m);
    }
    for (const raw of rawCandidates) {
      const norm = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "").toLowerCase();
      if (
        norm.includes("/tests/") ||
        norm.includes("/testing/") ||
        norm.startsWith("tests/") ||
        norm.startsWith("testing/")
      ) {
        continue;
      }
      const base = norm.split("/").pop() ?? norm;
      if (base.length < 4 || /^test_/.test(base) || /\.(?:test|spec)\.[a-z]+$/.test(base)) {
        continue;
      }
      seen.add(norm);
    }
  }
  return [...seen];
}

function computeWorkflowFingerprint(
  events: readonly CanonicalEvent[],
  editedSourceFiles: readonly string[]
): string {
  const cats: string[] = [];
  const cmdTokens = new Set<string>();
  const dirTokens = new Set<string>();

  for (const ev of events) {
    if (ev.type !== "AgentAction") continue;
    if (cats.length === 0 || cats[cats.length - 1] !== ev.actionCategory) {
      if (cats.length < 6) cats.push(ev.actionCategory);
    }
    if (ev.actionCategory === "shell") {
      const norm = ev.canonicalAction.toLowerCase();
      cmdTokens.add(norm);
      const rawCmd =
        typeof ev.paramsRedacted["command"] === "string" ? ev.paramsRedacted["command"] : "";
      const npmRun = /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?([a-z0-9_.:-]+)/i.exec(rawCmd);
      if (npmRun?.[1]) cmdTokens.add(`script:${npmRun[1].toLowerCase()}`);
    } else if (ev.actionCategory === "file_write") {
      const params = ev.paramsRedacted as Record<string, unknown>;
      const rawPath = String(
        params["path"] ?? params["file_path"] ?? params["filePath"] ?? params["target_file"] ?? ""
      ).replace(/\\/g, "/");
      for (const seg of rawPath.toLowerCase().split("/")) {
        if (REUSABLE_SUBSYSTEM_DIRS.has(seg)) {
          dirTokens.add(seg);
        }
      }
    }
  }

  const targetAnchor =
    dirTokens.size > 0
      ? [...dirTokens].sort().join(",")
      : editedSourceFiles.length === 1
        ? editedSourceFiles[0]!
        : editedSourceFiles.length > 1
          ? `multi:${[...editedSourceFiles].sort().slice(0, 3).join(",")}`
          : "cmd";

  return `wf:${cats.join(">")}|${[...cmdTokens].sort().slice(0, 4).join(",")}|${targetAnchor}`.slice(
    0,
    160
  );
}

export interface ConsolidationResult {
  readonly episodeId: string;
  readonly projectId: string;
  readonly frictionScore: number;
  readonly reflectionState:
    | "completed"
    | "completed_local_only"
    | "skipped_low_friction"
    | "skipped_budget"
    | "failed";
  readonly finalOutcome: ExternalOutcomeEvent;
  readonly admittedAssetIds: string[];
  readonly evictedAssetIds: string[];
  readonly prunedAssetIds?: string[];
  readonly rejectedReports: AdmissionReport[];
  readonly totalCostUsd: number;
  /** Signals main HTTP thread to invalidate `ProjectHotIndex` for `projectId`. */
  readonly needsProjectInvalidation: boolean;
}

export interface ConsolidationRunnerOptions {
  store: RsionStore;
  router: CloudRouter;
  config: RsionConfig;
  verifierRegistry?: VerifierRegistry;
  verifierContext?: Partial<VerifierContext>;
  /** Set false in tests that want to inspect SQLite without writing `~/.rsion/` mirror files. */
  syncMirror?: boolean;
}

const SKILL_DEDUP_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "then",
  "when",
  "are",
  "all",
  "new",
  "use",
  "run",
  "workflow",
  "skill"
]);

const GENERIC_NICHE_BUCKETS = new Set([
  "skill:build_test",
  "skill:build-test",
  "skill:shell",
  "skill:general",
  "skill:workflow",
  "skill:cli",
  "skill:default",
  "skill:other"
]);

const KNOWN_SUBSYSTEM_TOKENS = new Set([
  "handler",
  "handlers",
  "exporter",
  "exporters",
  "importer",
  "importers",
  "diagnostic",
  "diagnostics",
  "migration",
  "migrations",
  "webhook",
  "webhooks",
  "scheduler",
  "compaction",
  "auth",
  "billing",
  "checkout",
  "telemetry",
  "observability",
  "ingestion",
  "manifest",
  "plugin",
  "plugins",
  "worker",
  "workers",
  "adapter",
  "adapters",
  "retriever",
  "plasticity",
  "route",
  "routes",
  "controller",
  "controllers",
  "middleware",
  "serializer",
  "serializers",
  "validator",
  "validators"
]);

function normalizeSubsystemToken(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (lower.endsWith("ies") && lower.length > 4) {
    return `${lower.slice(0, -3)}y`;
  }
  if (lower.endsWith("s") && lower.length > 4 && !lower.endsWith("ss")) {
    return lower.slice(0, -1);
  }
  return lower;
}

function extractSubsystemAnchors(asset: DualLayerAsset): Set<string> {
  const anchors = new Set<string>();
  const texts: string[] = [asset.slug];
  if (asset.portableCore.kind === "procedural_skill") {
    texts.push(
      asset.portableCore.name,
      asset.portableCore.description,
      ...asset.portableCore.whenToUse,
      ...asset.portableCore.steps.flatMap((s) => [s.title, s.instruction, ...s.matchHints])
    );
  }

  for (const text of texts) {
    // 1. Directory/path anchors like `src/handlers`, `src/exporters/csv.mjs`, `packages/core`
    for (const m of text.matchAll(/(?:^|[\s`"'(])([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)/gi)) {
      const full = m[1]!.toLowerCase().replace(/^\/+|\/+$/g, "");
      const parts = full.split("/").filter(Boolean);
      // Drop leaf filename if it has an extension
      const dirParts =
        parts.length >= 2 && /\.[a-z0-9]{1,6}$/i.test(parts[parts.length - 1]!)
          ? parts.slice(0, -1)
          : parts;
      if (dirParts.length >= 2) {
        anchors.add(`path:${dirParts.slice(0, 2).join("/")}`);
        const leaf = dirParts[dirParts.length - 1]!;
        if (leaf !== "src" && leaf !== "lib" && leaf !== "app" && leaf !== "dist") {
          anchors.add(`sub:${normalizeSubsystemToken(leaf)}`);
        }
      } else if (dirParts.length === 1 && dirParts[0] !== "src" && dirParts[0] !== "dist") {
        anchors.add(`sub:${normalizeSubsystemToken(dirParts[0]!)}`);
      }
    }

    // 2. Explicit known subsystem keywords
    const words = text.toLowerCase().match(/[a-z0-9_]+/g);
    if (words) {
      for (const w of words) {
        if (KNOWN_SUBSYSTEM_TOKENS.has(w)) {
          anchors.add(`sub:${normalizeSubsystemToken(w)}`);
        }
      }
    }
  }

  // 3. Specific non-generic nicheBucket tag
  const nicheLower = asset.nicheBucket.toLowerCase();
  if (nicheLower.startsWith("skill:") && !GENERIC_NICHE_BUCKETS.has(nicheLower)) {
    const tag = nicheLower.slice("skill:".length);
    if (tag.length >= 3) {
      anchors.add(`niche:${normalizeSubsystemToken(tag)}`);
    }
  }

  return anchors;
}

function hasSubsystemConflict(candAnchors: Set<string>, existAnchors: Set<string>): boolean {
  if (candAnchors.size === 0 || existAnchors.size === 0) return false;
  for (const a of candAnchors) {
    if (existAnchors.has(a)) return false;
  }
  return true;
}

function extractSkillKeywords(asset: DualLayerAsset): Set<string> {
  const tokens = new Set<string>();
  const addText = (text: string | undefined) => {
    if (!text) return;
    const matches = text.toLowerCase().match(/[a-z0-9]+/g);
    if (!matches) return;
    for (const w of matches) {
      if (w.length >= 3 && !SKILL_DEDUP_STOPWORDS.has(w)) {
        tokens.add(w);
      }
    }
  };
  addText(asset.slug);
  if (asset.portableCore.kind === "procedural_skill") {
    addText(asset.portableCore.name);
    addText(asset.portableCore.description);
    for (const u of asset.portableCore.whenToUse) addText(u);
    for (const s of asset.portableCore.steps) addText(s.title);
  }
  return tokens;
}

function findSemanticallySimilarSkill(
  candidate: DualLayerAsset,
  existingSkills: readonly DualLayerAsset[]
): DualLayerAsset | undefined {
  if (candidate.portableCore.kind !== "procedural_skill") return undefined;
  const candTokens = extractSkillKeywords(candidate);
  if (candTokens.size === 0) return undefined;
  const candAnchors = extractSubsystemAnchors(candidate);

  let bestMatch: DualLayerAsset | undefined;
  let bestScore = 0;

  for (const existing of existingSkills) {
    if (
      existing.status === "archived" ||
      existing.assetType !== "procedural_skill" ||
      existing.policyKey.authContext !== candidate.policyKey.authContext ||
      existing.policyKey.sensitivityTier !== candidate.policyKey.sensitivityTier
    ) {
      continue;
    }

    const existAnchors = extractSubsystemAnchors(existing);
    if (hasSubsystemConflict(candAnchors, existAnchors)) {
      continue;
    }

    const existTokens = extractSkillKeywords(existing);
    if (existTokens.size === 0) continue;

    let intersection = 0;
    for (const t of candTokens) {
      if (existTokens.has(t)) intersection++;
    }
    if (intersection === 0) continue;

    const union = candTokens.size + existTokens.size - intersection;
    const jaccard = union > 0 ? intersection / union : 0;
    const overlap = intersection / Math.min(candTokens.size, existTokens.size);
    if (jaccard >= 0.45 || (overlap >= 0.65 && intersection >= 5)) {
      const score = Math.max(jaccard, overlap * 0.9);
      if (score > bestScore) {
        bestScore = score;
        bestMatch = existing;
      }
    }
  }
  return bestMatch;
}

const BASELINE_SUBSYSTEM_RULES: readonly {
  bucket: "handlers" | "exporters" | "diagnostics";
  pattern: RegExp;
}[] = [
  { bucket: "handlers", pattern: /(?:^|[^a-z])handlers?(?:[^a-z]|$)/i },
  { bucket: "exporters", pattern: /(?:^|[^a-z])exporters?(?:[^a-z]|$)/i },
  { bucket: "diagnostics", pattern: /(?:^|[^a-z])(?:diagnostics?|diagnose|diagnosing|diag)(?:[^a-z]|$)/i }
];

function deriveCodeCliSubBucket(events: readonly CanonicalEvent[]): string {
  const weights: Record<"handlers" | "exporters" | "diagnostics", number> = {
    handlers: 0,
    exporters: 0,
    diagnostics: 0
  };
  for (const ev of events) {
    let text = "";
    let weight = 0;
    if (ev.type === "UserIntentOrSteering") {
      text = ev.textRedacted;
      weight = 3;
    } else if (ev.type === "AgentAction") {
      text = `${ev.canonicalAction} ${JSON.stringify(ev.paramsRedacted)}`;
      weight =
        ev.actionCategory === "file_write" || ev.actionCategory === "file_read" ? 3 : 2;
    } else {
      continue;
    }
    for (const rule of BASELINE_SUBSYSTEM_RULES) {
      if (rule.pattern.test(text)) {
        weights[rule.bucket] += weight;
      }
    }
  }
  let bestSub: "handlers" | "exporters" | "diagnostics" | "general" = "general";
  let bestScore = 0;
  for (const rule of BASELINE_SUBSYSTEM_RULES) {
    const score = weights[rule.bucket];
    if (score > bestScore) {
      bestScore = score;
      bestSub = rule.bucket;
    }
  }
  return `code_cli:${bestSub}`;
}

export function deriveEpisodeBaselineBucket(events: readonly CanonicalEvent[]): string {
  const counts = new Map<string, number>();
  for (const ev of events) {
    if (ev.type !== "AgentAction") continue;
    let bucket = "general";
    if (
      ev.actionCategory === "shell" ||
      ev.actionCategory === "file_write" ||
      ev.actionCategory === "file_read"
    ) {
      bucket = "code_cli";
    } else if (
      ev.actionCategory === "http_api" ||
      ev.actionCategory === "sql" ||
      ev.actionCategory === "mcp_tool"
    ) {
      bucket = "api_sql";
    } else if (ev.actionCategory === "browser_gui") {
      bucket = "browser_gui";
    }
    counts.set(bucket, (counts.get(bucket) ?? 0) + (ev.actionCategory === "file_read" ? 1 : 2));
  }
  let bestBucket = "general";
  let bestWeight = 0;
  for (const [bucket, weight] of counts.entries()) {
    if (weight > bestWeight) {
      bestWeight = weight;
      bestBucket = bucket;
    }
  }
  return bestBucket === "code_cli" ? deriveCodeCliSubBucket(events) : bestBucket;
}

function summarizeEpisodeUsage(
  events: readonly CanonicalEvent[],
  persistedRawTokens: number
): { toolCalls: number; episodeRawTokens: number } {
  let toolCalls = 0;
  let eventRawTokens = 0;
  for (const ev of events) {
    if (ev.type === "AgentAction") {
      toolCalls++;
    } else if (ev.type === "EnvironmentObservation") {
      eventRawTokens += ev.rawTokenCount;
    }
  }
  return {
    toolCalls,
    episodeRawTokens: Math.max(persistedRawTokens, eventRawTokens)
  };
}

/**
 * Worker-thread-friendly async sleep consolidation orchestrator (TECH_SPEC §9 & §10.3):
 * - All Verifier, CloudRouter HTTP, and `~/.rsion/` mirror file I/O execute strictly OUTSIDE SQLite transactions.
 * - Each database mutation commits in a short `<25ms` `BEGIN IMMEDIATE` chunk via `RsionStore`.
 * - Respects Tier 0 $0 skip, `allowCloudForRestricted: false`, USD circuit breaker, and all 5 PRD Admission Gates.
 */
export class ConsolidationRunner {
  private readonly store: RsionStore;
  private readonly router: CloudRouter;
  private readonly config: RsionConfig;
  private readonly verifierRegistry: VerifierRegistry;
  private readonly verifierContext: Partial<VerifierContext>;
  private readonly syncMirror: boolean;
  private readonly seededGitCochangeProjects = new Set<string>();

  constructor(options: ConsolidationRunnerOptions) {
    this.store = options.store;
    this.router = options.router;
    this.config = options.config;
    this.verifierRegistry = options.verifierRegistry ?? createDefaultVerifierRegistry();
    this.verifierContext = options.verifierContext ?? {};
    this.syncMirror = options.syncMirror ?? true;
  }

  async consolidateEpisode(episodeId: string): Promise<ConsolidationResult> {
    const episode = this.store.getEpisode(episodeId);
    if (!episode) {
      throw new Error(`Episode not found for consolidation: ${episodeId}`);
    }
    const project = this.store.getProject(episode.projectId);
    const events = this.store.getEpisodeEvents(episodeId);
    const driftAnchors: Record<string, string> = { ...(project?.driftAnchors ?? {}) };
    if (episode.backboneModel) {
      driftAnchors["model:backbone"] = episode.backboneModel;
    } else {
      delete driftAnchors["model:backbone"];
    }

    let driftMutated = false;
    const hasEnvAnchors = Object.keys(driftAnchors).some((k) => !k.startsWith("model:"));
    if (hasEnvAnchors) {
      const driftSweep = checkAndMarkDrift(this.store, episode.projectId, driftAnchors);
      if (driftSweep.markedSuspectIds.length > 0) {
        driftMutated = true;
      }
    }

    const bundle: EpisodeBundle = {
      episodeId: episode.episodeId,
      projectId: episode.projectId,
      sessionId: episode.sessionId,
      hostId: episode.hostId,
      scope: {
        projectId: episode.projectId,
        resolverType:
          (project?.resolverType as EpisodeBundle["scope"]["resolverType"]) ?? "session_cluster",
        workspaceRoot: project?.workspaceRoot,
        subScope: project?.subScope,
        driftAnchors
      },
      policyKey: episode.policyKey,
      events
    };

    // 1. Run pluggable external verifiers OUTSIDE any SQLite transaction
    this.store.setEpisodeReflectionState(episodeId, "verifying");
    const preAnalysis = analyzeEpisodeFriction(events, []);
    bundle.frictionScore = preAnalysis.score;

    const verifyRes = await this.verifierRegistry.verifyEpisode(bundle, {
      workspaceRoot: project?.workspaceRoot,
      cloudRouter: this.router,
      allowCloudForRestricted: this.config.reflection.allowCloudForRestricted,
      ...this.verifierContext
    });

    const existingOutcomes = this.store.getExternalOutcomes(episodeId);
    const allOutcomes: ExternalOutcomeEvent[] = [...existingOutcomes];
    for (const out of verifyRes.outcomes) {
      this.store.recordExternalOutcome(episode.projectId, episodeId, out, {
        updateEpisode: false
      });
      allOutcomes.push(out);
    }
    if (verifyRes.outcomes.length === 0) {
      this.store.recordExternalOutcome(episode.projectId, episodeId, verifyRes.finalOutcome, {
        updateEpisode: false
      });
      allOutcomes.push(verifyRes.finalOutcome);
    }
    this.store.setEpisodeOutcome(
      episodeId,
      verifyRes.finalOutcome.outcome,
      verifyRes.finalOutcome.confidence
    );

    // Collect episode usage & read moving baseline BEFORE updating it
    const { toolCalls, episodeRawTokens } = summarizeEpisodeUsage(events, episode.rawTokens);
    const baselineNicheBucket = deriveEpisodeBaselineBucket(events);
    const baseline = this.store.getProjectBaseline(episode.projectId, baselineNicheBucket);
    const updateBaselineIfSubstantive = (): void => {
      if (toolCalls > 0 || verifyRes.finalOutcome.outcome !== "inconclusive") {
        const failed =
          verifyRes.finalOutcome.outcome === "verified_fail" ||
          verifyRes.finalOutcome.outcome === "reverted";
        this.store.updateProjectBaseline({
          projectId: episode.projectId,
          nicheBucket: baselineNicheBucket,
          toolCalls,
          rawTokens: episodeRawTokens,
          failed
        });
      }
    };

    // Collect latest live skill step coverage per asset for folding + redundant-distillation check
    const latestCoverageByAsset = new Map<string, CoverageStepRecord[]>();
    const telemetryLayersByAsset = new Map<string, Set<"L0" | "L1" | "L2">>();
    for (const ev of events) {
      if (ev.type === "InterventionTelemetry") {
        const layers = telemetryLayersByAsset.get(ev.assetId) ?? new Set();
        layers.add(ev.layer);
        telemetryLayersByAsset.set(ev.assetId, layers);
        if (ev.coverageSteps && ev.coverageSteps.length > 0) {
          latestCoverageByAsset.set(ev.assetId, [...ev.coverageSteps]);
        }
      }
    }

    // 1b. RoVeRSI online rolling outcome feedback + Real Observable ROI & Negative-Transfer tracking
    let roversiMutated = driftMutated;
    let hasOverlappingTouchedAsset = false;
    let hasActiveL1OrL2Intervention = false;
    const touchedAssets = new Set<string>(telemetryLayersByAsset.keys());
    const allEpisodeInterventions = this.store.listEpisodeInterventions(episodeId);
    const appliedObsFilterCount = allEpisodeInterventions.filter(
      (r) => r.directiveKind === "ObservationTransform" && r.tokensSaved >= 100
    ).length;

    if (
      verifyRes.finalOutcome.outcome === "verified_pass" ||
      verifyRes.finalOutcome.outcome === "verified_fail" ||
      verifyRes.finalOutcome.outcome === "reverted"
    ) {
      const succeeded = verifyRes.finalOutcome.outcome === "verified_pass";
      const interventionsByAsset = new Map<string, typeof allEpisodeInterventions>();

      for (const rec of allEpisodeInterventions) {
        touchedAssets.add(rec.assetId);
        const list = interventionsByAsset.get(rec.assetId) ?? [];
        list.push(rec);
        interventionsByAsset.set(rec.assetId, list);
      }

      const isBaselineRegression =
        succeeded &&
        Boolean(baseline && baseline.sampleCount >= 3) &&
        episodeRawTokens > baseline!.avgRawTokens * 2.0 &&
        toolCalls >= baseline!.avgToolCalls + 5;

      for (const assetId of touchedAssets) {
        const touchedAsset = this.store.getAsset(assetId);
        const isProtectedUserPref =
          succeeded &&
          touchedAsset?.portableCore.kind === "playbook_delta" &&
          touchedAsset.portableCore.entryKind === "user_preference";

        const cov = latestCoverageByAsset.get(assetId);
        if (cov && cov.length > 0) {
          this.store.recordSkillCoverageRun(assetId, cov);
          roversiMutated = true;
        }

        const recs = interventionsByAsset.get(assetId) ?? [];
        const layers = telemetryLayersByAsset.get(assetId);

        let obsTransformSaved = 0;
        let hasObsTransform = false;
        let hasL2RescueOrGuard = false;
        let hasL0L1 = false;

        for (const r of recs) {
          if (r.directiveKind === "ObservationTransform") {
            hasObsTransform = true;
            obsTransformSaved += Math.max(0, r.tokensSaved);
          } else if (
            r.layer === "L2" &&
            (r.directiveKind === "PostFailureRescue" || r.directiveKind === "PreActionGuard")
          ) {
            hasL2RescueOrGuard = true;
          } else if (
            r.layer === "L0" ||
            r.layer === "L1" ||
            r.directiveKind === "SkillDispatch" ||
            r.directiveKind === "WarmStartPacket"
          ) {
            hasL0L1 = true;
          }
        }

        if (recs.length === 0 && layers) {
          if (layers.has("L2")) hasL2RescueOrGuard = true;
          if (layers.has("L0") || layers.has("L1")) hasL0L1 = true;
        }

        const isPureValidObsFilter =
          hasObsTransform && !hasL0L1 && !hasL2RescueOrGuard && obsTransformSaved >= 100 && succeeded;
        const isL0Only =
          recs.length > 0
            ? recs.every((r) => r.layer === "L0")
            : Boolean(layers && layers.has("L0") && !layers.has("L1") && !layers.has("L2"));

        const isUnrelatedL0Playbook =
          isL0Only &&
          touchedAsset?.portableCore.kind === "playbook_delta" &&
          !hasPlaybookEpisodeOverlap(touchedAsset, events);

        if (!isUnrelatedL0Playbook) {
          hasOverlappingTouchedAsset = true;
        }
        if (hasObsTransform || hasL2RescueOrGuard || !isL0Only) {
          hasActiveL1OrL2Intervention = true;
        }

        // Do not blame unrelated passively-injected L0 playbooks when another subsystem fails
        if (!succeeded && isUnrelatedL0Playbook) {
          continue;
        }

        const isNegativeTransfer =
          !succeeded ||
          (!isPureValidObsFilter &&
            !isProtectedUserPref &&
            !isUnrelatedL0Playbook &&
            isBaselineRegression);

        const l2Saved = !isNegativeTransfer && hasL2RescueOrGuard && succeeded ? 350 : 0;
        const l01Residual =
          !isNegativeTransfer && hasL0L1 && succeeded && baseline && baseline.sampleCount >= 1
            ? Math.max(0, Math.round(baseline.avgRawTokens - episodeRawTokens))
            : 0;
        const tokensSaved = obsTransformSaved + l2Saved + l01Residual;
        const outcomeDelta = isNegativeTransfer ? -1 : 1;

        const tr = recordOutcomeAndTransition(this.store, assetId, {
          succeeded,
          tokensSaved,
          currentDriftAnchors: driftAnchors
        });
        this.store.creditInterventionOutcome(episodeId, assetId, {
          tokensSaved,
          outcomeDelta
        });
        if (isNegativeTransfer) {
          this.store.recordAssetNegativeTransfer(assetId);
          roversiMutated = true;
        }
        if (tr?.transitioned) roversiMutated = true;
      }
    }

    // 2. Tier 0 ($0) deterministic friction gate + Warm Steady-State Cooldown
    const analysis = analyzeEpisodeFriction(events, allOutcomes);
    const activeAnalyzerPolicy = this.store.getActiveMetaPolicy("analyzer");
    const policyTier1 =
      typeof activeAnalyzerPolicy?.config["frictionThresholdTier1"] === "number"
        ? Math.max(5, Math.min(80, Number(activeAnalyzerPolicy.config["frictionThresholdTier1"])))
        : undefined;
    const effectiveTier1 = Math.min(
      this.config.reflection.frictionThresholdTier1,
      policyTier1 ?? this.config.reflection.frictionThresholdTier1
    );
    const tierDecision = selectReflectionTier(analysis, {
      tier1: effectiveTier1,
      tier2: this.config.reflection.frictionThresholdTier2
    });
    const editedSourceFiles = extractEditedSourceFileAnchors(events);
    const workflowOccurrences = analysis.isMultiStepVerified
      ? this.store.recordWorkflowFingerprint(
          episode.projectId,
          computeWorkflowFingerprint(events, editedSourceFiles),
          episodeId
        )
      : 0;
    const hasUncoveredNoisyOutput =
      analysis.hasOversizedNoisyOutput && analysis.noisyObservations.length > appliedObsFilterCount;
    const mockProvider = this.router.getMockProvider();
    const useLegacyDistillers =
      mockProvider.hasForcedOutput("distill_gene") ||
      mockProvider.hasForcedOutput("curate_playbook") ||
      mockProvider.hasForcedOutput("synthesize_filter");

    // Seed git commit file co-changes once per git repo project & record current passing co-edits
    if (project?.resolverType === "git_repo" && project.workspaceRoot && !this.seededGitCochangeProjects.has(episode.projectId)) {
      this.seededGitCochangeProjects.add(episode.projectId);
      try {
        const gitLog = execFileSync(
          "git",
          ["log", "--name-only", "-n", "60", "--pretty=format:__COMMIT__"],
          {
            cwd: project.workspaceRoot,
            encoding: "utf8",
            timeout: 2000,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"]
          }
        );
        let batch: string[] = [];
        const flushBatch = () => {
          const codeFiles = batch.filter(
            (f) =>
              /\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)$/i.test(f) &&
              !/tests?\/|testing\/|^test_|\.(?:test|spec)\./i.test(f)
          );
          if (codeFiles.length >= 2) {
            this.store.recordFileCochanges(episode.projectId, codeFiles, 1);
          }
          batch = [];
        };
        for (const rawLine of gitLog.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line === "__COMMIT__") flushBatch();
          else if (line.length > 0) batch.push(line);
        }
        flushBatch();
      } catch {
        // Non-git or unavailable workspace; skip historical git seed safely
      }
    }
    if (verifyRes.finalOutcome.outcome === "verified_pass") {
      const episodeFiles = extractEpisodeFilePaths(events);
      if (episodeFiles.length >= 2) {
        this.store.recordFileCochanges(episode.projectId, episodeFiles, 2);
      }
    }

    const maybeRunMetaRsi = (): void => {
      const everyN = this.config.reflection.metaRsiEveryNEpisodes;
      if (everyN <= 0) return;
      const completedCount = this.store.countCompletedEpisodes(episode.projectId);
      if (completedCount > 0 && completedCount % everyN === 0) {
        const sweep = runLocalMetaRsiSweep(this.store, episode.projectId);
        if (sweep.some((r) => r.promoted && r.component === "retriever")) {
          roversiMutated = true;
        }
      }
    };

    let warmSteadyStateCoveredSkip = false;
    if (
      tierDecision !== "skip" &&
      !useLegacyDistillers &&
      verifyRes.finalOutcome.outcome === "verified_pass" &&
      !analysis.hasErrorRecovery &&
      !analysis.hasUserCorrection &&
      !analysis.hasSkillCoverageFailure &&
      !hasUncoveredNoisyOutput &&
      hasOverlappingTouchedAsset
    ) {
      const projectAssets = this.store.listAssets({
        projectId: episode.projectId,
        includeMuted: false,
        limit: 200
      });
      const hasUsableAsset = projectAssets.some(
        (a) => a.status === "active" || a.status === "proven" || a.status === "scripted_tool"
      );
      const hasSuspectAsset = projectAssets.some((a) => a.status === "suspect");
      const hasUncoveredEditedSourceFile =
        editedSourceFiles.length > 0 &&
        !hasActiveL1OrL2Intervention &&
        editedSourceFiles.some(
          (anchor) =>
            !projectAssets.some((a) => {
              if (a.status !== "active" && a.status !== "proven" && a.status !== "scripted_tool") {
                return false;
              }
              const blob =
                a.portableCore.kind === "playbook_delta"
                  ? `${a.slug} ${a.portableCore.statement}`.toLowerCase()
                  : a.portableCore.kind === "procedural_skill"
                    ? `${a.slug} ${a.portableCore.name} ${a.portableCore.description} ${a.portableCore.steps.map((s) => s.instruction).join(" ")}`.toLowerCase()
                    : "";
              return blob.includes(anchor);
            })
        );
      if (hasUsableAsset && !hasSuspectAsset && !hasUncoveredEditedSourceFile) {
        warmSteadyStateCoveredSkip = true;
      }
    }

    if (tierDecision === "skip" || warmSteadyStateCoveredSkip) {
      updateBaselineIfSubstantive();
      this.store.closeEpisode(episodeId, {
        frictionScore: analysis.score,
        reflectionState: "skipped_low_friction"
      });
      maybeRunMetaRsi();
      if (roversiMutated && this.syncMirror) {
        this.store.syncMirrorForProject(episode.projectId);
      }
      return {
        episodeId,
        projectId: episode.projectId,
        frictionScore: analysis.score,
        reflectionState: "skipped_low_friction",
        finalOutcome: verifyRes.finalOutcome,
        admittedAssetIds: [],
        evictedAssetIds: [],
        rejectedReports: [],
        totalCostUsd: 0,
        needsProjectInvalidation: roversiMutated
      };
    }

    // 3. EvoPrivacy Restricted-Data Cloud Opt-In Guard (TECH_SPEC §9.1)
    if (
      !isCloudReflectionAllowed(
        episode.policyKey,
        this.config.reflection.allowCloudForRestricted
      )
    ) {
      updateBaselineIfSubstantive();
      this.store.closeEpisode(episodeId, {
        frictionScore: analysis.score,
        reflectionState: "completed_local_only"
      });
      maybeRunMetaRsi();
      if (roversiMutated && this.syncMirror) {
        this.store.syncMirrorForProject(episode.projectId);
      }
      return {
        episodeId,
        projectId: episode.projectId,
        frictionScore: analysis.score,
        reflectionState: "completed_local_only",
        finalOutcome: verifyRes.finalOutcome,
        admittedAssetIds: [],
        evictedAssetIds: [],
        rejectedReports: [],
        totalCostUsd: 0,
        needsProjectInvalidation: roversiMutated
      };
    }

    // 4. Cloud Reflection (Two-Stage Single-Pass Planner by default + legacy forceOutput shim)
    this.store.setEpisodeReflectionState(episodeId, "reflecting");
    const candidates: DualLayerAsset[] = [];
    const overlayUpdates: HostOverlayUpdate[] = [];
    let totalCostUsd = 0;
    let hitBudgetCap = false;
    const admittedAssetIds: string[] = [];
    const evictedAssetIds: string[] = [];
    const rejectedReports: AdmissionReport[] = [];

    const existingPlaybooks = this.store
      .listAssets({ projectId: episode.projectId, assetType: "playbook_delta", limit: 100 })
      .filter((a) => a.status !== "archived" && a.portableCore.kind === "playbook_delta")
      .map((a) => (a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : ""));

    const existingSkills = this.store
      .listAssets({ projectId: episode.projectId, assetType: "procedural_skill", limit: 100 })
      .filter((a) => a.status !== "archived" && a.portableCore.kind === "procedural_skill");

    const hasCleanFollowedSkill = [...latestCoverageByAsset.entries()].some(([assetId, steps]) => {
      if (steps.length === 0) return false;
      const hasFailed = steps.some((s) => s.state === "failed");
      const followed = steps.filter((s) => s.state === "followed").length;
      return (
        !hasFailed &&
        followed / steps.length >= 0.75 &&
        existingSkills.some((s) => s.assetId === assetId)
      );
    });
    const shouldSkipRedundantSkill =
      hasCleanFollowedSkill &&
      !analysis.hasErrorRecovery &&
      !analysis.hasUserCorrection &&
      !analysis.hasSkillCoverageFailure;

    const distinctActionCategories = new Set(
      events
        .filter((e): e is Extract<CanonicalEvent, { type: "AgentAction" }> => e.type === "AgentAction")
        .map((e) => e.actionCategory)
    );
    const hasHighFrictionSkillSignal =
      analysis.score >= this.config.reflection.frictionThresholdTier2 ||
      analysis.hasErrorRecovery ||
      analysis.hasUserCorrection ||
      analysis.hasSkillCoverageFailure;
    const hasMultiCategoryWorkflow = distinctActionCategories.size >= 2;
    const hasActiveProjectSkill = existingSkills.some(
      (s) => s.status === "active" || s.status === "proven" || s.status === "scripted_tool"
    );
    const distinctShellCanonicalActions = new Set(
      events
        .filter(
          (e): e is Extract<CanonicalEvent, { type: "AgentAction" }> =>
            e.type === "AgentAction" && e.actionCategory === "shell"
        )
        .map((e) => e.canonicalAction)
    );
    const minSkillOccurrences = this.config.reflection.skillDistillMinOccurrences;
    const isSingleFileBugfixOnly =
      editedSourceFiles.length === 1 &&
      !analysis.hasUserCorrection &&
      !analysis.hasOversizedNoisyOutput &&
      distinctShellCanonicalActions.size <= 1;
    const meetsOccurrenceOrExplicitSignal =
      workflowOccurrences >= minSkillOccurrences ||
      ((analysis.hasErrorRecovery || analysis.hasUserCorrection) && !isSingleFileBugfixOnly) ||
      mockProvider.hasForcedOutput("distill_skill");
    const shouldRunSkillDistill =
      tierDecision === "tier2" &&
      analysis.isMultiStepVerified &&
      !shouldSkipRedundantSkill &&
      meetsOccurrenceOrExplicitSignal &&
      (hasHighFrictionSkillSignal ||
        (hasMultiCategoryWorkflow && (!hasActiveProjectSkill || touchedAssets.size === 0)));

    const skillDistillTier: "tier1" | "tier2" =
      editedSourceFiles.length >= 2 && analysis.hasErrorRecovery
        ? "tier2"
        : this.config.reflection.skillDistillTier;

    const runPinPatchForFailingSkills = async (targetSlugs?: readonly string[]): Promise<void> => {
      const targetIds = new Set<string>(analysis.failingSkillAssetIds);
      if (targetIds.size === 0 && targetSlugs) {
        for (const slug of targetSlugs) {
          if (!slug) continue;
          const bySlug = this.store.getAssetBySlug(episode.projectId, slug, "procedural_skill");
          if (bySlug) targetIds.add(bySlug.assetId);
        }
      }
      const nowMs = Date.now();
      for (const skillId of targetIds) {
        if (hitBudgetCap) break;
        const covSteps: CoverageStepRecord[] = [];
        for (const ev of events) {
          if (ev.type === "InterventionTelemetry" && ev.assetId === skillId && ev.coverageSteps) {
            covSteps.push(...ev.coverageSteps);
          }
        }
        const existingSkill = this.store.getAsset(skillId);
        const hasExplicitFailedStep = covSteps.some((c) => c.state === "failed");
        if (existingSkill && !mockProvider.hasForcedOutput("pin_patch") && !hasExplicitFailedStep) {
          const lastPatchAt = this.store
            .getRevisions(skillId)
            .filter((r) => r.changeReason.startsWith("pin_patch:"))
            .reduce((max, r) => Math.max(max, r.createdAt), 0);
          if (
            existingSkill.failCount < this.config.reflection.pinPatchMinFailures ||
            (lastPatchAt > 0 && nowMs - lastPatchAt < this.config.reflection.pinPatchCooldownMs)
          ) {
            continue;
          }
        }
        const patchRes = await patchSkillFromCoverage({
          store: this.store,
          router: this.router,
          skillAssetId: skillId,
          episode: bundle,
          outcomes: allOutcomes,
          episodeCoverage: covSteps,
          driftAnchors,
          maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
          maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche,
          tier: this.config.reflection.pinPatchTier
        });
        totalCostUsd += patchRes.costUsd;
        if (patchRes.budgetExceeded) {
          hitBudgetCap = true;
          break;
        }
        if (patchRes.patched && patchRes.asset) {
          admittedAssetIds.push(patchRes.asset.assetId);
        } else if (patchRes.admissionReport && !patchRes.admissionReport.admitted) {
          rejectedReports.push(patchRes.admissionReport);
        }
      }
    };

    if (useLegacyDistillers) {
      if (analysis.hasSkillCoverageFailure) {
        await runPinPatchForFailingSkills();
      }
      if (!hitBudgetCap && analysis.hasErrorRecovery) {
        const geneRes = await distillStrategyGene({
          router: this.router,
          episode: bundle,
          analysis,
          outcomes: allOutcomes,
          policyKey: episode.policyKey,
          driftAnchors
        });
        totalCostUsd += geneRes.costUsd;
        if (geneRes.budgetExceeded) hitBudgetCap = true;
        else {
          candidates.push(...geneRes.candidates);
          if (geneRes.hostOverlayUpdates) overlayUpdates.push(...geneRes.hostOverlayUpdates);
        }
      }
      const hasPortableErrorRecovery = analysis.recoveryChains.some(
        (c) => c.failureDomain === "portable_core"
      );
      if (!hitBudgetCap && (analysis.hasUserCorrection || hasPortableErrorRecovery)) {
        const pbRes = await curatePlaybookDeltas({
          router: this.router,
          episode: bundle,
          analysis,
          outcomes: allOutcomes,
          policyKey: episode.policyKey,
          driftAnchors,
          existingPlaybookStatements: existingPlaybooks
        });
        totalCostUsd += pbRes.costUsd;
        if (pbRes.budgetExceeded) hitBudgetCap = true;
        else candidates.push(...pbRes.candidates);
      }
      if (!hitBudgetCap && hasUncoveredNoisyOutput) {
        const filterRes = await synthesizeObservationFilter({
          router: this.router,
          episode: bundle,
          analysis,
          outcomes: allOutcomes,
          policyKey: episode.policyKey,
          driftAnchors
        });
        totalCostUsd += filterRes.costUsd;
        if (filterRes.budgetExceeded) hitBudgetCap = true;
        else candidates.push(...filterRes.candidates);
      }
      if (!hitBudgetCap && shouldRunSkillDistill) {
        const skillRes = await distillContrastiveSkill({
          router: this.router,
          episode: bundle,
          analysis,
          outcomes: allOutcomes,
          policyKey: episode.policyKey,
          driftAnchors,
          existingSkills: existingSkills.map((a) => ({
            slug: a.slug,
            name: a.portableCore.kind === "procedural_skill" ? a.portableCore.name : a.slug,
            description:
              a.portableCore.kind === "procedural_skill" ? a.portableCore.description : ""
          })),
          allowedScriptedToolBinaries: this.config.security.allowedScriptedToolBinaries,
          tier: skillDistillTier
        });
        totalCostUsd += skillRes.costUsd;
        if (skillRes.budgetExceeded) hitBudgetCap = true;
        else candidates.push(...skillRes.candidates);
      }
    } else {
      // Unified Two-Stage Reflection:
      // Stage 1: ONE Tier 1 `reflect_plan` call
      const failingSkillSlug = analysis.failingSkillAssetIds[0]
        ? this.store.getAsset(analysis.failingSkillAssetIds[0])?.slug
        : undefined;

      const planRes = await planEpisodeReflection({
        router: this.router,
        episode: bundle,
        analysis,
        outcomes: allOutcomes,
        policyKey: episode.policyKey,
        driftAnchors,
        existingPlaybookStatements: existingPlaybooks,
        existingSkills: existingSkills.map((a) => ({
          slug: a.slug,
          name: a.portableCore.kind === "procedural_skill" ? a.portableCore.name : a.slug,
          description:
            a.portableCore.kind === "procedural_skill" ? a.portableCore.description : ""
        })),
        shouldRunSkillDistill,
        failingSkillSlug,
        hasUncoveredNoisyOutput
      });

      totalCostUsd += planRes.costUsd;
      if (planRes.budgetExceeded) {
        hitBudgetCap = true;
      } else {
        candidates.push(...planRes.candidates);
        overlayUpdates.push(...planRes.hostOverlayUpdates);
      }

      // Stage 2: Invoke Tier 2 (`distill_skill` or `pin_patch`); explicit `create`/`update_existing` skips only when clean followed skill already succeeded
      if (!hitBudgetCap) {
        const shouldRunStage2Skill =
          !shouldSkipRedundantSkill &&
          ((planRes.skillAction === "create" && meetsOccurrenceOrExplicitSignal) ||
            planRes.skillAction === "update_existing");
        if (shouldRunStage2Skill) {
          const skillRes = await distillContrastiveSkill({
            router: this.router,
            episode: bundle,
            analysis,
            outcomes: allOutcomes,
            policyKey: episode.policyKey,
            driftAnchors,
            existingSkills: existingSkills.map((a) => ({
              slug: a.slug,
              name: a.portableCore.kind === "procedural_skill" ? a.portableCore.name : a.slug,
              description:
                a.portableCore.kind === "procedural_skill" ? a.portableCore.description : ""
            })),
            targetSkillSlug:
              planRes.skillAction === "update_existing" && planRes.targetSkillSlug
                ? planRes.targetSkillSlug
                : undefined,
            allowedScriptedToolBinaries: this.config.security.allowedScriptedToolBinaries,
            tier: skillDistillTier
          });
          totalCostUsd += skillRes.costUsd;
          if (skillRes.budgetExceeded) hitBudgetCap = true;
          else candidates.push(...skillRes.candidates);
        } else if (planRes.skillAction === "pin_patch" || analysis.hasSkillCoverageFailure) {
          await runPinPatchForFailingSkills(
            planRes.targetSkillSlug ? [planRes.targetSkillSlug] : undefined
          );
        }
      }
    }

    // 5. Evaluate every candidate through all 5 PRD Admission Gates and commit admitted assets in short txs
    for (const candidate of candidates) {
      // Preserve block_recommended ONLY for high-confidence pitfall genes with safe regex patterns
      // that do NOT match ANY passing (`status === "ok"`) action in the current or recent project episodes
      let normalizedCandidate = candidate;
      if (candidate.portableCore.kind === "strategy_gene") {
        const core = candidate.portableCore;
        const safePatterns = core.commandOrActionPatterns.filter(
          (p) => p.trim().length > 0 && validateSafeRegex(p).safe
        );
        const paramGuards = core.parameterGuards ?? [];
        const hasGuardSignals = safePatterns.length > 0 || paramGuards.length > 0;
        const matchesPassingEpisodeAction =
          core.actionPolicy.mode === "block_recommended" &&
          hasGenePatternMatchingOkActionInProject(
            this.store,
            episode.projectId,
            safePatterns,
            core.triggerCategories,
            events,
            10,
            paramGuards
          );
        const mode =
          core.actionPolicy.mode === "block_recommended" &&
          candidate.confidence >= 0.85 &&
          hasGuardSignals &&
          !matchesPassingEpisodeAction
            ? "block_recommended"
            : "advise";
        if (mode !== core.actionPolicy.mode) {
          normalizedCandidate = {
            ...candidate,
            portableCore: {
              ...core,
              actionPolicy: { ...core.actionPolicy, mode }
            }
          };
        }
      }

      // Reuse existing assetId/version if matching slug or subsystem-compatible semantically equivalent skill exists
      const existingBySlug = this.store.getAssetBySlug(
        normalizedCandidate.projectId,
        normalizedCandidate.slug,
        normalizedCandidate.assetType
      );
      const existingMatch =
        existingBySlug ??
        (normalizedCandidate.assetType === "procedural_skill"
          ? findSemanticallySimilarSkill(normalizedCandidate, existingSkills)
          : undefined);

      if (
        existingMatch &&
        (existingMatch.status === "proven" || existingMatch.status === "scripted_tool") &&
        !analysis.hasSkillCoverageFailure
      ) {
        continue;
      }

      let mergedCore = normalizedCandidate.portableCore;
      if (
        existingMatch &&
        existingMatch.portableCore.kind === "procedural_skill" &&
        normalizedCandidate.portableCore.kind === "procedural_skill"
      ) {
        mergedCore = {
          ...normalizedCandidate.portableCore,
          slug: existingMatch.slug,
          coverageStats: existingMatch.portableCore.coverageStats
        };
      } else if (
        existingMatch &&
        existingMatch.portableCore.kind === "strategy_gene" &&
        normalizedCandidate.portableCore.kind === "strategy_gene"
      ) {
        const prev = existingMatch.portableCore;
        const next = normalizedCandidate.portableCore;
        const mergeUnique = (a: readonly string[], b: readonly string[]): string[] => [
          ...new Set([...a, ...b])
        ];
        const seenFailKeys = new Set<string>();
        const mergedFailureHistory = [...prev.failureHistory, ...next.failureHistory]
          .filter((entry) => {
            const key = `${entry.errorSignature}:${entry.episodeId}`;
            if (seenFailKeys.has(key)) return false;
            seenFailKeys.add(key);
            return true;
          })
          .slice(-10);

        mergedCore = {
          ...next,
          triggerCategories: [...new Set([...prev.triggerCategories, ...next.triggerCategories])],
          triggerKeywords: mergeUnique(prev.triggerKeywords, next.triggerKeywords),
          commandOrActionPatterns: mergeUnique(
            prev.commandOrActionPatterns,
            next.commandOrActionPatterns
          ),
          parameterGuards: [
            ...(prev.parameterGuards ?? []),
            ...(next.parameterGuards ?? [])
          ]
            .filter(
              (pg, idx, arr) =>
                arr.findIndex(
                  (x) =>
                    x.commandRegex === pg.commandRegex &&
                    x.mustIncludeFlagRegex === pg.mustIncludeFlagRegex &&
                    x.forbidFlagRegex === pg.forbidFlagRegex &&
                    x.requiredEnvVar === pg.requiredEnvVar
                ) === idx
            )
            .slice(0, 6),
          errorSignatures: mergeUnique(prev.errorSignatures, next.errorSignatures),
          failureHistory: mergedFailureHistory,
          deadEnds: mergeUnique(prev.deadEnds, next.deadEnds).slice(0, 8),
          scopePathPatterns: mergeUnique(prev.scopePathPatterns, next.scopePathPatterns)
        };
      }

      const prepared: DualLayerAsset = existingMatch
        ? {
            ...normalizedCandidate,
            assetId: existingMatch.assetId,
            slug: existingMatch.slug,
            nicheBucket: existingMatch.nicheBucket,
            version: existingMatch.version + 1,
            parentAssetId: existingMatch.assetId,
            portableCore: mergedCore,
            hostOverlays: { ...existingMatch.hostOverlays, ...normalizedCandidate.hostOverlays },
            confidence: Math.max(existingMatch.confidence, normalizedCandidate.confidence),
            evidenceEpisodeIds: [
              ...new Set([
                ...existingMatch.evidenceEpisodeIds,
                ...normalizedCandidate.evidenceEpisodeIds
              ])
            ],
            externalEvidenceCount:
              existingMatch.externalEvidenceCount + normalizedCandidate.externalEvidenceCount,
            hitCount: existingMatch.hitCount,
            successCount: existingMatch.successCount,
            failCount: existingMatch.failCount,
            negativeTransferCount: existingMatch.negativeTransferCount,
            breakEvenRatio: existingMatch.breakEvenRatio,
            roiTokensSaved: existingMatch.roiTokensSaved,
            roiCostUsd: Number((existingMatch.roiCostUsd + normalizedCandidate.roiCostUsd).toFixed(6)),
            pinned: existingMatch.pinned,
            muted: existingMatch.muted,
            createdAt: existingMatch.createdAt,
            lastHitAt: existingMatch.lastHitAt
          }
        : normalizedCandidate;

      const report = evaluateAdmissionGates(this.store, prepared, {
        predecessor: existingMatch,
        isDriftOrPatchRepair: existingMatch?.status === "suspect",
        sourceEpisodePolicyKeys: existingMatch
          ? [existingMatch.policyKey, episode.policyKey]
          : [episode.policyKey],
        sourceExternalOutcomes: allOutcomes,
        hasVerifiedUserSteering: analysis.hasUserCorrection,
        maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche,
        allowedScriptedToolBinaries: this.config.security.allowedScriptedToolBinaries
      });

      if (!report.admitted) {
        rejectedReports.push(report);
        continue;
      }

      const nextStatus =
        existingMatch?.status === "active" ? "active" : (report.assignedStatus ?? "shadow");
      const toPersist: DualLayerAsset = {
        ...prepared,
        status: nextStatus
      };
      const saved = this.store.upsertAsset(toPersist, {
        changeReason: existingMatch
          ? `consolidate_update:${episodeId}`
          : `consolidate_new:${episodeId}`,
        admissionReport: report,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
      });
      admittedAssetIds.push(saved.asset.assetId);
      evictedAssetIds.push(...saved.evictedAssetIds);
    }

    // 5b. Apply Layer II-only HostOverlay updates onto matching existing assets WITHOUT mutating Layer I portableCore
    for (const upd of overlayUpdates) {
      const existing = this.store.getAssetBySlug(episode.projectId, upd.targetSlug, "strategy_gene");
      if (!existing) continue;
      const merged: DualLayerAsset = {
        ...existing,
        version: existing.version + 1,
        hostOverlays: {
          ...existing.hostOverlays,
          [upd.hostId]: upd.overlay
        },
        evidenceEpisodeIds: [...new Set([...existing.evidenceEpisodeIds, episodeId])],
        updatedAt: Date.now()
      };
      const report = evaluateAdmissionGates(this.store, merged, {
        predecessor: existing,
        isDriftOrPatchRepair: true,
        sourceEpisodePolicyKeys: [existing.policyKey, episode.policyKey],
        sourceExternalOutcomes: allOutcomes,
        maxProjectMutationsPer24h: this.config.budget.maxProjectMutationsPer24h,
        maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
      });
      if (!report.admitted) {
        rejectedReports.push(report);
        continue;
      }
      const saved = this.store.upsertAsset(
        { ...merged, status: existing.status },
        {
          changeReason: `host_overlay_update:${upd.hostId}:${episodeId}`,
          diff: { hostOverlayUpdated: upd.hostId },
          admissionReport: report,
          maxActiveAssetsPerNiche: this.config.budget.maxActiveAssetsPerNiche
        }
      );
      admittedAssetIds.push(saved.asset.assetId);
    }

    updateBaselineIfSubstantive();

    const finalState =
      hitBudgetCap && admittedAssetIds.length === 0 ? "skipped_budget" : "completed";
    this.store.closeEpisode(episodeId, {
      frictionScore: analysis.score,
      reflectionState: finalState
    });
    maybeRunMetaRsi();

    // 6. Sync human-readable `~/.rsion/` mirror OUTSIDE any SQLite transaction
    const mutated = admittedAssetIds.length > 0 || evictedAssetIds.length > 0 || roversiMutated;
    if (mutated && this.syncMirror) {
      this.store.syncMirrorForProject(episode.projectId);
    }

    return {
      episodeId,
      projectId: episode.projectId,
      frictionScore: analysis.score,
      reflectionState: finalState,
      finalOutcome: verifyRes.finalOutcome,
      admittedAssetIds,
      evictedAssetIds,
      rejectedReports,
      totalCostUsd,
      needsProjectInvalidation: mutated
    };
  }
}
