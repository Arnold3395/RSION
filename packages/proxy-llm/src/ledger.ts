/**
 * Bounded per-session Decoration Replay Ledger cache (TECH_SPEC §11.5).
 *
 * Stores exact serialized JSON of decorated message content / parts keyed by
 * `(sessionId, fingerprint)` where `fingerprint` is computed using the client's
 * ORIGINAL message index before any L0 system message insertion.
 */
export class ProxyLedgerCache {
  private readonly maxSessions: number;
  private readonly maxEntriesPerSession: number;
  private readonly sessions = new Map<string, Map<string, string>>();
  private readonly responseToSession = new Map<string, string>();
  private readonly maxResponseMappings = 1024;
  private readonly turnCounters = new Map<string, number>();

  constructor(maxSessions = 256, maxEntriesPerSession = 512) {
    this.maxSessions = Math.max(1, maxSessions);
    this.maxEntriesPerSession = Math.max(1, maxEntriesPerSession);
  }

  private touchSession(sessionId: string): Map<string, string> {
    let sessionMap = this.sessions.get(sessionId);
    if (sessionMap) {
      // Refresh LRU order
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, sessionMap);
      return sessionMap;
    }

    if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessions.delete(oldestKey);
        this.turnCounters.delete(oldestKey);
      }
    }

    sessionMap = new Map<string, string>();
    this.sessions.set(sessionId, sessionMap);
    return sessionMap;
  }

  get(sessionId: string, fingerprint: string): string | undefined {
    const sessionMap = this.sessions.get(sessionId);
    if (!sessionMap) return undefined;
    const val = sessionMap.get(fingerprint);
    if (val === undefined) return undefined;
    // Refresh entry LRU order
    sessionMap.delete(fingerprint);
    sessionMap.set(fingerprint, val);
    return val;
  }

  set(sessionId: string, fingerprint: string, decoratedJson: string): void {
    const sessionMap = this.touchSession(sessionId);
    if (sessionMap.has(fingerprint)) {
      sessionMap.delete(fingerprint);
    } else if (sessionMap.size >= this.maxEntriesPerSession) {
      const oldestFp = sessionMap.keys().next().value;
      if (oldestFp !== undefined) {
        sessionMap.delete(oldestFp);
      }
    }
    sessionMap.set(fingerprint, decoratedJson);
  }

  setMany(sessionId: string, entries: ReadonlyArray<{ fingerprint: string; decoratedJson: string }>): void {
    for (const e of entries) {
      this.set(sessionId, e.fingerprint, e.decoratedJson);
    }
  }

  /** Merges daemon-returned `ledgerReplays` into the local cache and returns combined lookup map. */
  mergeReplays(
    sessionId: string,
    fingerprints: readonly string[],
    daemonReplays: Readonly<Record<string, string>>
  ): Map<string, string> {
    const merged = new Map<string, string>();
    for (const fp of fingerprints) {
      const local = this.get(sessionId, fp);
      if (local !== undefined) {
        merged.set(fp, local);
      } else {
        const remote = daemonReplays[fp];
        if (remote !== undefined) {
          this.set(sessionId, fp, remote);
          merged.set(fp, remote);
        }
      }
    }
    return merged;
  }

  nextTurnId(sessionId: string): string {
    const next = (this.turnCounters.get(sessionId) ?? 0) + 1;
    this.turnCounters.set(sessionId, next);
    return `turn_${next}`;
  }

  /** Associates an OpenAI Responses API `response.id` with its RSION `sessionId`. */
  rememberResponseSession(responseId: string, sessionId: string): void {
    if (!responseId || !sessionId) return;
    if (this.responseToSession.has(responseId)) {
      this.responseToSession.delete(responseId);
    } else if (this.responseToSession.size >= this.maxResponseMappings) {
      const oldest = this.responseToSession.keys().next().value;
      if (oldest !== undefined) {
        this.responseToSession.delete(oldest);
      }
    }
    this.responseToSession.set(responseId, sessionId);
  }

  lookupSessionByResponseId(responseId: string): string | undefined {
    return this.responseToSession.get(responseId);
  }

  clear(): void {
    this.sessions.clear();
    this.responseToSession.clear();
    this.turnCounters.clear();
  }
}
