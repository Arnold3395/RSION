import type { AsyncWriteBuffer, InterventionRecord } from "@rsion/storage";
import type { CanonicalEvent, CoverageStepRecord, DualLayerAsset } from "@rsion/uhal";
import type {
  ActiveSkillCoverageTracker,
  SessionRuntimeManager,
  SessionRuntimeState
} from "../session-state.js";

export function matchesSkillHint(hint: string, haystackLower: string): boolean {
  const normalized = hint.trim().toLowerCase();
  if (!normalized) return false;
  if (!normalized.includes("<") && !normalized.includes("{{")) {
    return haystackLower.includes(normalized);
  }
  const parts = normalized
    .split(/<[a-z0-9_-]+>|\{\{[a-z0-9_-]+\}\}/gi)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const totalLiteralLen = parts.reduce((acc, p) => acc + p.length, 0);
  if (totalLiteralLen < 3) return false;
  let cursor = 0;
  for (const part of parts) {
    const idx = haystackLower.indexOf(part, cursor);
    if (idx === -1) return false;
    cursor = idx + part.length;
  }
  return true;
}

/**
 * Pipeline Stage 4: Non-blocking telemetry, event persistence, L0/L1/L2 intervention
 * recording, and instruction-level skill coverage folding via `AsyncWriteBuffer`.
 */
export class TelemetryRecorder {
  constructor(
    readonly writeBuffer: AsyncWriteBuffer,
    private readonly sessions: SessionRuntimeManager
  ) {}

  enqueueEvents(
    episodeId: string,
    projectId: string,
    events: CanonicalEvent[],
    workspaceRoot?: string
  ): void {
    this.writeBuffer.enqueue({
      kind: "events",
      episodeId,
      projectId,
      workspaceRoot,
      events
    });
  }

  enqueueSessionL0(params: {
    sessionId: string;
    text: string;
    hash: string;
    assetIds: string[];
    tokens: number;
  }): void {
    this.writeBuffer.enqueue({
      kind: "session_l0",
      ...params
    });
  }

  enqueueIntervention(record: InterventionRecord): void {
    this.writeBuffer.enqueue({
      kind: "intervention",
      record
    });
  }

  enqueueObservationSnapshot(params: {
    snapshotId: string;
    projectId: string;
    sessionId: string;
    rawTextRedacted: string;
  }): void {
    this.writeBuffer.enqueue({
      kind: "observation_snapshot",
      ...params
    });
  }

  recordProxyDecorations(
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

  registerSkillTrackers(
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
        interventionId: `${interventionId}_${asset.assetId}`,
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

  updateSkillCoverage(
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
        const hit = step.matchHints.some((hint) => matchesSkillHint(hint, haystack));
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
        const serialized = JSON.stringify(updatedRecords);
        if (tracker.lastSerializedCoverage === serialized) {
          continue;
        }
        tracker.lastSerializedCoverage = serialized;
        const followedRatio = total > 0 ? Number((followed / total).toFixed(4)) : undefined;
        this.enqueueEvents(
          session.episodeId,
          session.projectId,
          [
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
          ],
          session.scope.workspaceRoot
        );
        this.writeBuffer.enqueue({
          kind: "intervention_coverage",
          interventionId: tracker.interventionId,
          followedRatio,
          coverageJson: serialized
        });
      }
    }
  }
}
