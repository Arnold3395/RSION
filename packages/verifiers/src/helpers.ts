import {
  generateId,
  type AgentActionEvent,
  type EnvironmentObservationEvent,
  type ExternalOutcomeEvent,
  type OutcomeStatus,
  type UserIntentOrSteeringEvent
} from "@rsion/uhal";
import type { EpisodeBundle, VerifierContext } from "./types.js";

export interface ActionObservationPair {
  readonly actionId: string;
  readonly action?: AgentActionEvent;
  readonly observation?: EnvironmentObservationEvent;
  readonly seqIndex: number;
}

/** Pairs AgentAction and EnvironmentObservation events chronologically by actionId. */
export function pairActionsAndObservations(episode: EpisodeBundle): ActionObservationPair[] {
  const byActionId = new Map<
    string,
    { action?: AgentActionEvent; observation?: EnvironmentObservationEvent; seqIndex: number }
  >();
  const orderedIds: string[] = [];

  for (let i = 0; i < episode.events.length; i++) {
    const ev = episode.events[i]!;
    if (ev.type === "AgentAction") {
      let entry = byActionId.get(ev.actionId);
      if (!entry) {
        entry = { seqIndex: i };
        byActionId.set(ev.actionId, entry);
        orderedIds.push(ev.actionId);
      }
      entry.action = ev;
    } else if (ev.type === "EnvironmentObservation") {
      let entry = byActionId.get(ev.actionId);
      if (!entry) {
        entry = { seqIndex: i };
        byActionId.set(ev.actionId, entry);
        orderedIds.push(ev.actionId);
      }
      entry.observation = ev;
    }
  }

  return orderedIds.map((actionId) => {
    const entry = byActionId.get(actionId)!;
    return {
      actionId,
      action: entry.action,
      observation: entry.observation,
      seqIndex: entry.seqIndex
    };
  });
}

export function extractCommandString(action?: AgentActionEvent): string {
  if (!action) return "";
  const p = action.paramsRedacted;
  if (typeof p["command"] === "string") return p["command"];
  if (typeof p["cmd"] === "string") return p["cmd"];
  if (Array.isArray(p["argv"])) {
    return p["argv"].filter((x): x is string => typeof x === "string").join(" ");
  }
  return "";
}

export function extractFilePath(action?: AgentActionEvent): string | undefined {
  if (!action) return undefined;
  const p = action.paramsRedacted;
  for (const key of ["file_path", "filePath", "path", "targetPath", "filename", "file"]) {
    const val = p[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export function getUserIntentEvents(episode: EpisodeBundle): UserIntentOrSteeringEvent[] {
  return episode.events.filter(
    (ev): ev is UserIntentOrSteeringEvent => ev.type === "UserIntentOrSteering"
  );
}

/** Lightweight local friction estimate matching TECH_SPEC §9.1 when `episode.frictionScore` is omitted. */
export function estimateEpisodeFriction(episode: EpisodeBundle): number {
  if (typeof episode.frictionScore === "number" && Number.isFinite(episode.frictionScore)) {
    return Math.max(0, Math.min(100, episode.frictionScore));
  }

  let score = 0;
  let actionCount = 0;
  let hasError = false;
  let hasRecovery = false;
  let hasCorrection = false;
  let hasNoisyObs = false;

  for (const ev of episode.events) {
    if (ev.type === "AgentAction") {
      actionCount += 1;
    } else if (ev.type === "EnvironmentObservation") {
      if (ev.status === "error" || ev.status === "timeout" || (ev.exitCode !== undefined && ev.exitCode !== 0)) {
        hasError = true;
      } else if (hasError && ev.status === "ok") {
        hasRecovery = true;
      }
      if (ev.rawTokenCount > 3000) {
        hasNoisyObs = true;
      }
    } else if (ev.type === "UserIntentOrSteering") {
      if (ev.steeringSignal === "correction" || ev.steeringSignal === "abort_retry") {
        hasCorrection = true;
      }
    }
  }

  if (hasError || hasRecovery) score += 40;
  if (hasCorrection) score += 50;
  if (actionCount >= 5) score += 30;
  if (hasNoisyObs) score += 25;

  return Math.min(100, score);
}

export function createOutcomeEvent(
  episode: EpisodeBundle,
  verifierId: string,
  outcome: OutcomeStatus,
  confidence: number,
  evidence: Record<string, unknown>,
  ctx?: VerifierContext
): ExternalOutcomeEvent {
  const clampedConfidence = Math.max(0, Math.min(1, Number(confidence.toFixed(4))));
  return {
    eventId: generateId("out"),
    type: "ExternalOutcome",
    sessionId: episode.sessionId,
    episodeId: episode.episodeId,
    timestamp: ctx?.now ? ctx.now() : Date.now(),
    verifierId,
    outcome,
    confidence: clampedConfidence,
    evidence
  };
}
