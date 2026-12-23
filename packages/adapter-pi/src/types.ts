import type { Static, TSchema } from "typebox";

/**
 * Structural interfaces matching `@earendil-works/pi-coding-agent@^1.11.0` so `@rsion/adapter-pi`
 * compiles and runs without forcing `@earendil-works/pi-coding-agent` as a hard runtime dependency,
 * while `conformance.test.ts` enforces strict compile-time assignability to real `ExtensionFactory`
 * and `ExtensionAPI` types.
 */

export interface PiTextContent {
  type: "text";
  text: string;
  textSignature?: string;
}

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type PiContentBlock = PiTextContent | PiImageContent;

export interface PiUIContext {
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface PiReadonlySessionManager {
  getSessionId(): string;
  getCwd(): string;
}

export interface PiExtensionContext {
  cwd: string;
  sessionManager: PiReadonlySessionManager;
  model?: { id?: string; provider?: string } | undefined;
  ui?: PiUIContext;
}

export interface PiSessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface PiBeforeAgentStartEvent {
  type: "before_agent_start";
  readonly systemPrompt: string;
}

export interface PiBeforeAgentStartResult {
  systemPrompt?: string;
}

export interface PiInputEvent {
  type: "input";
  text: string;
  images?: PiImageContent[];
  source: "interactive" | "rpc" | "extension";
}

export type PiInputEventResult =
  | { action: "continue" }
  | { action: "transform"; text: string; images?: PiImageContent[] }
  | { action: "handled" };

export interface PiToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: object;
}

export interface PiToolCallEventResult {
  block?: boolean;
  reason?: string;
}

export interface PiToolResultEvent {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  content: PiContentBlock[];
  structuredContent?: unknown;
  isError: boolean;
}

export interface PiToolResultEventResult {
  content?: PiContentBlock[];
  structuredContent?: undefined;
  isError?: boolean;
}

export interface PiSessionCompactEvent {
  type: "session_compact";
  reason: "manual" | "threshold" | "overflow";
}

export interface PiSessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
}

export interface PiToolResult<TDetails = unknown> {
  content: PiContentBlock[];
  details: TDetails;
}

export interface PiToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiExtensionContext
  ): Promise<PiToolResult<TDetails>>;
}

export interface PiCommandOptions {
  description?: string;
  handler: (args: string, ctx: PiExtensionContext) => Promise<void>;
}

export interface PiExtensionAPI {
  on(
    event: "session_start",
    handler: (event: PiSessionStartEvent, ctx: PiExtensionContext) => Promise<void> | void
  ): () => void;
  on(
    event: "before_agent_start",
    handler: (
      event: PiBeforeAgentStartEvent,
      ctx: PiExtensionContext
    ) => Promise<PiBeforeAgentStartResult | void> | PiBeforeAgentStartResult | void
  ): () => void;
  on(
    event: "input",
    handler: (
      event: PiInputEvent,
      ctx: PiExtensionContext
    ) => Promise<PiInputEventResult | void> | PiInputEventResult | void
  ): () => void;
  on(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext
    ) => Promise<PiToolCallEventResult | void> | PiToolCallEventResult | void
  ): () => void;
  on(
    event: "tool_result",
    handler: (
      event: PiToolResultEvent,
      ctx: PiExtensionContext
    ) => Promise<PiToolResultEventResult | void> | PiToolResultEventResult | void
  ): () => void;
  on(
    event: "session_compact",
    handler: (event: PiSessionCompactEvent, ctx: PiExtensionContext) => Promise<void> | void
  ): () => void;
  on(
    event: "session_shutdown",
    handler: (event: PiSessionShutdownEvent, ctx: PiExtensionContext) => Promise<void> | void
  ): () => void;
  registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(
    tool: PiToolDefinition<TParams, TDetails>
  ): void;
  registerCommand(name: string, options: PiCommandOptions): void;
}
