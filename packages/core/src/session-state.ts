import type {
  DynamicToolPublishDirective,
  PolicyKey,
  ProjectScope,
  SubstrateCapabilityProfile,
  WarmStartPacketDirective
} from "@rsion/uhal";

export interface ActiveSkillCoverageTracker {
  readonly skillId: string;
  readonly slug: string;
  readonly assetVersion: number;
  readonly interventionId: string;
  readonly steps: ReadonlyArray<{
    readonly stepId: string;
    readonly order: number;
    readonly matchHints: readonly string[];
    readonly required: boolean;
  }>;
  readonly stepStates: Map<string, "followed" | "skipped" | "failed">;
  lastSerializedCoverage?: string;
}

export interface SessionRuntimeState {
  readonly sessionId: string;
  episodeId: string;
  projectId: string;
  hostId: string;
  backboneModel?: string;
  scope: ProjectScope;
  policyKey: PolicyKey;
  capability: SubstrateCapabilityProfile;
  /** True once L0 has been evaluated and locked for this session (even if locked empty). */
  l0Locked: boolean;
  /** Session-locked byte-identical L0 WarmStartPacket (never mutated mid-session). */
  lockedL0?: WarmStartPacketDirective;
  lockedL0Hash?: string;
  /** Per-session L1 de-dup set (cleared only when `compact` fires). */
  readonly injectedL1AssetIds: Set<string>;
  /** Frozen dynamic tools published at session-start (never mutated mid-session). */
  frozenDynamicTools: DynamicToolPublishDirective[];
  /** Live instruction-level Skill step coverage trackers. */
  readonly activeSkillTrackers: Map<string, ActiveSkillCoverageTracker>;
  /** Bounded per-session Proxy Decoration Replay LRU (max 512 entries). */
  readonly proxyDecorations: Map<string, string>;
  /** Count of user intent turns observed in this runtime session (used to disambiguate initial prompts). */
  intentTurnCount: number;
  lastAccessAt: number;
}

const MAX_PROXY_DECORATIONS_PER_SESSION = 512;

/**
 * Bounded LRU in-memory session runtime map (max 256 active sessions per TECH_SPEC §6.2).
 * Holds authoritative session-locked L0, per-session L1 de-dup sets, frozen dynamic tools,
 * and active skill coverage trackers with zero SQLite blocking on the hot path.
 */
export class SessionRuntimeManager {
  private readonly sessions = new Map<string, SessionRuntimeState>();
  private readonly maxSessions: number;

  constructor(maxSessions = 256) {
    this.maxSessions = Math.max(16, maxSessions);
  }

  get(sessionId: string): SessionRuntimeState | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    // Refresh LRU recency
    this.sessions.delete(sessionId);
    state.lastAccessAt = Date.now();
    this.sessions.set(sessionId, state);
    return state;
  }

  set(state: SessionRuntimeState): void {
    if (this.sessions.has(state.sessionId)) {
      this.sessions.delete(state.sessionId);
    } else if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessions.delete(oldestKey);
      }
    }
    state.lastAccessAt = Date.now();
    this.sessions.set(state.sessionId, state);
  }

  delete(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  size(): number {
    return this.sessions.size;
  }

  clearL1Dedup(sessionId: string): number {
    const state = this.get(sessionId);
    if (!state) return 0;
    const count = state.injectedL1AssetIds.size;
    state.injectedL1AssetIds.clear();
    return count;
  }

  recordProxyDecorations(
    sessionId: string,
    entries: readonly { fingerprint: string; decoratedJson: string }[]
  ): void {
    const state = this.get(sessionId);
    if (!state) return;
    for (const e of entries) {
      if (state.proxyDecorations.has(e.fingerprint)) {
        state.proxyDecorations.delete(e.fingerprint);
      } else if (state.proxyDecorations.size >= MAX_PROXY_DECORATIONS_PER_SESSION) {
        const oldest = state.proxyDecorations.keys().next().value;
        if (oldest !== undefined) {
          state.proxyDecorations.delete(oldest);
        }
      }
      state.proxyDecorations.set(e.fingerprint, e.decoratedJson);
    }
  }
}
