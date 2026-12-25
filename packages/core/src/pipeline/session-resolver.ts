import { compareDriftAnchors, isManifestDriftSensitiveAsset, resolveProjectScope } from "@rsion/scope";
import { assertPolicyKeyAllowed, resolvePolicyKey } from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import {
  generateId,
  type CompactRequest,
  type CompactResponse,
  type DynamicToolPublishDirective,
  type PolicyHints,
  type PolicyKey,
  type RsionConfig,
  type ScopeResolveInput,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import type { SessionRuntimeManager, SessionRuntimeState } from "../session-state.js";
import type { TelemetryRecorder } from "./telemetry-recorder.js";

export interface PolicyRequestMeta {
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly trustedControlApi?: boolean;
}

/**
 * Pipeline Stage 1: Resolves authoritative project scope, EvoPrivacy `PolicyKey`,
 * persisted SQLite session hydration, frozen `DynamicToolPublish` set, and compact L1 dedup re-seeding.
 */
export class SessionContextResolver {
  constructor(
    private readonly store: RsionStore,
    private readonly config: RsionConfig,
    private readonly sessions: SessionRuntimeManager,
    private readonly telemetry: TelemetryRecorder
  ) {}

  resolveAuthoritativePolicyKey(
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

  buildDynamicTools(projectId: string, policyKey: PolicyKey): DynamicToolPublishDirective[] {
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

  ensureSessionRuntime(params: {
    sessionId: string;
    scopeInput?: ScopeResolveInput;
    hostId?: string;
    backboneModel?: string;
    policyHints?: PolicyHints;
    explicitPolicyKey?: PolicyKey;
    capability?: SubstrateCapabilityProfile;
    meta?: PolicyRequestMeta;
  }): SessionRuntimeState {
    const incomingModel =
      params.backboneModel?.trim() || params.scopeInput?.backboneModel?.trim() || undefined;
    const existing = this.sessions.get(params.sessionId);
    if (existing) {
      if (!existing.backboneModel && incomingModel) {
        existing.backboneModel = incomingModel;
        existing.scope = {
          ...existing.scope,
          driftAnchors: { ...existing.scope.driftAnchors, "model:backbone": incomingModel }
        };
        this.store.updateSessionBackboneModel(existing.sessionId, existing.episodeId, incomingModel);
      }
      return existing;
    }

    // Check SQLite for persisted session (e.g., daemon restarted mid-session).
    const persisted = this.store.getSession(params.sessionId);
    if (persisted) {
      const resolvedBackbone = persisted.backboneModel ?? incomingModel;
      const ep =
        this.store.getActiveEpisodeForSession(persisted.sessionId) ??
        this.store.createEpisode({
          sessionId: persisted.sessionId,
          projectId: persisted.projectId,
          hostId: persisted.hostId,
          backboneModel: resolvedBackbone,
          policyKey: persisted.policyKey
        });
      if (resolvedBackbone && (!persisted.backboneModel || !ep.backboneModel)) {
        this.store.updateSessionBackboneModel(persisted.sessionId, ep.episodeId, resolvedBackbone);
      }
      const proj = this.store.getProject(persisted.projectId);
      const baseAnchors = { ...(proj?.driftAnchors ?? {}) };
      if (resolvedBackbone) {
        baseAnchors["model:backbone"] = resolvedBackbone;
      } else {
        delete baseAnchors["model:backbone"];
      }
      const scope = {
        projectId: persisted.projectId,
        resolverType: (proj?.resolverType ?? "session_cluster") as SessionRuntimeState["scope"]["resolverType"],
        workspaceRoot: proj?.workspaceRoot,
        subScope: proj?.subScope,
        driftAnchors: baseAnchors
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

      // Seed L1 de-dup with ALL persisted L0 assetIds so L0 assets never duplicate into L1 after restart.
      const seededL1Dedup = new Set<string>(persisted.l0AssetIds);

      const state: SessionRuntimeState = {
        sessionId: persisted.sessionId,
        episodeId: ep.episodeId,
        projectId: persisted.projectId,
        hostId: persisted.hostId,
        backboneModel: resolvedBackbone,
        scope,
        policyKey: persisted.policyKey,
        capability: persisted.capability,
        l0Locked: hasLockedL0,
        lockedL0,
        lockedL0Hash: persisted.l0SnapshotHash,
        injectedL1AssetIds: seededL1Dedup,
        frozenDynamicTools: this.buildDynamicTools(persisted.projectId, persisted.policyKey),
        activeSkillTrackers: new Map(),
        proxyDecorations: new Map(),
        intentTurnCount: 0,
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

    // Live runtime Drift-Triggered Plasticity check BEFORE upsertSession overwrites project driftAnchors:
    // if manifest/schema anchors drifted, unfreeze affected non-pinned non-preference assets -> suspect.
    const existingProj = this.store.getProject(scope.projectId);
    if (
      existingProj &&
      Object.keys(existingProj.driftAnchors).length > 0 &&
      compareDriftAnchors(existingProj.driftAnchors, scope.driftAnchors).hasEnvironmentDrift
    ) {
      const assets = this.store.listAssets({
        projectId: scope.projectId,
        includeMuted: false,
        limit: 500
      });
      let markedAnySuspect = false;
      for (const asset of assets) {
        if (
          asset.pinned ||
          (asset.status !== "active" &&
            asset.status !== "proven" &&
            asset.status !== "scripted_tool")
        ) {
          continue;
        }
        if (!isManifestDriftSensitiveAsset(asset)) {
          continue;
        }
        if (Object.keys(asset.driftAnchorSnapshot).length === 0) continue;
        if (compareDriftAnchors(asset.driftAnchorSnapshot, scope.driftAnchors).hasEnvironmentDrift) {
          this.store.updateAssetStatus(asset.assetId, "suspect");
          markedAnySuspect = true;
        }
      }
      if (markedAnySuspect) {
        this.store.hotCache.invalidate(scope.projectId);
      }
    }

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
        backboneModel: incomingModel,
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
      intentTurnCount: 0,
      lastAccessAt: Date.now()
    };
    this.sessions.set(state);
    return state;
  }

  handleCompact(req: CompactRequest): CompactResponse {
    const session = this.sessions.get(req.sessionId);
    const persisted = session ? undefined : this.store.getSession(req.sessionId);
    const l0Ids = session?.lockedL0?.assetIds ?? persisted?.l0AssetIds ?? [];
    const l0IdSet = new Set(l0Ids);

    let clearedL1DedupCount = 0;
    if (session) {
      for (const id of session.injectedL1AssetIds) {
        if (!l0IdSet.has(id)) clearedL1DedupCount++;
      }
      session.injectedL1AssetIds.clear();
      for (const id of l0Ids) {
        session.injectedL1AssetIds.add(id);
      }

      this.telemetry.enqueueEvents(
        session.episodeId,
        session.projectId,
        [
          {
            type: "SessionLifecycle",
            phase: "compact",
            sessionId: session.sessionId,
            timestamp: Date.now(),
            scope: session.scope,
            policyKey: session.policyKey,
            capability: session.capability
          }
        ],
        session.scope.workspaceRoot
      );
    }

    const l0AnchorText = session?.lockedL0?.content ?? persisted?.l0SnapshotText ?? "";
    return {
      ok: true,
      l0AnchorText,
      clearedL1DedupCount
    };
  }
}
