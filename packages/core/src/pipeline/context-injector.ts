import { redactText } from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import { generateId, type InterventionDirective } from "@rsion/uhal";
import { packL0WarmStart, packL1IntentDirectives } from "../knapsack.js";
import type { SessionRuntimeState } from "../session-state.js";
import type { TelemetryRecorder } from "./telemetry-recorder.js";

export interface L1InjectionOutput {
  readonly directives: readonly InterventionDirective[];
  readonly formattedL1Context?: string;
}

/**
 * Pipeline Stage 2: Handles session-locked L0 WarmStartPacket generation and
 * per-session de-duplicated L1 JIT intent retrieval & injection.
 */
export class ContextInjector {
  constructor(
    private readonly store: RsionStore,
    private readonly telemetry: TelemetryRecorder
  ) {}

  lockSessionL0(session: SessionRuntimeState, paused: boolean): void {
    if (session.l0Locked || paused) return;

    session.l0Locked = true;
    const hotIndex = this.store.hotCache.getOrBuild(session.projectId);
    const packed = packL0WarmStart(hotIndex.l0Candidates, session.policyKey, session.capability);
    if (!packed.directive) {
      // Persist empty L0 lock so daemon restarts keep the session locked empty (preserving KV prefix cache).
      this.telemetry.enqueueSessionL0({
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

    // Seed L1 de-dup set with ALL L0 assetIds so L0 items never duplicate into L1.
    for (const assetId of packed.assetIds) {
      session.injectedL1AssetIds.add(assetId);
    }

    this.telemetry.enqueueSessionL0({
      sessionId: session.sessionId,
      text: packed.directive.content,
      hash: packed.hash ?? "",
      assetIds: [...packed.assetIds],
      tokens: packed.estimatedTokens
    });

    const now = Date.now();
    for (const assetId of packed.assetIds) {
      const asset = hotIndex.l0Candidates.find((a) => a.assetId === assetId);
      this.telemetry.enqueueIntervention({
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
      });
    }
  }

  injectL1Intent(
    session: SessionRuntimeState,
    rawText: string,
    opts: { dedupPerSession?: boolean; alreadyRedacted?: boolean } = {}
  ): L1InjectionOutput {
    const queryText = opts.alreadyRedacted
      ? rawText
      : redactText(rawText, { workspaceRoot: session.scope.workspaceRoot });
    if (!queryText.trim()) {
      return { directives: [] };
    }

    const hits = this.store.searchAssets({
      projectId: session.projectId,
      policyKey: session.policyKey,
      query: queryText,
      assetTypes: ["strategy_gene", "procedural_skill", "playbook_delta"],
      limit: 30
    });

    const activeRetriever = this.store.getActiveMetaPolicy("retriever");
    const retrieverWeights = activeRetriever
      ? {
          bm25Weight:
            typeof activeRetriever.config["bm25Weight"] === "number"
              ? activeRetriever.config["bm25Weight"]
              : undefined,
          statusWeight:
            typeof activeRetriever.config["statusWeight"] === "number"
              ? activeRetriever.config["statusWeight"]
              : undefined,
          confidenceWeight:
            typeof activeRetriever.config["confidenceWeight"] === "number"
              ? activeRetriever.config["confidenceWeight"]
              : undefined,
          recencyWeight:
            typeof activeRetriever.config["recencyWeight"] === "number"
              ? activeRetriever.config["recencyWeight"]
              : undefined
        }
      : undefined;

    const packed = packL1IntentDirectives(hits, {
      reqPolicyKey: session.policyKey,
      capability: session.capability,
      alreadyInjectedIds: session.injectedL1AssetIds,
      dedupPerSession: opts.dedupPerSession,
      retrieverWeights
    });

    if (packed.packedAssets.length > 0) {
      const now = Date.now();
      const packetId =
        packed.directives[0]?.kind === "WarmStartPacket"
          ? packed.directives[0].interventionId
          : generateId("int");

      for (const asset of packed.packedAssets) {
        session.injectedL1AssetIds.add(asset.assetId);
        this.telemetry.enqueueIntervention({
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
        });
      }
      this.telemetry.registerSkillTrackers(session, packed.packedAssets, packetId);
    }

    return {
      directives: packed.directives,
      formattedL1Context: packed.formattedL1Context
    };
  }
}
