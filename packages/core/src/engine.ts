import { redactObject, redactText } from "@rsion/security";
import { AsyncWriteBuffer, type RsionStore } from "@rsion/storage";
import {
  LLM_PROXY_L1_CAPABILITY,
  RsionConfigSchema,
  estimateTokens,
  generateId,
  normalizeCanonicalAction,
  type CompactRequest,
  type CompactResponse,
  type IntentRequest,
  type IntentResponse,
  type PostActionRequest,
  type PostActionResponse,
  type PreActionRequest,
  type PreActionResponse,
  type ProxyDecorateRequest,
  type ProxyDecorateResponse,
  type RsionConfig,
  type ScriptedToolExecuteRequest,
  type ScriptedToolExecuteResponse,
  type SessionStartRequest,
  type SessionStartResponse,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import {
  ActionInterceptor,
  detectUnflaggedShellRuntimeError,
  extractRawCommandText,
  isIgnoredByRsionIgnore
} from "./pipeline/action-interceptor.js";
import { ContextInjector } from "./pipeline/context-injector.js";
import { SessionContextResolver, type PolicyRequestMeta } from "./pipeline/session-resolver.js";
import { TelemetryRecorder } from "./pipeline/telemetry-recorder.js";
import { SessionRuntimeManager } from "./session-state.js";
import { classifyFastPathSteering } from "./steering.js";
import { executeScriptedTool } from "./tool-executor.js";

export type { PolicyRequestMeta } from "./pipeline/session-resolver.js";

export interface FastPathEngineOptions {
  readonly store: RsionStore;
  readonly config?: RsionConfig;
  readonly writeBuffer?: AsyncWriteBuffer;
  readonly maxActiveSessions?: number;
}

/**
 * Pure local Foreground Fast Path Engine (TECH_SPEC §6).
 * - ZERO network calls, ZERO cloud LLM calls, ZERO external embedding calls.
 * - Hard fail-open deadline (`config.daemon.fastPathTimeoutMs`, default 45ms).
 * - Orchestrates `SessionContextResolver`, `ContextInjector`, `ActionInterceptor`, and `TelemetryRecorder`.
 */
export class FastPathEngine {
  readonly store: RsionStore;
  readonly config: RsionConfig;
  readonly writeBuffer: AsyncWriteBuffer;
  readonly sessions: SessionRuntimeManager;

  readonly resolver: SessionContextResolver;
  readonly injector: ContextInjector;
  readonly interceptor: ActionInterceptor;
  readonly telemetry: TelemetryRecorder;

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
    this.telemetry = new TelemetryRecorder(this.writeBuffer, this.sessions);
    this.resolver = new SessionContextResolver(this.store, this.config, this.sessions, this.telemetry);
    this.injector = new ContextInjector(this.store, this.telemetry);
    this.interceptor = new ActionInterceptor(this.store, this.telemetry);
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

  // ==================== PUBLIC FAST PATH HANDLERS ====================

  onSessionStart(req: SessionStartRequest, meta?: PolicyRequestMeta): SessionStartResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.resolver.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.capability.hostId,
        backboneModel: req.capability.backboneModel,
        policyHints: req.policyHints,
        explicitPolicyKey: req.policyKey,
        capability: req.capability,
        meta
      });

      const paused = this.isPaused(session.projectId);
      if (performance.now() <= deadline) {
        this.injector.lockSessionL0(session, paused);
      }

      this.telemetry.enqueueEvents(
        session.episodeId,
        session.projectId,
        [
          {
            type: "SessionLifecycle",
            phase: "start",
            sessionId: session.sessionId,
            timestamp: Date.now(),
            scope: session.scope,
            policyKey: session.policyKey,
            capability: session.capability
          }
        ],
        session.scope.workspaceRoot
      );

      return {
        sessionId: session.sessionId,
        episodeId: session.episodeId,
        scope: session.scope,
        policyKey: session.policyKey,
        warmStart: paused ? undefined : session.lockedL0,
        dynamicTools: paused ? [] : [...session.frozenDynamicTools],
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
      const session = this.resolver.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      session.intentTurnCount += 1;
      const redactedText = redactText(req.text, { workspaceRoot: session.scope.workspaceRoot });
      const steeringSignal = classifyFastPathSteering(redactedText, {
        isInitialTurn: session.intentTurnCount === 1
      });

      this.telemetry.enqueueEvents(
        session.episodeId,
        session.projectId,
        [
          {
            type: "UserIntentOrSteering",
            sessionId: session.sessionId,
            turnId: req.turnId,
            timestamp: Date.now(),
            textRedacted: redactedText,
            steeringSignal
          }
        ],
        session.scope.workspaceRoot
      );

      if (this.isPaused(session.projectId) || performance.now() > deadline) {
        return {
          steeringSignal,
          directives: [],
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      const injected = this.injector.injectL1Intent(session, redactedText, {
        dedupPerSession: req.dedupPerSession,
        alreadyRedacted: true
      });

      return {
        steeringSignal,
        directives: [...injected.directives],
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
      const session = this.resolver.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      const workspaceRoot = session.scope.workspaceRoot;
      const ignored = isIgnoredByRsionIgnore(req.params, workspaceRoot, true);
      const paramsRedacted = redactObject(req.params ?? {}, { workspaceRoot });
      const persistedParams: Record<string, unknown> = ignored
        ? { ignored: "[IGNORED_BY_RSIONIGNORE]" }
        : paramsRedacted;
      const canonicalAction = normalizeCanonicalAction(
        req.actionCategory,
        req.hostToolName,
        paramsRedacted
      );

      this.telemetry.enqueueEvents(
        session.episodeId,
        session.projectId,
        [
          {
            type: "AgentAction",
            sessionId: session.sessionId,
            turnId: req.turnId,
            actionId: req.actionId,
            timestamp: Date.now(),
            actionCategory: req.actionCategory,
            hostToolName: req.hostToolName,
            canonicalAction,
            paramsRedacted: persistedParams
          }
        ],
        workspaceRoot
      );

      if (this.isPaused(session.projectId) || performance.now() > deadline) {
        return {
          decision: "allow",
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      const rawCommandText = extractRawCommandText(req.params);
      const serializedParams = JSON.stringify(paramsRedacted);
      const inspectText = [canonicalAction, rawCommandText, serializedParams].filter(Boolean).join(" ");

      return this.interceptor.evaluatePreAction(session, {
        actionCategory: req.actionCategory,
        canonicalAction,
        rawCommandText,
        inspectText,
        deadlineMs: deadline,
        startMs: start
      });
    } catch {
      return {
        decision: "allow",
        elapsedMs: Number((performance.now() - start).toFixed(3)),
        failOpen: true
      };
    }
  }

  onPostAction(req: PostActionRequest): PostActionResponse {
    const start = performance.now();
    const deadline = start + this.config.daemon.fastPathTimeoutMs;

    try {
      const session = this.resolver.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: req.hostId
      });

      const workspaceRoot = session.scope.workspaceRoot;
      const ignored = isIgnoredByRsionIgnore(req.params, workspaceRoot, false);
      const redactedOutput = ignored
        ? "[IGNORED_BY_RSIONIGNORE]"
        : redactText(req.outputText, { workspaceRoot });
      const rawTokens = estimateTokens(redactedOutput);
      const canonicalAction = normalizeCanonicalAction(
        req.actionCategory,
        req.hostToolName,
        req.params
      );
      const rawCommandText = extractRawCommandText(req.params);
      const shellRuntimeErr =
        !ignored &&
        req.actionCategory === "shell" &&
        req.status === "ok" &&
        (req.exitCode === undefined || req.exitCode === 0) &&
        detectUnflaggedShellRuntimeError(req.params, redactedOutput);
      const effectiveStatus: PostActionRequest["status"] =
        req.status === "timeout"
          ? "timeout"
          : req.status === "error" || (req.exitCode !== undefined && req.exitCode !== 0) || shellRuntimeErr
            ? "error"
            : "ok";

      let errorSignature: PostActionResponse["errorSignature"];
      let rescue: PostActionResponse["rescue"];
      let transform: PostActionResponse["transform"];

      if (performance.now() <= deadline && !ignored) {
        const evaluated = this.interceptor.evaluateRescueAndFilter(
          session,
          req.actionCategory,
          canonicalAction,
          rawCommandText,
          effectiveStatus,
          req.exitCode,
          redactedOutput,
          rawTokens,
          this.isPaused(session.projectId)
        );
        errorSignature = evaluated.errorSignature;
        rescue = evaluated.rescue;
        transform = evaluated.transform;

        // Live Skill coverage step tracker
        const paramsStr = req.params ? JSON.stringify(redactObject(req.params, { workspaceRoot })) : "";
        this.telemetry.updateSkillCoverage(
          session,
          req.turnId,
          canonicalAction,
          paramsStr,
          effectiveStatus === "ok" && (req.exitCode === undefined || req.exitCode === 0)
        );
      }

      const snippetMaxChars = 2400;
      const fullSnippetSource = transform?.transformedOutput ?? redactedOutput;
      const snippet =
        fullSnippetSource.length <= snippetMaxChars
          ? fullSnippetSource
          : `${fullSnippetSource.slice(0, 1150)}\n...[truncated ${fullSnippetSource.length - 2340} chars]...\n${fullSnippetSource.slice(-1190)}`;

      this.telemetry.enqueueEvents(
        session.episodeId,
        session.projectId,
        [
          {
            type: "EnvironmentObservation",
            sessionId: session.sessionId,
            turnId: req.turnId,
            actionId: req.actionId,
            timestamp: Date.now(),
            status: effectiveStatus,
            exitCode: req.exitCode,
            httpStatus: req.httpStatus,
            errorSignature,
            outputSnippetRedacted: snippet,
            rawTokenCount: rawTokens,
            filteredTokenCount: transform ? estimateTokens(transform.transformedOutput) : undefined,
            domOrStateHash: req.domOrStateHash
          }
        ],
        workspaceRoot
      );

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
      const session = this.resolver.ensureSessionRuntime({
        sessionId: req.sessionId,
        scopeInput: req.scopeInput,
        hostId: "llm-proxy",
        backboneModel: req.backboneModel,
        policyHints: req.policyHints,
        capability,
        meta
      });

      const paused = this.isPaused(session.projectId);
      this.injector.lockSessionL0(session, paused);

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

      if (paused || performance.now() > deadline) {
        return {
          sessionId: session.sessionId,
          episodeId: session.episodeId,
          l0Locked: paused ? undefined : session.lockedL0?.content,
          ledgerReplays,
          toolDecorations: {},
          elapsedMs: Number((performance.now() - start).toFixed(3)),
          failOpen: performance.now() > deadline
        };
      }

      // 2. Per-session de-duped L1 context for latest user turn (skipped when caller omits latestUserText)
      let l1Context: string | undefined;
      if (req.latestUserText && req.latestUserText.trim().length > 0) {
        const injected = this.injector.injectL1Intent(session, req.latestUserText, {
          dedupPerSession: true
        });
        l1Context = injected.formattedL1Context;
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
        const evaluated = this.interceptor.evaluateRescueAndFilter(
          session,
          toolRes.actionCategory,
          canonical,
          "",
          toolRes.status,
          undefined,
          redacted,
          rawTokens,
          paused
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
    return this.telemetry.recordProxyDecorations(sessionId, entries);
  }

  /**
   * Handles context compaction (`POST /v1/fastpath/compact`):
   * resets per-session L1 de-dup set (re-seeded with L0 assetIds) so relevant L1 assets
   * re-inject cleanly post-compaction while preserving byte-identical L0 anchor text.
   */
  onCompact(req: CompactRequest): CompactResponse {
    return this.resolver.handleCompact(req);
  }

  /** Executes a promoted ScriptedTool strictly validated via `@rsion/security` and `execFile(shell: false)`. */
  async executeTool(
    assetId: string,
    req: ScriptedToolExecuteRequest,
    opts: { allowLoopbackHttp?: boolean } = {}
  ): Promise<ScriptedToolExecuteResponse> {
    const session = this.resolver.ensureSessionRuntime({ sessionId: req.sessionId });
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
