import { resolveProjectScope } from "@rsion/scope";
import {
  assertPolicyKeyAllowed,
  compileSafeRegex,
  evaluateSafetyConstitution,
  redactObject,
  redactText,
  resolvePolicyKey,
  safeRegexTest,
  shouldIgnoreCommand,
  shouldIgnorePath
} from "@rsion/security";
import {
  AsyncWriteBuffer,
  type CompiledPreActionGuard,
  type RsionStore
} from "@rsion/storage";
import {
  LLM_PROXY_L1_CAPABILITY,
  RsionConfigSchema,
  computeErrorSignature,
  estimateTokens,
  generateId,
  normalizeCanonicalAction,
  type CompactRequest,
  type CompactResponse,
  type CoverageStepRecord,
  type DualLayerAsset,
  type DynamicToolPublishDirective,
  type IntentRequest,
  type IntentResponse,
  type ObservationTransformDirective,
  type PolicyHints,
  type PolicyKey,
  type PostActionRequest,
  type PostActionResponse,
  type PostFailureRescueDirective,
  type PreActionGuardDirective,
  type PreActionRequest,
  type PreActionResponse,
  type ProxyDecorateRequest,
  type ProxyDecorateResponse,
  type RsionConfig,
  type ScopeResolveInput,
  type ScriptedToolExecuteRequest,
  type ScriptedToolExecuteResponse,
  type SessionStartRequest,
  type SessionStartResponse,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import {
  adaptTextWithHostOverlay,
  clampToTokenBudget,
  packL0WarmStart,
  packL1IntentDirectives
} from "./knapsack.js";
import { executeObservationFilterPipeline } from "./observation-filter.js";
import {
  SessionRuntimeManager,
  type ActiveSkillCoverageTracker,
  type SessionRuntimeState
} from "./session-state.js";
import { classifyFastPathSteering } from "./steering.js";
import { executeScriptedTool } from "./tool-executor.js";

export interface FastPathEngineOptions {
  readonly store: RsionStore;
  readonly config?: RsionConfig;
  readonly writeBuffer?: AsyncWriteBuffer;
  readonly maxActiveSessions?: number;
}

export interface PolicyRequestMeta {
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly trustedControlApi?: boolean;
}

/**
 * Pure local Foreground Fast Path Engine (TECH_SPEC §6).
 * - ZERO network calls, ZERO cloud LLM calls, ZERO external embedding calls.
 * - Hard fail-open deadline (`config.daemon.fastPathTimeoutMs`, default 45ms).
 * - Authoritative in-memory Session L0 Lock + per-session L1 de-dup + frozen dynamic tools.
 * - All main-thread writes are buffered asynchronously via `AsyncWriteBuffer`.
 */
export class FastPathEngine {
  readonly store: RsionStore;
  readonly config: RsionConfig;
  readonly writeBuffer: AsyncWriteBuffer;
  readonly sessions: SessionRuntimeManager;

  private globalPaused = false;
  private readonly pausedProjects = new Set<string>();
  private readonly ownsWriteBuffer: boolean;

  constructor(options: FastPathEngineOptions) {
    this.store = options.store;
    this.config = options.config ?? RsionConfigSchema.parse({});
    if (options.writeBuffer) {
      this.writeBuffer = options.writeBuffer;
      this.ownsWriteBuffer = false;
    } else {
      this.writeBuffer = new AsyncWriteBuffer(options.store);
      this.ownsWriteBuffer = true;
    }
    this.sessions = new SessionRuntimeManager(options.maxActiveSessions ?? 256);
  }

  /** Refreshes hot index cache for a project without mutating active sessions' locked L0. */
  invalidateProject(projectId: string): void {
    this.store.hotCache.invalidate(projectId);
  }

  pause(projectId?: string): void {
    if (projectId) {
      this.pausedProjects.add(projectId);
      try {
        this.store.setProjectPaused(projectId, true);
      } catch {
        // ignore if project row does not exist yet
      }
    } else {
      this.globalPaused = true;
    }
  }

  resume(projectId?: string): void {
    if (projectId) {
      this.pausedProjects.delete(projectId);
      try {
        this.store.setProjectPaused(projectId, false);
      } catch {
        // ignore if project row does not exist yet
      }
    } else {
      this.globalPaused = false;
    }
  }

  isPaused(projectId?: string): boolean {
    if (this.globalPaused) return true;
    if (!projectId) return false;
    if (this.pausedProjects.has(projectId)) return true;
    const proj = this.store.getProject(projectId);
    return Boolean(proj?.paused);
  }

  async drainWrites(): Promise<void> {
    await this.writeBuffer.drain();
  }

  async close(): Promise<void> {
    if (this.ownsWriteBuffer) {
      await this.writeBuffer.stop();
    }
  }

  private resolveAuthoritativePolicyKey(
    projectId: string,
    hostId: string | undefined,
    webOrigin: string | undefined,
    policyHints?: PolicyHints,
    explicitPolicyKey?: PolicyKey,
    meta?: PolicyRequestMeta
  ): PolicyKey {
    return resolvePolicyKey(
      {
        projectId,
        hostId,
        webOrigin,
        policyHints,
        explicitPolicyKey,
        headers: meta?.headers,
        trustedControlApi: meta?.trustedControlApi
      },
      this.config.policies
    );
  }

  private buildDynamicTools(
    projectId: string,
    policyKey: PolicyKey
  ): DynamicToolPublishDirective[] {
    const hotIndex = this.store.hotCache.getOrBuild(projectId);
    const tools: DynamicToolPublishDirective[] = [];
    for (const asset of hotIndex.scriptedTools) {
      if (asset.muted || asset.status !== "scripted_tool") continue;
      if (!assertPolicyKeyAllowed(asset.policyKey, policyKey)) continue;
      if (asset.portableCore.kind !== "procedural_skill" || !asset.portableCore.scriptedToolSpec) {
        continue;
      }
      const spec = asset.portableCore.scriptedToolSpec;
      tools.push({
        kind: "DynamicToolPublish",
        toolName: spec.toolName,
        description: spec.description,
        inputSchema: spec.inputSchema,
        execEndpoint: `/v1/tools/execute/${asset.assetId}`,
        sourceSkillId: asset.assetId,
        assetId: asset.assetId
      });
    }
    return tools;
  }

  private ensureSessionRuntime(params: {
    sessionId: string;
    scopeInput?: ScopeResolveInput;
    hostId?: string;
    backboneModel?: string;
    policyHints?: PolicyHints;
    explicitPolicyKey?: PolicyKey;
    capability?: SubstrateCapabilityProfile;
    meta?: PolicyRequestMeta;
  }): SessionRuntimeState {
    const existing = this.sessions.get(params.sessionId);
    if (existing) {
      return existing;
    }

    // Check SQLite for persisted session (e.g., daemon restarted mid-session).
    const persisted = this.store.getSession(params.sessionId);
    if (persisted) {
      const ep =
        this.store.getActiveEpisodeForSession(persisted.sessionId) ??
        this.store.createEpisode({
          sessionId: persisted.sessionId,
          projectId: persisted.projectId,
          hostId: persisted.hostId,
          backboneModel: persisted.backboneModel,
          policyKey: persisted.policyKey
        });
      const proj = this.store.getProject(persisted.projectId);
      const scope = {
        projectId: persisted.projectId,
        resolverType: (proj?.resolverType ?? "session_cluster") as SessionRuntimeState["scope"]["resolverType"],
        workspaceRoot: proj?.workspaceRoot,
        subScope: proj?.subScope,
        driftAnchors: proj?.driftAnchors ?? {}
      };
      const hasLockedL0 = persisted.l0SnapshotText !== undefined;
      const lockedL0 =
        persisted.l0SnapshotText && persisted.l0SnapshotText.length > 0
          ? {
              kind: "WarmStartPacket" as const,
              interventionId: generateId("int"),
              layer: "L0" as const,
              cachePlacement: "session_stable_prefix" as const,
              content: persisted.l0SnapshotText,
              assetIds: persisted.l0AssetIds,
              estimatedTokens: persisted.l0Tokens
            }
          : undefined;

      const state: SessionRuntimeState = {
        sessionId: persisted.sessionId,
        episodeId: ep.episodeId,
        projectId: persisted.projectId,
        hostId: persisted.hostId,
        backboneModel: persisted.backboneModel,
        scope,
        policyKey: persisted.policyKey,
        capability: persisted.capability,
        l0Locked: hasLockedL0,
        lockedL0,
        lockedL0Hash: persisted.l0SnapshotHash,
        injectedL1AssetIds: new Set(),
        frozenDynamicTools: this.buildDynamicTools(persisted.projectId, persisted.policyKey),
        activeSkillTrackers: new Map(),
        proxyDecorations: new Map(),
        lastAccessAt: Date.now()
      };
      this.sessions.set(state);
      return state;
    }

    // Implicit session + episode auto-upsert (P1-8).
    const scope = resolveProjectScope({
      ...(params.scopeInput ?? {}),
      backboneModel: params.backboneModel ?? params.scopeInput?.backboneModel
    });
    const hostId = params.capability?.hostId ?? params.hostId ?? "unknown";
    const policyKey = this.resolveAuthoritativePolicyKey(
      scope.projectId,
      hostId,
      params.scopeInput?.url,
      params.policyHints,
      params.explicitPolicyKey,
      params.meta
    );

    let sessionRecord;
    let episodeRecord;
    if (params.capability) {
      sessionRecord = this.store.upsertSession({
        sessionId: params.sessionId,
        scope,
        policyKey,
        capability: params.capability
      });
      episodeRecord =
        this.store.getActiveEpisodeForSession(sessionRecord.sessionId) ??
        this.store.createEpisode({
          sessionId: sessionRecord.sessionId,
          projectId: sessionRecord.projectId,
          hostId: sessionRecord.hostId,
          backboneModel: sessionRecord.backboneModel,
          policyKey: sessionRecord.policyKey
        });
    } else {
      const implicit = this.store.ensureImplicitSession({
        sessionId: params.sessionId,
        projectId: scope.projectId,
        hostId,
        policyKey,
        scope
      });
      sessionRecord = implicit.session;
      episodeRecord = implicit.episode;
    }

    const state: SessionRuntimeState = {
      sessionId: sessionRecord.sessionId,
      episodeId: episodeRecord.episodeId,
      projectId: sessionRecord.projectId,
      hostId: sessionRecord.hostId,
      backboneModel: sessionRecord.backboneModel,
      scope,
      policyKey: sessionRecord.policyKey,
      capability: sessionRecord.capability,
      l0Locked: false,
      injectedL1AssetIds: new Set(),
      frozenDynamicTools: this.buildDynamicTools(sessionRecord.projectId, sessionRecord.policyKey),
      activeSkillTrackers: new Map(),
      proxyDecorations: new Map(),
      lastAccessAt: Date.now()
    };
    this.sessions.set(state);
    return state;
  }

  private lockSessionL0(session: SessionRuntimeState): void {
    if (session.l0Locked) return;
    if (this.isPaused(session.projectId)) return;

    session.l0Locked = true;
    const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
    const packed = packL0WarmStart(hotIndex.l0Candidates, session.policyKey, session.capability);
    if (!packed.directive) {
      // Persist empty L0 lock so daemon restarts keep the session locked empty (preserving KV prefix cache).
      this.writeBuffer.enqueue({
        kind: "session_l0",
        sessionId: session.sessionId,
        text: "",
        hash: "",
        assetIds: [],
        tokens: 0
      });
      return;
    }

    session.lockedL0 = packed.directive;
    session.lockedL0Hash = packed.hash;

    this.writeBuffer.enqueue({
      kind: "session_l0",
      sessionId: session.sessionId,
      text: packed.directive.content,
      hash: packed.hash ?? "",
      assetIds: [...packed.assetIds],
      tokens: packed.estimatedTokens
    });

    const now = Date.now();
    for (const assetId of packed.assetIds) {
      const asset = hotIndex.l0Candidates.find((a) => a.assetId === assetId);
      this.writeBuffer.enqueue({
        kind: "intervention",
        record: {
          interventionId: `${packed.directive.interventionId}_${assetId}`,
          episodeId: session.episodeId,
          sessionId: session.sessionId,
          projectId: session.projectId,
          hostId: session.hostId,
          assetId,
          assetVersion: asset?.version ?? 1,
          layer: "L0",
          directiveKind: "WarmStartPacket",
          injectedTokens: packed.estimatedTokens,
          tokensSaved: 0,
          ts: now
        }
      });
    }
  }

  private registerSkillTrackers(
    session: SessionRuntimeState,
    packedAssets: readonly DualLayerAsset[],
    interventionId: string
  ): void {
    for (const asset of packedAssets) {
      if (asset.portableCore.kind !== "procedural_skill") continue;
      if (session.activeSkillTrackers.has(asset.assetId)) continue;
      const core = asset.portableCore;
      const tracker: ActiveSkillCoverageTracker = {
        skillId: asset.assetId,
        slug: core.slug,
        assetVersion: asset.version,
        interventionId,
        steps: [...core.steps]
          .sort((a, b) => a.order - b.order)
          .map((s) => ({
            stepId: s.stepId,
            order: s.order,
            matchHints: s.matchHints,
            required: s.required
          })),
        stepStates: new Map()
      };
      session.activeSkillTrackers.set(asset.assetId, tracker);
    }
  }

  private updateSkillCoverage(
    session: SessionRuntimeState,
    turnId: string,
    canonicalAction: string,
    paramsStr: string,
    succeeded: boolean
  ): void {
    if (session.activeSkillTrackers.size === 0) return;
    const haystack = `${canonicalAction} ${paramsStr}`.toLowerCase();
    const now = Date.now();

    for (const tracker of session.activeSkillTrackers.values()) {
      let matchedOrder = -1;
      const updatedRecords: CoverageStepRecord[] = [];

      for (const step of tracker.steps) {
        const hit = step.matchHints.some((hint) => {
          const h = hint.trim().toLowerCase();
          return h.length > 0 && haystack.includes(h);
        });
        if (hit) {
          const state = succeeded ? "followed" : "failed";
          tracker.stepStates.set(step.stepId, state);
          matchedOrder = Math.max(matchedOrder, step.order);
        }
      }

      if (matchedOrder === -1) continue;

      // Mark any earlier required un-followed steps as skipped
      for (const step of tracker.steps) {
        if (step.order < matchedOrder && step.required && !tracker.stepStates.has(step.stepId)) {
          tracker.stepStates.set(step.stepId, "skipped");
        }
      }

      let followed = 0;
      let total = 0;
      for (const step of tracker.steps) {
        const st = tracker.stepStates.get(step.stepId);
        if (st) {
          updatedRecords.push({ stepId: step.stepId, state: st });
          if (st === "followed") followed += 1;
          total += 1;
        }
      }

      if (updatedRecords.length > 0) {
        const followedRatio = total > 0 ? Number((followed / total).toFixed(4)) : undefined;
        this.writeBuffer.enqueue({
          kind: "events",
          episodeId: session.episodeId,
          projectId: session.projectId,
          workspaceRoot: session.scope.workspaceRoot,
          events: [
            {
              type: "InterventionTelemetry",
              sessionId: session.sessionId,
              turnId,
              timestamp: now,
              interventionId: tracker.interventionId,
              assetId: tracker.skillId,
              assetVersion: tracker.assetVersion,
              layer: "L1",
              injectedTokens: 0,
              coverageSteps: updatedRecords
            }
          ]
        });
        this.writeBuffer.enqueue({
          kind: "intervention",
          record: {
            interventionId: generateId("cov"),
            episodeId: session.episodeId,
            sessionId: session.sessionId,
            projectId: session.projectId,
            hostId: session.hostId,
            assetId: tracker.skillId,
            assetVersion: tracker.assetVersion,
            layer: "L1",
            directiveKind: "SkillDispatch",
            injectedTokens: 0,
            tokensSaved: 0,
            followedRatio,
            coverageJson: JSON.stringify(updatedRecords),
            ts: now
          }
        });
      }
    }
  }

  private evaluateRescueAndFilter(
    session: SessionRuntimeState,
    actionCategory: PostActionRequest["actionCategory"],
    canonicalAction: string,
    status: PostActionRequest["status"],
    exitCode: number | undefined,
    redactedOutput: string,
    rawTokens: number
  ): {
    errorSignature?: string;
    rescue?: PostFailureRescueDirective;
    transform?: ObservationTransformDirective;
  } {
    const isErr =
      status === "error" ||
      status === "timeout" ||
      (exitCode !== undefined && exitCode !== 0);
    const errorSignature = isErr
      ? computeErrorSignature(redactedOutput, actionCategory)
      : undefined;

    if (this.isPaused(session.projectId)) {
      return { errorSignature };
    }

    const now = Date.now();
    const l2MaxTokens = session.capability.tokenBudget.l2MaxTokens;
    let rescue: PostFailureRescueDirective | undefined;

    if (errorSignature) {
      let matchedSignature = errorSignature;
      let matches = this.store.hotCache.lookupByErrorSignature(
        session.projectId,
        errorSignature,
        session.policyKey
      );
      if (matches.length === 0 && redactedOutput.includes("\n")) {
        // Secondary O(1) lookup on primary error headline line when trailing log lines follow within 240 chars
        const lines = redactedOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const candidates: string[] = [];
        if (lines[0]) candidates.push(lines[0]);
        const errLine = lines.find((l) => /\b(?:ERR_[A-Z0-9_]+|Error:|FAIL|Exception|TS\d{4}:)/i.test(l));
        if (errLine && errLine !== lines[0]) candidates.push(errLine);
        for (const line of candidates) {
          const lineSig = computeErrorSignature(line, actionCategory);
          const lineMatches = this.store.hotCache.lookupByErrorSignature(
            session.projectId,
            lineSig,
            session.policyKey
          );
          if (lineMatches.length > 0) {
            matchedSignature = lineSig;
            matches = lineMatches;
            break;
          }
        }
      }
      const top = matches[0];
      if (top && top.portableCore.kind === "strategy_gene") {
        const core = top.portableCore;
        const overlay = top.hostOverlays[session.hostId];
        const verifiedFix = clampToTokenBudget(
          adaptTextWithHostOverlay(core.actionPolicy.verifiedFix, overlay),
          Math.floor(l2MaxTokens * 0.7)
        );
        const avoidDeadEnds = core.deadEnds.slice(0, 3);
        const interventionId = generateId("int");
        rescue = {
          kind: "PostFailureRescue",
          interventionId,
          matchedErrorSignature: matchedSignature,
          verifiedFix,
          avoidDeadEnds,
          assetId: top.assetId,
          assetVersion: top.version
        };

        this.writeBuffer.enqueue({
          kind: "intervention",
          record: {
            interventionId,
            episodeId: session.episodeId,
            sessionId: session.sessionId,
            projectId: session.projectId,
            hostId: session.hostId,
            assetId: top.assetId,
            assetVersion: top.version,
            layer: "L2",
            directiveKind: "PostFailureRescue",
            injectedTokens: estimateTokens(`${verifiedFix} ${avoidDeadEnds.join(" ")}`),
            tokensSaved: 400,
            ts: now
          }
        });
      }
    }

    let transform: ObservationTransformDirective | undefined;
    const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
    for (const filter of hotIndex.observationFilters) {
      if (!filter.categories.has(actionCategory)) continue;
      if (!assertPolicyKeyAllowed(filter.asset.policyKey, session.policyKey)) continue;

      const minTokens = filter.core.matchRule.minOutputTokens ?? 600;
      if (rawTokens < minTokens) continue;

      if (filter.actionRegex && !safeRegexTest(filter.actionRegex, canonicalAction)) {
        continue;
      }
      if (filter.contentRegex && !safeRegexTest(filter.contentRegex, redactedOutput)) {
        continue;
      }
      if (!filter.core.filterPipeline || filter.core.filterPipeline.length === 0) {
        continue;
      }

      const result = executeObservationFilterPipeline(redactedOutput, filter.core.filterPipeline, {
        maxDurationMs: 5
      });
      if (result.tokensSaved >= 100) {
        const snapshotId = generateId("snap");
        const interventionId = generateId("int");
        this.writeBuffer.enqueue({
          kind: "observation_snapshot",
          snapshotId,
          projectId: session.projectId,
          sessionId: session.sessionId,
          rawTextRedacted: redactedOutput
        });
        this.writeBuffer.enqueue({
          kind: "intervention",
          record: {
            interventionId,
            episodeId: session.episodeId,
            sessionId: session.sessionId,
            projectId: session.projectId,
            hostId: session.hostId,
            assetId: filter.asset.assetId,
            assetVersion: filter.asset.version,
            layer: "L2",
            directiveKind: "ObservationTransform",
            injectedTokens: result.filteredTokens,
            tokensSaved: result.tokensSaved,
            ts: now
          }
        });
        transform = {
          kind: "ObservationTransform",
          interventionId,
          pluginId: filter.asset.assetId,
          transformedOutput: result.transformedOutput,
          tokensSaved: result.tokensSaved,
          rawSnapshotRef: snapshotId
        };
        break;
      }
    }

    return { errorSignature, rescue, transform };
  }

  // ==================== PUBLIC FAST PATH HANDLERS ====================

  onSessionStart(req: SessionStartRequest, meta?: PolicyRequestMeta): SessionStartResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.capability.hostId,
        backboneModel: req.capability.backboneModel,
        policyHints: req.policyHints,
        explicitPolicyKey: req.policyKey,
        capability: req.capability,
        meta
      });

      if (performance.now() <= deadline) {
        this.lockSessionL0(session);
      }

      this.writeBuffer.enqueue({
        kind: "events",
        episodeId: session.episodeId,
        projectId: session.projectId,
        workspaceRoot: session.scope.workspaceRoot,
        events: [
          {
            type: "SessionLifecycle",
            phase: "start",
            sessionId: session.sessionId,
            timestamp: Date.now(),
            scope: session.scope,
            policyKey: session.policyKey,
            capability: session.capability
          }
        ]
      });

      return {
        sessionId: session.sessionId,
        episodeId: session.episodeId,
        scope: session.scope,
        policyKey: session.policyKey,
        warmStart: this.isPaused(session.projectId) ? undefined : session.lockedL0,
        dynamicTools: this.isPaused(session.projectId) ? [] : [...session.frozenDynamicTools],
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: false
      };
    } catch {
      const fallbackScope = {
        projectId: req.scopeInput.explicitProjectId ?? "cluster:default",
        resolverType: "session_cluster" as const,
        driftAnchors: {}
      };
      return {
        sessionId: req.sessionId,
        episodeId: generateId("ep"),
        scope: fallbackScope,
        policyKey: {
          projectId: fallbackScope.projectId,
          authContext: this.config.policies.defaultAuthContext,
          sensitivityTier: this.config.policies.defaultSensitivityTier
        },
        dynamicTools: [],
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  onUserIntent(req: IntentRequest): IntentResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      const redactedText = redactText(req.text, { workspaceRoot: session.scope.workspaceRoot });
      const steeringSignal = classifyFastPathSteering(redactedText);
      const now = Date.now();

      this.writeBuffer.enqueue({
        kind: "events",
        episodeId: session.episodeId,
        projectId: session.projectId,
        workspaceRoot: session.scope.workspaceRoot,
        events: [
          {
            type: "UserIntentOrSteering",
            sessionId: session.sessionId,
            turnId: req.turnId,
            timestamp: now,
            textRedacted: redactedText,
            steeringSignal
          }
        ]
      });

      if (this.isPaused(session.projectId) || performance.now() > deadline) {
        return {
          steeringSignal,
          directives: [],
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      const hits = this.store.searchAssets({
        projectId: session.projectId,
        policyKey: session.policyKey,
        query: redactedText,
        assetTypes: ["strategy_gene", "procedural_skill"],
        limit: 30
      });

      const packed = packL1IntentDirectives(hits, {
        reqPolicyKey: session.policyKey,
        capability: session.capability,
        alreadyInjectedIds: session.injectedL1AssetIds,
        dedupPerSession: req.dedupPerSession
      });

      if (packed.packedAssets.length > 0) {
        const packetId =
          packed.directives[0]?.kind === "WarmStartPacket"
            ? packed.directives[0].interventionId
            : generateId("int");

        for (const asset of packed.packedAssets) {
          session.injectedL1AssetIds.add(asset.assetId);
          this.writeBuffer.enqueue({
            kind: "intervention",
            record: {
              interventionId: `${packetId}_${asset.assetId}`,
              episodeId: session.episodeId,
              sessionId: session.sessionId,
              projectId: session.projectId,
              hostId: session.hostId,
              assetId: asset.assetId,
              assetVersion: asset.version,
              layer: "L1",
              directiveKind: asset.assetType === "procedural_skill" ? "SkillDispatch" : "WarmStartPacket",
              injectedTokens: packed.totalTokens,
              tokensSaved: 0,
              ts: now
            }
          });
        }
        this.registerSkillTrackers(session, packed.packedAssets, packetId);
      }

      return {
        steeringSignal,
        directives: [...packed.directives],
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: false
      };
    } catch {
      return {
        steeringSignal: "neutral",
        directives: [],
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  onPreAction(req: PreActionRequest): PreActionResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      const workspaceRoot = session.scope.workspaceRoot;
      let ignored = false;
      if (req.params) {
        for (const k of ["filePath", "file_path", "path", "targetPath", "filename", "file"]) {
          const v = req.params[k];
          if (typeof v === "string" && shouldIgnorePath(v, workspaceRoot)) {
            ignored = true;
            break;
          }
        }
        if (!ignored) {
          for (const k of ["command", "cmd"]) {
            const v = req.params[k];
            if (typeof v === "string" && shouldIgnoreCommand(v, workspaceRoot)) {
              ignored = true;
              break;
            }
          }
        }
      }

      const paramsRedacted = redactObject(req.params ?? {}, { workspaceRoot });
      const persistedParams: Record<string, unknown> = ignored
        ? { ignored: "[IGNORED_BY_RSIONIGNORE]" }
        : paramsRedacted;
      const canonicalAction = normalizeCanonicalAction(
        req.actionCategory,
        req.hostToolName,
        paramsRedacted
      );
      const now = Date.now();

      this.writeBuffer.enqueue({
        kind: "events",
        episodeId: session.episodeId,
        projectId: session.projectId,
        workspaceRoot,
        events: [
          {
            type: "AgentAction",
            sessionId: session.sessionId,
            turnId: req.turnId,
            actionId: req.actionId,
            timestamp: now,
            actionCategory: req.actionCategory,
            hostToolName: req.hostToolName,
            canonicalAction,
            paramsRedacted: persistedParams
          }
        ]
      });

      if (this.isPaused(session.projectId) || performance.now() > deadline) {
        return {
          decision: "allow",
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      const rawCommandText =
        typeof req.params?.["command"] === "string"
          ? req.params["command"]
          : typeof req.params?.["cmd"] === "string"
            ? req.params["cmd"]
            : "";
      const serializedParams = JSON.stringify(paramsRedacted);
      const inspectText = [canonicalAction, rawCommandText, serializedParams].filter(Boolean).join(" ");

      // 1. Immutable Safety Constitution (<1ms)
      const constitution = evaluateSafetyConstitution(inspectText, "runtime");
      if (constitution.decision === "block" && constitution.violations.length > 0) {
        const v = constitution.violations.find((item) => item.severity === "block") ?? constitution.violations[0]!;
        const guard: PreActionGuardDirective = {
          kind: "PreActionGuard",
          interventionId: generateId("int"),
          severity: "block_recommended",
          message: `[RSION Safety Constitution: ${v.ruleId}] ${v.rationale}`,
          suggestedFix: v.suggestedFix,
          assetId: "rsion_safety_constitution",
          assetVersion: 1,
          constitutionRuleId: v.ruleId
        };
        return {
          decision: "block",
          guard,
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: false
        };
      }

      // 2. ProjectHotIndex PreActionGuards (PolicyKey-filtered + HostOverlay-adapted)
      const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
      const l2MaxTokens = session.capability.tokenBudget.l2MaxTokens;
      let advisoryGuard: { guard: PreActionGuardDirective; asset: DualLayerAsset } | undefined;

      for (const compiled of hotIndex.preActionGuards) {
        if (performance.now() > deadline) {
          return {
            decision: "allow",
            elapsedMs: Number((performance.now() - start).toFixed(3)),
            failOpen: true
          };
        }
        if (!compiled.categories.has(req.actionCategory)) continue;
        if (!assertPolicyKeyAllowed(compiled.asset.policyKey, session.policyKey)) continue;

        if (!this.matchesPreActionGuard(compiled, session.hostId, canonicalAction, inspectText)) {
          continue;
        }

        const asset = compiled.asset;
        const overlay = asset.hostOverlays[session.hostId];
        const core = asset.portableCore;

        let wantsBlock = false;
        let rawMessage = "";
        let rawFix: string | undefined;

        if (core.kind === "strategy_gene") {
          wantsBlock =
            asset.status === "proven" &&
            asset.confidence >= 0.9 &&
            core.actionPolicy.mode === "block_recommended";
          rawMessage = `${core.title}: ${core.actionPolicy.rule}`;
          rawFix = core.actionPolicy.verifiedFix;
        } else if (core.kind === "runtime_plugin" && core.validatorRule) {
          wantsBlock =
            asset.status === "proven" &&
            asset.confidence >= 0.9 &&
            core.validatorRule.severity === "block_recommended";
          rawMessage = core.validatorRule.message;
          rawFix = core.validatorRule.suggestedFix;
        } else {
          continue;
        }

        const guard: PreActionGuardDirective = {
          kind: "PreActionGuard",
          interventionId: generateId("int"),
          severity: wantsBlock ? "block_recommended" : "advisory",
          message: clampToTokenBudget(adaptTextWithHostOverlay(rawMessage, overlay), Math.floor(l2MaxTokens * 0.65)),
          suggestedFix: rawFix
            ? clampToTokenBudget(adaptTextWithHostOverlay(rawFix, overlay), Math.floor(l2MaxTokens * 0.35))
            : undefined,
          assetId: asset.assetId,
          assetVersion: asset.version
        };

        if (wantsBlock) {
          this.writeBuffer.enqueue({
            kind: "intervention",
            record: {
              interventionId: guard.interventionId,
              episodeId: session.episodeId,
              sessionId: session.sessionId,
              projectId: session.projectId,
              hostId: session.hostId,
              assetId: asset.assetId,
              assetVersion: asset.version,
              layer: "L2",
              directiveKind: "PreActionGuard",
              injectedTokens: estimateTokens(`${guard.message} ${guard.suggestedFix ?? ""}`),
              tokensSaved: 500,
              ts: now
            }
          });
          return {
            decision: "block",
            guard,
            elapsedMs: Number((performance.now() - start).toFixed(3)),
            failOpen: false
          };
        }

        if (!advisoryGuard) {
          advisoryGuard = { guard, asset };
        }
      }

      if (advisoryGuard) {
        const { guard, asset } = advisoryGuard;
        this.writeBuffer.enqueue({
          kind: "intervention",
          record: {
            interventionId: guard.interventionId,
            episodeId: session.episodeId,
            sessionId: session.sessionId,
            projectId: session.projectId,
            hostId: session.hostId,
            assetId: asset.assetId,
            assetVersion: asset.version,
            layer: "L2",
            directiveKind: "PreActionGuard",
            injectedTokens: estimateTokens(`${guard.message} ${guard.suggestedFix ?? ""}`),
            tokensSaved: 200,
            ts: now
          }
        });
        return {
          decision: "warn",
          guard,
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: false
        };
      }

      // Runtime Constitution warning (e.g., CONST_NO_TEST_SABOTAGE at runtime)
      if (constitution.decision === "warn" && constitution.violations.length > 0) {
        const v = constitution.violations[0]!;
        return {
          decision: "warn",
          guard: {
            kind: "PreActionGuard",
            interventionId: generateId("int"),
            severity: "advisory",
            message: `[RSION Safety Advisory: ${v.ruleId}] ${v.rationale}`,
            suggestedFix: v.suggestedFix,
            assetId: "rsion_safety_constitution",
            assetVersion: 1,
            constitutionRuleId: v.ruleId
          },
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: false
        };
      }

      return {
        decision: "allow",
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: false
      };
    } catch {
      return {
        decision: "allow",
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  private matchesPreActionGuard(
    compiled: CompiledPreActionGuard,
    hostId: string,
    canonicalAction: string,
    inspectText: string
  ): boolean {
    const overlay = compiled.asset.hostOverlays[hostId];
    if (overlay?.guardPatternOverride) {
      try {
        const overrideRe = compileSafeRegex(overlay.guardPatternOverride, "i");
        if (safeRegexTest(overrideRe, inspectText)) {
          return true;
        }
      } catch {
        // Ignore invalid override regex; fall back to portable patterns.
      }
    }

    for (const re of compiled.regexes) {
      if (safeRegexTest(re, inspectText)) {
        return true;
      }
    }
    const lowerTarget = `${canonicalAction} ${inspectText}`.toLowerCase();
    for (const prefix of compiled.prefixes) {
      if (lowerTarget.includes(prefix)) {
        return true;
      }
    }
    return false;
  }

  onPostAction(req: PostActionRequest): PostActionResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      // Check `.rsionignore` before persisting output
      const workspaceRoot = session.scope.workspaceRoot;
      let ignored = false;
      if (req.params) {
        for (const k of ["filePath", "file_path", "path", "targetPath", "filename"]) {
          const v = req.params[k];
          if (typeof v === "string" && shouldIgnorePath(v, workspaceRoot)) {
            ignored = true;
            break;
          }
        }
        for (const k of ["command", "cmd"]) {
          const v = req.params[k];
          if (typeof v === "string" && shouldIgnoreCommand(v, workspaceRoot)) {
            ignored = true;
            break;
          }
        }
      }

      const redactedOutput = ignored
        ? "[IGNORED_BY_RSIONIGNORE]"
        : redactText(req.outputText, { workspaceRoot });
      const rawTokens = estimateTokens(redactedOutput);
      const canonicalAction = normalizeCanonicalAction(
        req.actionCategory,
        req.hostToolName,
        req.params
      );

      let errorSignature: string | undefined;
      let rescue: PostFailureRescueDirective | undefined;
      let transform: ObservationTransformDirective | undefined;

      if (performance.now() <= deadline && !ignored) {
        const evaluated = this.evaluateRescueAndFilter(
          session,
          req.actionCategory,
          canonicalAction,
          req.status,
          req.exitCode,
          redactedOutput,
          rawTokens
        );
        errorSignature = evaluated.errorSignature;
        rescue = evaluated.rescue;
        transform = evaluated.transform;

        // Live Skill coverage step tracker
        const paramsStr = req.params ? JSON.stringify(redactObject(req.params, { workspaceRoot })) : "";
        this.updateSkillCoverage(
          session,
          req.turnId,
          canonicalAction,
          paramsStr,
          req.status === "ok" && (req.exitCode === undefined || req.exitCode === 0)
        );
      }

      const snippetMaxChars = 2400;
      const snippet =
        (transform?.transformedOutput ?? redactedOutput).slice(0, snippetMaxChars);

      this.writeBuffer.enqueue({
        kind: "events",
        episodeId: session.episodeId,
        projectId: session.projectId,
        workspaceRoot,
        events: [
          {
            type: "EnvironmentObservation",
            sessionId: session.sessionId,
            turnId: req.turnId,
            actionId: req.actionId,
            timestamp: Date.now(),
            status: req.status,
            exitCode: req.exitCode,
            httpStatus: req.httpStatus,
            errorSignature,
            outputSnippetRedacted: snippet,
            rawTokenCount: rawTokens,
            filteredTokenCount: transform ? estimateTokens(transform.transformedOutput) : undefined,
            domOrStateHash: req.domOrStateHash
          }
        ]
      });

      return {
        errorSignature,
        rescue,
        transform,
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: false
      };
    } catch {
      return {
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  /**
   * Combined single-round-trip Fast Path endpoint for `@rsion/proxy-llm` (TECH_SPEC §10.2 & §11.5).
   * Returns session-locked `l0Locked`, historical `ledgerReplays`, de-duped `l1Context`,
   * and trailing `toolDecorations` (rescue + observation filter).
   */
  onProxyDecorate(req: ProxyDecorateRequest, meta?: PolicyRequestMeta): ProxyDecorateResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const capability: SubstrateCapabilityProfile = {
        ...LLM_PROXY_L1_CAPABILITY,
        backboneModel: req.backboneModel
      };
      const session = this.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: "llm-proxy",
        backboneModel: req.backboneModel,
        policyHints: req.policyHints,
        capability,
        meta
      });

      this.lockSessionL0(session);

      // 1. Historical Decoration Replay Ledger lookup (in-memory LRU + SQLite fallback)
      const ledgerReplays: Record<string, string> = {};
      const missingFromMem: string[] = [];
      for (const fp of req.historicalFingerprints) {
        const hit = session.proxyDecorations.get(fp);
        if (hit !== undefined) {
          ledgerReplays[fp] = hit;
        } else {
          missingFromMem.push(fp);
        }
      }
      if (missingFromMem.length > 0 && performance.now() <= deadline) {
        const persisted = this.store.getProxyDecorations(session.sessionId, missingFromMem);
        const toCache: Array<{ fingerprint: string; decoratedJson: string }> = [];
        for (const [fp, decoratedJson] of Object.entries(persisted)) {
          ledgerReplays[fp] = decoratedJson;
          toCache.push({ fingerprint: fp, decoratedJson });
        }
        if (toCache.length > 0) {
          this.sessions.recordProxyDecorations(session.sessionId, toCache);
        }
      }

      if (this.isPaused(session.projectId) || performance.now() > deadline) {
        return {
          sessionId: session.sessionId,
          episodeId: session.episodeId,
          l0Locked: this.isPaused(session.projectId) ? undefined : session.lockedL0?.content,
          ledgerReplays,
          toolDecorations: {},
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      // 2. Per-session de-duped L1 context for latest user turn (skipped when caller omits latestUserText)
      let l1Context: string | undefined;
      if (req.latestUserText && req.latestUserText.trim().length > 0) {
        const redactedQuery = redactText(req.latestUserText, {
          workspaceRoot: session.scope.workspaceRoot
        });
        const hits = this.store.searchAssets({
          projectId: session.projectId,
          policyKey: session.policyKey,
          query: redactedQuery,
          assetTypes: ["strategy_gene", "procedural_skill"],
          limit: 30
        });
        const packed = packL1IntentDirectives(hits, {
          reqPolicyKey: session.policyKey,
          capability: session.capability,
          alreadyInjectedIds: session.injectedL1AssetIds,
          dedupPerSession: true
        });
        if (packed.formattedL1Context) {
          l1Context = packed.formattedL1Context;
          const now = Date.now();
          const packetId =
            packed.directives[0]?.kind === "WarmStartPacket"
              ? packed.directives[0].interventionId
              : generateId("int");
          for (const asset of packed.packedAssets) {
            session.injectedL1AssetIds.add(asset.assetId);
            this.writeBuffer.enqueue({
              kind: "intervention",
              record: {
                interventionId: `${packetId}_${asset.assetId}`,
                episodeId: session.episodeId,
                sessionId: session.sessionId,
                projectId: session.projectId,
                hostId: session.hostId,
                assetId: asset.assetId,
                assetVersion: asset.version,
                layer: "L1",
                directiveKind:
                  asset.assetType === "procedural_skill" ? "SkillDispatch" : "WarmStartPacket",
                injectedTokens: packed.totalTokens,
                tokensSaved: 0,
                ts: now
              }
            });
          }
          this.registerSkillTrackers(session, packed.packedAssets, packetId);
        }
      }

      // 3. Trailing new tool results: O(1) PostFailureRescue + declarative ObservationFilter
      const toolDecorations: ProxyDecorateResponse["toolDecorations"] = {};
      for (const toolRes of req.latestToolResults) {
        if (performance.now() > deadline) break;
        const redacted = redactText(toolRes.outputText, {
          workspaceRoot: session.scope.workspaceRoot
        });
        const rawTokens = estimateTokens(redacted);
        const canonical = normalizeCanonicalAction(toolRes.actionCategory, toolRes.hostToolName);
        const evaluated = this.evaluateRescueAndFilter(
          session,
          toolRes.actionCategory,
          canonical,
          toolRes.status,
          undefined,
          redacted,
          rawTokens
        );
        if (evaluated.rescue || evaluated.transform) {
          toolDecorations[toolRes.fingerprint] = {
            rescue: evaluated.rescue,
            transform: evaluated.transform
          };
        }
      }

      return {
        sessionId: session.sessionId,
        episodeId: session.episodeId,
        l0Locked: session.lockedL0?.content,
        ledgerReplays,
        l1Context,
        toolDecorations,
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: false
      };
    } catch {
      return {
        sessionId: req.sessionId,
        episodeId: generateId("ep"),
        ledgerReplays: {},
        toolDecorations: {},
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  /** Records proxy decoration replay entries in memory LRU and buffers async SQLite persist. */
  recordProxyLedger(
    sessionId: string,
    entries: readonly { fingerprint: string; decoratedJson: string }[]
  ): number {
    if (entries.length === 0) return 0;
    this.sessions.recordProxyDecorations(sessionId, entries);
    this.writeBuffer.enqueue({
      kind: "proxy_decorations",
      sessionId,
      entries: entries.map((e) => ({ ...e }))
    });
    return entries.length;
  }

  /**
   * Handles context compaction (`POST /v1/fastpath/compact`):
   * resets per-session L1 de-dup set so relevant L1 assets re-inject cleanly post-compaction,
   * while preserving the byte-identical L0 anchor text!
   */
  onCompact(req: CompactRequest): CompactResponse {
    const clearedL1DedupCount = this.sessions.clearL1Dedup(req.sessionId);
    const session = this.sessions.get(req.sessionId);
    const persisted = session ? undefined : this.store.getSession(req.sessionId);
    const l0AnchorText = session?.lockedL0?.content ?? persisted?.l0SnapshotText ?? "";

    if (session) {
      this.writeBuffer.enqueue({
        kind: "events",
        episodeId: session.episodeId,
        projectId: session.projectId,
        workspaceRoot: session.scope.workspaceRoot,
        events: [
          {
            type: "SessionLifecycle",
            phase: "compact",
            sessionId: session.sessionId,
            timestamp: Date.now(),
            scope: session.scope,
            policyKey: session.policyKey,
            capability: session.capability
          }
        ]
      });
    }

    return {
      ok: true,
      l0AnchorText,
      clearedL1DedupCount
    };
  }

  /** Executes a promoted ScriptedTool strictly validated via `@rsion/security` and `execFile(shell: false)`. */
  async executeTool(
    assetId: string,
    req: ScriptedToolExecuteRequest,
    opts: { allowLoopbackHttp?: boolean } = {}
  ): Promise<ScriptedToolExecuteResponse> {
    const session = this.ensureSessionRuntime({ sessionId: req.sessionId });
    return executeScriptedTool({
      store: this.store,
      assetId,
      request: req,
      sessionPolicyKey: session.policyKey,
      config: this.config,
      workspaceRoot: session.scope.workspaceRoot,
      allowLoopbackHttp: opts.allowLoopbackHttp
    });
  }
}
