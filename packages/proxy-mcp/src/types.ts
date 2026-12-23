import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { RsionClient, RsionClientOptions } from "@rsion/sdk-ts";
import type { PolicyHints, ScopeResolveInput } from "@rsion/uhal";
import { z } from "zod";

export const NamespaceModeSchema = z.enum(["auto", "always", "none"]);
export type NamespaceMode = z.infer<typeof NamespaceModeSchema>;

export const StdioUpstreamConfigSchema = z.object({
  name: z.string().min(1).max(64),
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  enabled: z.boolean().default(true)
});
export type StdioUpstreamConfig = z.infer<typeof StdioUpstreamConfigSchema>;

export const StreamableHttpUpstreamConfigSchema = z.object({
  name: z.string().min(1).max(64),
  transport: z.literal("streamable-http"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true)
});
export type StreamableHttpUpstreamConfig = z.infer<typeof StreamableHttpUpstreamConfigSchema>;

export const SseUpstreamConfigSchema = z.object({
  name: z.string().min(1).max(64),
  transport: z.literal("sse"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true)
});
export type SseUpstreamConfig = z.infer<typeof SseUpstreamConfigSchema>;

export const UpstreamServerConfigSchema = z.discriminatedUnion("transport", [
  StdioUpstreamConfigSchema,
  StreamableHttpUpstreamConfigSchema,
  SseUpstreamConfigSchema
]);
export type UpstreamServerConfig = z.infer<typeof UpstreamServerConfigSchema>;

export const McpGatewayConfigSchema = z.object({
  namespaceMode: NamespaceModeSchema.default("auto"),
  projectId: z.string().optional(),
  cwd: z.string().optional(),
  servers: z.array(UpstreamServerConfigSchema).default([])
});
export type McpGatewayConfig = z.infer<typeof McpGatewayConfigSchema>;

/** Allows passing a pre-connected MCP Client or custom Transport (e.g. InMemoryTransport) directly. */
export interface InjectedUpstreamSpec {
  name: string;
  client?: Client;
  transport?: Transport;
}

export interface UpstreamToolRoute {
  exposedName: string;
  serverName: string;
  originalToolName: string;
  tool: Tool;
}

export interface McpGatewayOptions {
  /** Inline gateway configuration (merged with `configPath` if both given, with inline winning). */
  config?: Partial<McpGatewayConfig>;
  /** Path to `mcp-gateway.json` (defaults to `~/.rsion/mcp-gateway.json` if `loadDefaultConfig` is true). */
  configPath?: string;
  /** Override `~/.rsion` directory when resolving default `mcp-gateway.json`. */
  rsionHome?: string;
  /** When true and neither `config` nor `configPath` is provided, reads `<rsionHome>/mcp-gateway.json` if present. */
  loadDefaultConfig?: boolean;
  /** Pre-connected upstream MCP clients or custom transports (great for programmatic use & tests). */
  injectedUpstreams?: InjectedUpstreamSpec[];
  /** Override namespace collision strategy (`"auto"` default). */
  namespaceMode?: NamespaceMode;
  /** If true, fail `connect()` when any upstream fails to connect (default `false`: log to stderr and continue). */
  strictConnect?: boolean;
  /** Scope input passed to `rsiond` for project resolution. */
  scopeInput?: ScopeResolveInput;
  /** Optional policy hints passed to `rsiond`. */
  policyHints?: PolicyHints;
  /** Pre-constructed `RsionClient`. */
  client?: RsionClient;
  /** Options to construct an internal `RsionClient`. */
  clientOptions?: RsionClientOptions;
  /** Fast Path fail-open timeout in ms (default `45`). */
  fastPathTimeoutMs?: number;
  /** Diagnostic logger — MUST write to stderr, NEVER stdout! */
  logger?: (message: string) => void;
}

export interface McpHttpTransportOptions {
  /** Must remain loopback (`127.0.0.1` default). */
  host?: string;
  /** HTTP port (`19422` default; `0` for ephemeral test port). */
  port?: number;
  /** Endpoint path (`"/mcp"` default). */
  path?: string;
  /** If true, Streamable HTTP returns JSON responses instead of SSE streams when possible. */
  enableJsonResponse?: boolean;
}

export interface McpHttpServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly endpointUrl: string;
  close(): Promise<void>;
}

export interface McpConnectedSessionHandle {
  readonly sessionId: string;
  close(): Promise<void>;
}

export interface McpProxyGateway {
  /** Connects to all configured & injected upstream MCP servers and discovers their tools. */
  connect(): Promise<void>;
  /** Lists connected upstream server names. */
  getConnectedUpstreams(): string[];
  /** Lists aggregated upstream tool routes (without built-in or dynamic RSION tools). */
  getUpstreamToolRoutes(): UpstreamToolRoute[];
  /** Connects a single downstream MCP `Transport` (e.g. `StdioServerTransport` or `InMemoryTransport`). */
  connectTransport(transport: Transport, sessionId?: string): Promise<McpConnectedSessionHandle>;
  /** Starts downstream `StdioServerTransport` (all diagnostics go strictly to stderr!). */
  startStdio(sessionId?: string): Promise<McpConnectedSessionHandle>;
  /** Starts downstream loopback Streamable HTTP server (`http://127.0.0.1:19422/mcp`). */
  startHttp(options?: McpHttpTransportOptions): Promise<McpHttpServerHandle>;
  /** Closes all active downstream sessions, HTTP servers, upstream clients, and owned `RsionClient`. */
  close(): Promise<void>;
}
