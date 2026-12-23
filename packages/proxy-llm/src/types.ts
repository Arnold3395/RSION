import type { RsionClient, RsionClientOptions } from "@rsion/sdk-ts";
import type { ActionCategory, PolicyHints, ScopeResolveInput } from "@rsion/uhal";

export type LlmProviderKind = "openai" | "anthropic" | "gemini";

export type LlmEndpointKind =
  | "openai_chat"
  | "openai_responses"
  | "anthropic_messages"
  | "gemini_generate"
  | "passthrough";

export interface ProxyUpstreamsConfig {
  openai: string;
  anthropic: string;
  gemini: string;
}

export const DEFAULT_PROXY_UPSTREAMS: Readonly<ProxyUpstreamsConfig> = Object.freeze({
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com"
});

export interface LlmProxyLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface LlmProxyServerOptions {
  /** Must remain loopback (`127.0.0.1` default). Non-loopback hosts are rejected. */
  host?: string;
  /** Port to listen on (default `19420`; pass `0` for an ephemeral test port). */
  port?: number;
  /** Upstream base URLs per provider. */
  upstreams?: Partial<ProxyUpstreamsConfig>;
  /**
   * SSRF guard: disabled by default (`false`).
   * Only when explicitly set to `true` will the proxy honor `X-RSION-Upstream` overrides
   * (still restricted by protocol & host allowlist checks).
   */
  allowUpstreamHeaderOverride?: boolean;
  /**
   * Optional extra hostnames permitted for upstream forwarding (in addition to configured
   * upstream hostnames and standard provider hosts).
   */
  allowedUpstreamHosts?: string[];
  /** Default projectId when callers do not pass `X-RSION-Project` or workspace context. */
  defaultProjectId?: string;
  /** Pre-constructed `RsionClient` for daemon calls. */
  client?: RsionClient;
  /** Options used to construct an internal `RsionClient` when `client` is omitted. */
  clientOptions?: RsionClientOptions;
  /** Fast Path fail-open timeout in ms (default `45`). */
  fastPathTimeoutMs?: number;
  /** Maximum JSON request body size eligible for decoration (default `10 * 1024 * 1024` = 10MB). */
  maxDecorateBodyBytes?: number;
  /** Max ledger entries cached locally per session (default `512`). */
  maxLedgerEntriesPerSession?: number;
  /** Max active sessions cached locally in LRU (default `256`). */
  maxCachedSessions?: number;
  /** Optional diagnostic logger (never receives auth headers or query strings). */
  logger?: LlmProxyLogger;
}

export interface LlmProxyServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly envLines: Readonly<Record<string, string>>;
  /** Clears local in-memory ledger cache (useful for testing daemon-backed ledger replay). */
  clearLocalLedger(): void;
  close(): Promise<void>;
}

export interface ResolvedProxyRoute {
  provider: LlmProviderKind;
  endpointKind: LlmEndpointKind;
  upstreamUrl: URL;
  subpath: string;
  isStreamingHint: boolean;
}

export interface ExtractedToolResultCandidate {
  fingerprint: string;
  actionCategory: ActionCategory;
  hostToolName: string;
  status: "ok" | "error" | "timeout" | "blocked";
  outputText: string;
  /** Original message index (for OpenAI Chat/Responses) or block/part index (for Anthropic/Gemini). */
  messageIndex: number;
  subIndex?: number;
}

export interface DerivedSessionContext {
  sessionId: string;
  projectId: string;
  scopeInput: ScopeResolveInput;
  policyHints?: PolicyHints;
  backboneModel?: string;
}

export interface ExtractedToolCall {
  id: string;
  name: string;
  argumentsRaw: string;
  args: Record<string, unknown>;
}

export interface ExtractedUsageMetrics {
  model?: string;
  responseId?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

export interface TelemetryTapSummary {
  usage: ExtractedUsageMetrics;
  toolCalls: ExtractedToolCall[];
  assistantTextPreview: string;
}
