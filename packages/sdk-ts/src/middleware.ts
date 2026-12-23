import {
  SDK_L4_CAPABILITY,
  classifyToolCategory,
  generateId,
  type ActionCategory,
  type CompactResponse,
  type DynamicToolPublishDirective,
  type EpisodeCloseResponse,
  type InterventionDirective,
  type ObservationTransformDirective,
  type PolicyHints,
  type PolicyKey,
  type PostFailureRescueDirective,
  type PreActionGuardDirective,
  type ProjectScope,
  type ScopeResolveInput,
  type SteeringSignal,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";
import { redactObject, redactText, type RedactionOptions } from "@rsion/security";
import { RsionClient, type RsionClientOptions } from "./client.js";

export interface RsionMiddlewareOptions {
  /** Existing `RsionClient` instance, or client options to create one internally. */
  client?: RsionClient;
  clientOptions?: RsionClientOptions;
  /** Explicit sessionId (auto-generated if omitted). */
  sessionId?: string;
  /** Scope resolution input (cwd, explicitProjectId, url, dbDsnOrMeta, backboneModel). */
  scopeInput?: ScopeResolveInput;
  /** Optional policy hints forwarded to `rsiond`. */
  policyHints?: PolicyHints;
  /** Host capability profile (defaults to `SDK_L4_CAPABILITY`). */
  capability?: SubstrateCapabilityProfile;
  /** Override hostId (defaults to `capability.hostId`, `"sdk-ts"`). */
  hostId?: string;
  /** Enable automatic client-side secret redaction before sending to `rsiond` (default `true`). */
  redact?: boolean;
  /** Extra redaction options passed to `@rsion/security`. */
  redactionOptions?: RedactionOptions;
  /** Deduplicate L1 directives per session (default `true`). */
  dedupPerSession?: boolean;
}

export interface BeforeModelCallInput {
  systemPrompt?: string;
  userPrompt: string;
  turnId?: string;
}

export interface BeforeModelCallResult {
  turnId: string;
  systemPrompt: string;
  userPrompt: string;
  lockedL0?: string;
  l1Context?: string;
  steeringSignal: SteeringSignal;
  directives: InterventionDirective[];
  failOpen: boolean;
}

export interface BeforeToolCallInput {
  toolName: string;
  params?: Record<string, unknown>;
  actionCategory?: ActionCategory;
  turnId?: string;
  actionId?: string;
}

export interface BeforeToolCallResult {
  turnId: string;
  actionId: string;
  decision: "allow" | "warn" | "block";
  blocked: boolean;
  guard?: PreActionGuardDirective;
  warning?: string;
  failOpen: boolean;
}

export interface AfterToolCallInput {
  toolName: string;
  params?: Record<string, unknown>;
  output: string;
  status?: "ok" | "error" | "timeout" | "blocked";
  exitCode?: number;
  httpStatus?: number;
  domOrStateHash?: string;
  actionCategory?: ActionCategory;
  turnId?: string;
  actionId?: string;
}

export interface AfterToolCallResult {
  turnId: string;
  actionId: string;
  output: string;
  transformed: boolean;
  errorSignature?: string;
  rescue?: PostFailureRescueDirective;
  transform?: ObservationTransformDirective;
  failOpen: boolean;
}

export interface WrapToolOptions {
  category?: ActionCategory;
  /** Behavior when PreActionGuard returns `block`: `"throw"` (default) or `"return_error"`. */
  onBlock?: "throw" | "return_error";
}

export class RsionToolBlockedError extends Error {
  readonly guard: PreActionGuardDirective;

  constructor(guard: PreActionGuardDirective) {
    super(formatGuardBlockText(guard));
    this.name = "RsionToolBlockedError";
    this.guard = guard;
  }
}

export interface RsionMiddleware {
  readonly sessionId: string;
  readonly client: RsionClient;
  startSession(): Promise<{
    scope?: ProjectScope;
    policyKey?: PolicyKey;
    lockedL0?: string;
    dynamicTools: DynamicToolPublishDirective[];
    failOpen: boolean;
  }>;
  beforeModelCall(input: BeforeModelCallInput): Promise<BeforeModelCallResult>;
  beforeToolCall(input: BeforeToolCallInput): Promise<BeforeToolCallResult>;
  afterToolCall(input: AfterToolCallInput): Promise<AfterToolCallResult>;
  wrapTool<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    fn: (args: TArgs) => Promise<TResult> | TResult,
    options?: WrapToolOptions
  ): (args: TArgs) => Promise<TResult>;
  onCompact(): Promise<CompactResponse>;
  onSessionEnd(): Promise<EpisodeCloseResponse & { failOpen?: boolean }>;
  getScope(): ProjectScope | undefined;
  getLockedL0(): string | undefined;
  getDynamicTools(): readonly DynamicToolPublishDirective[];
  close(): void;
}

export function formatGuardBlockText(guard: PreActionGuardDirective): string {
  const parts = [`[RSION Guard Blocked] ${guard.message}`];
  if (guard.suggestedFix) {
    parts.push(`Suggested fix: ${guard.suggestedFix}`);
  }
  if (guard.constitutionRuleId) {
    parts.push(`Rule: ${guard.constitutionRuleId}`);
  }
  return parts.join("\n");
}

export function formatRescueText(rescue: PostFailureRescueDirective): string {
  const lines = [
    "<rsion_rescue>",
    `Verified fix: ${rescue.verifiedFix}`
  ];
  if (rescue.avoidDeadEnds.length > 0) {
    lines.push(`Avoid dead ends: ${rescue.avoidDeadEnds.join("; ")}`);
  }
  lines.push("</rsion_rescue>");
  return lines.join("\n");
}

function formatL1Directives(directives: readonly InterventionDirective[]): string | undefined {
  const blocks: string[] = [];
  for (const d of directives) {
    if (d.kind === "WarmStartPacket" && d.content.trim()) {
      blocks.push(d.content.trim());
    } else if (d.kind === "SkillDispatch") {
      if (d.mode === "full_body" && d.body) {
        blocks.push(`[Skill: ${d.name} (${d.slug})]\n${d.body}`);
      } else {
        blocks.push(`[Skill Index: ${d.name} (${d.slug})] ${d.description}`);
      }
    } else if (d.kind === "PreActionGuard") {
      blocks.push(`[Advisory] ${d.message}${d.suggestedFix ? ` | Fix: ${d.suggestedFix}` : ""}`);
    } else if (d.kind === "PostFailureRescue") {
      blocks.push(`[Rescue] ${d.verifiedFix}`);
    }
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

/**
 * Type 4 TypeScript Agent framework middleware (`Vercel AI SDK`, `Mastra`, `LangGraphJS`,
 * or custom agent loops) with automatic secret redaction, session-locked L0 prefix-cache
 * preservation, and strict 45ms fail-open guarantees (TECH_SPEC §11.1).
 */
export function createRsionMiddleware(options: RsionMiddlewareOptions = {}): RsionMiddleware {
  const ownsClient = !options.client;
  const client = options.client ?? new RsionClient(options.clientOptions);
  const sessionId = options.sessionId ?? generateId("sess");
  const baseCapability: SubstrateCapabilityProfile = options.capability ?? {
    ...SDK_L4_CAPABILITY,
    ...(options.hostId ? { hostId: options.hostId } : {})
  };
  const hostId = options.hostId ?? baseCapability.hostId;
  const scopeInput: ScopeResolveInput = options.scopeInput ?? { cwd: process.cwd() };
  const shouldRedact = options.redact ?? true;
  const dedupPerSession = options.dedupPerSession ?? true;
  const redactionOpts: RedactionOptions = {
    ...(scopeInput.cwd ? { workspaceRoot: scopeInput.cwd } : {}),
    ...(options.redactionOptions ?? {})
  };

  let started = false;
  let turnCounter = 0;
  let currentTurnId = "turn_1";
  let currentScope: ProjectScope | undefined;
  let currentPolicyKey: PolicyKey | undefined;
  let lockedL0: string | undefined;
  let dynamicTools: DynamicToolPublishDirective[] = [];

  const maybeRedactText = (text: string): string =>
    shouldRedact ? redactText(text, redactionOpts) : text;

  const maybeRedactParams = (params: Record<string, unknown>): Record<string, unknown> =>
    shouldRedact ? redactObject(params, redactionOpts) : params;

  const startSession: RsionMiddleware["startSession"] = async () => {
    started = true;
    const res = await client.sessionStart({
      sessionId,
      scopeInput,
      ...(options.policyHints ? { policyHints: options.policyHints } : {}),
      capability: baseCapability
    });

    currentScope = res.scope;
    currentPolicyKey = res.policyKey;
    // Lock L0 once per session to guarantee upstream prompt prefix cache stability
    if (lockedL0 === undefined && res.warmStart?.content?.trim()) {
      lockedL0 = res.warmStart.content.trim();
    }
    if (dynamicTools.length === 0 && res.dynamicTools.length > 0) {
      dynamicTools = [...res.dynamicTools];
    }

    return {
      scope: currentScope,
      policyKey: currentPolicyKey,
      ...(lockedL0 ? { lockedL0 } : {}),
      dynamicTools: [...dynamicTools],
      failOpen: res.failOpen
    };
  };

  const ensureStarted = async () => {
    if (!started) {
      await startSession();
    }
  };

  const beforeModelCall: RsionMiddleware["beforeModelCall"] = async (input) => {
    await ensureStarted();
    turnCounter += 1;
    const turnId = input.turnId ?? `turn_${turnCounter}`;
    currentTurnId = turnId;

    const redactedUser = maybeRedactText(input.userPrompt);
    const res = await client.intent({
      sessionId,
      turnId,
      text: redactedUser,
      scopeInput,
      hostId,
      dedupPerSession
    });

    let systemPrompt = input.systemPrompt ?? "";
    if (lockedL0 && !systemPrompt.includes("<rsion_project_memory>")) {
      const l0Block = `<rsion_project_memory>\n${lockedL0}\n</rsion_project_memory>`;
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${l0Block}` : l0Block;
    }

    const l1Context = formatL1Directives(res.directives);
    const userPrompt = l1Context
      ? `${input.userPrompt}\n\n<rsion_context>\n${l1Context}\n</rsion_context>`
      : input.userPrompt;

    return {
      turnId,
      systemPrompt,
      userPrompt,
      ...(lockedL0 ? { lockedL0 } : {}),
      ...(l1Context ? { l1Context } : {}),
      steeringSignal: res.steeringSignal,
      directives: res.directives,
      failOpen: res.failOpen
    };
  };

  const beforeToolCall: RsionMiddleware["beforeToolCall"] = async (input) => {
    await ensureStarted();
    const turnId = input.turnId ?? currentTurnId;
    const actionId = input.actionId ?? generateId("act");
    const actionCategory = input.actionCategory ?? classifyToolCategory(input.toolName);
    const safeParams = maybeRedactParams(input.params ?? {});

    const res = await client.preAction({
      sessionId,
      turnId,
      actionId,
      actionCategory,
      hostToolName: input.toolName,
      params: safeParams,
      scopeInput,
      hostId
    });

    return {
      turnId,
      actionId,
      decision: res.decision,
      blocked: res.decision === "block",
      ...(res.guard ? { guard: res.guard } : {}),
      ...(res.decision === "warn" && res.guard ? { warning: res.guard.message } : {}),
      failOpen: res.failOpen
    };
  };

  const afterToolCall: RsionMiddleware["afterToolCall"] = async (input) => {
    await ensureStarted();
    const turnId = input.turnId ?? currentTurnId;
    const actionId = input.actionId ?? generateId("act");
    const actionCategory = input.actionCategory ?? classifyToolCategory(input.toolName);
    const safeParams = input.params ? maybeRedactParams(input.params) : undefined;
    const safeOutput = maybeRedactText(input.output);

    const res = await client.postAction({
      sessionId,
      turnId,
      actionId,
      actionCategory,
      hostToolName: input.toolName,
      ...(safeParams ? { params: safeParams } : {}),
      status: input.status ?? "ok",
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      outputText: safeOutput,
      ...(input.domOrStateHash ? { domOrStateHash: input.domOrStateHash } : {}),
      scopeInput,
      hostId
    });

    let finalOutput = input.output;
    let transformed = false;
    if (res.transform?.transformedOutput !== undefined) {
      finalOutput = res.transform.transformedOutput;
      transformed = true;
    }
    if (res.rescue) {
      const rescueBlock = formatRescueText(res.rescue);
      finalOutput = finalOutput ? `${finalOutput}\n\n${rescueBlock}` : rescueBlock;
    }

    return {
      turnId,
      actionId,
      output: finalOutput,
      transformed,
      ...(res.errorSignature ? { errorSignature: res.errorSignature } : {}),
      ...(res.rescue ? { rescue: res.rescue } : {}),
      ...(res.transform ? { transform: res.transform } : {}),
      failOpen: res.failOpen
    };
  };

  const wrapTool: RsionMiddleware["wrapTool"] = (toolName, fn, wrapOpts = {}) => {
    const category = wrapOpts.category ?? classifyToolCategory(toolName);
    const onBlock = wrapOpts.onBlock ?? "throw";

    return async (args) => {
      const pre = await beforeToolCall({
        toolName,
        params: args,
        actionCategory: category
      });

      if (pre.blocked && pre.guard) {
        if (onBlock === "return_error") {
          return formatGuardBlockText(pre.guard) as never;
        }
        throw new RsionToolBlockedError(pre.guard);
      }

      try {
        const result = await fn(args);
        const outputText = typeof result === "string" ? result : JSON.stringify(result);
        const post = await afterToolCall({
          toolName,
          params: args,
          output: outputText,
          status: "ok",
          actionCategory: category,
          turnId: pre.turnId,
          actionId: pre.actionId
        });

        if (typeof result === "string" && (post.transformed || post.rescue)) {
          return post.output as never;
        }
        return result;
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        const post = await afterToolCall({
          toolName,
          params: args,
          output: errText,
          status: "error",
          actionCategory: category,
          turnId: pre.turnId,
          actionId: pre.actionId
        });

        if (post.rescue) {
          const enriched = new Error(`${errText}\n\n${formatRescueText(post.rescue)}`);
          enriched.cause = err;
          throw enriched;
        }
        throw err;
      }
    };
  };

  const onCompact: RsionMiddleware["onCompact"] = async () => {
    const res = await client.compact(sessionId);
    if (!lockedL0 && res.l0AnchorText) {
      lockedL0 = res.l0AnchorText;
    }
    return res;
  };

  const onSessionEnd: RsionMiddleware["onSessionEnd"] = async () => {
    return client.closeEpisode(sessionId);
  };

  return {
    sessionId,
    client,
    startSession,
    beforeModelCall,
    beforeToolCall,
    afterToolCall,
    wrapTool,
    onCompact,
    onSessionEnd,
    getScope: () => currentScope,
    getLockedL0: () => lockedL0,
    getDynamicTools: () => dynamicTools,
    close: () => {
      if (ownsClient) {
        client.close();
      }
    }
  };
}
