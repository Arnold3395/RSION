import {
  classifyToolCategory,
  computeProxyMessageFingerprint,
  type ObservationTransformDirective,
  type PostFailureRescueDirective,
  type ProxyDecorateResponse
} from "@rsion/uhal";
import type { ExtractedToolResultCandidate, LlmEndpointKind, LlmProviderKind } from "./types.js";

const ERROR_TEXT_RE =
  /\b(?:error|exception|failed|failure|eperm|enoent|econnrefused|syntaxerror|typeerror|referenceerror|sqlite_error|traceback|panic|fatal|permission denied|command failed|exit code [1-9]\d*|http [45]\d\d)\b/i;
const TIMEOUT_TEXT_RE = /\b(?:timed?\s*out|etimedout|timeout(?:error)?|deadline exceeded)\b/i;

export function inferToolResultStatus(
  outputText: string,
  explicitIsError?: boolean
): "ok" | "error" | "timeout" {
  if (TIMEOUT_TEXT_RE.test(outputText)) {
    return "timeout";
  }
  if (explicitIsError === true) {
    return "error";
  }
  if (ERROR_TEXT_RE.test(outputText)) {
    return "error";
  }
  return "ok";
}

export function formatL0Block(l0Locked: string): string {
  const trimmed = l0Locked.trim();
  if (trimmed.startsWith("<rsion_project_memory>") && trimmed.endsWith("</rsion_project_memory>")) {
    return trimmed;
  }
  return `<rsion_project_memory>\n${trimmed}\n</rsion_project_memory>`;
}

export function formatL1Block(l1Context: string): string {
  const trimmed = l1Context.trim();
  if (trimmed.startsWith("<rsion_context>") && trimmed.endsWith("</rsion_context>")) {
    return trimmed;
  }
  return `<rsion_context>\n${trimmed}\n</rsion_context>`;
}

export function formatTransformedOutput(transform: ObservationTransformDirective): string {
  if (transform.rawSnapshotRef) {
    return `${transform.transformedOutput}\n[rsion_snapshot_ref: ${transform.rawSnapshotRef}]`;
  }
  return transform.transformedOutput;
}

export function formatRescueBlock(rescue: PostFailureRescueDirective): string {
  const lines = [`<rsion_rescue>`, `Verified fix: ${rescue.verifiedFix}`];
  if (rescue.avoidDeadEnds.length > 0) {
    lines.push("Avoid dead ends:");
    for (const deadEnd of rescue.avoidDeadEnds) {
      lines.push(`- ${deadEnd}`);
    }
  }
  lines.push("</rsion_rescue>");
  return lines.join("\n");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Extracts visible text from either a plain string or a parts/blocks array. */
export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part);
    } else if (isRecord(part)) {
      if (typeof part["text"] === "string") {
        chunks.push(part["text"]);
      } else if (typeof part["input_text"] === "string") {
        chunks.push(part["input_text"]);
      } else if (typeof part["output_text"] === "string") {
        chunks.push(part["output_text"]);
      }
    }
  }
  return chunks.join("\n");
}

/** Counts total Anthropic `cache_control` breakpoints across `tools`, `system`, and `messages`. */
export function countAnthropicCacheBreakpoints(body: Record<string, unknown>): number {
  let count = 0;

  if (Array.isArray(body["tools"])) {
    for (const tool of body["tools"]) {
      if (isRecord(tool) && tool["cache_control"] != null) {
        count += 1;
      }
    }
  }

  if (Array.isArray(body["system"])) {
    for (const block of body["system"]) {
      if (isRecord(block) && block["cache_control"] != null) {
        count += 1;
      }
    }
  }

  if (Array.isArray(body["messages"])) {
    for (const msg of body["messages"]) {
      if (isRecord(msg) && Array.isArray(msg["content"])) {
        for (const block of msg["content"]) {
          if (isRecord(block) && block["cache_control"] != null) {
            count += 1;
          }
        }
      }
    }
  }

  return count;
}

export interface AnalyzedRequest {
  provider: LlmProviderKind;
  endpointKind: LlmEndpointKind;
  model?: string;
  systemText: string;
  firstUserText: string;
  previousResponseId?: string;
  /** Historical message fingerprints (indices `0..tailStart-1`, original client indices). */
  historicalFingerprints: string[];
  /** Mapping of original client message index -> fingerprint for all replayable indices. */
  indexToFingerprint: Map<number, string>;
  /** Tail user message original index if eligible for L1 (omitted for tool_result-only turns!). */
  tailUserIndex?: number;
  /** Tail user message fingerprint (original client index). */
  tailUserFingerprint?: string;
  /** Latest user prompt text (omitted when tail is tool-result-only!). */
  latestUserText?: string;
  /** True when the tail is OpenAI Responses top-level string `input`. */
  isResponsesStringInput?: boolean;
  /** Trailing new tool results eligible for PostFailureRescue / ObservationFilter. */
  latestToolResults: ExtractedToolResultCandidate[];
  /** For Anthropic / Gemini tail messages containing tool_result / functionResponse blocks. */
  tailContainerIndex?: number;
  tailContainerFingerprint?: string;
  /** Whether historical replay should be skipped (OpenAI Responses with `previous_response_id`). */
  skipHistoricalReplay: boolean;
}

export interface AppliedDecorationResult {
  mutatedBody: Record<string, unknown>;
  changed: boolean;
  newLedgerEntries: Array<{ fingerprint: string; decoratedJson: string }>;
  appliedL0: boolean;
  appliedL1: boolean;
  appliedToolDecorationCount: number;
  replayedHistoricalCount: number;
}

// ============================================================================
// Phase 1: Analyze Request (Before Any Mutation — Original Client Indices!)
// ============================================================================

export function analyzeLlmRequest(
  endpointKind: LlmEndpointKind,
  body: Record<string, unknown>,
  pathname?: string
): AnalyzedRequest | null {
  switch (endpointKind) {
    case "openai_chat":
      return analyzeOpenAiChat(body);
    case "openai_responses":
      return analyzeOpenAiResponses(body);
    case "anthropic_messages":
      return analyzeAnthropicMessages(body);
    case "gemini_generate":
      return analyzeGeminiGenerate(body, pathname);
    case "passthrough":
      return null;
  }
}

function resolveOpenAiToolName(
  messages: unknown[],
  beforeIndex: number,
  toolCallId: string | undefined
): string {
  if (!toolCallId) return "tool";
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m) || m["role"] !== "assistant") continue;
    const toolCalls = m["tool_calls"];
    if (!Array.isArray(toolCalls)) continue;
    for (const tc of toolCalls) {
      if (isRecord(tc) && tc["id"] === toolCallId) {
        const fn = tc["function"];
        if (isRecord(fn) && typeof fn["name"] === "string" && fn["name"].trim()) {
          return fn["name"].trim();
        }
      }
    }
  }
  return "tool";
}

function analyzeOpenAiChat(body: Record<string, unknown>): AnalyzedRequest | null {
  const messages = body["messages"];
  if (!Array.isArray(messages) || messages.length === 0) return null;

  const model = typeof body["model"] === "string" ? body["model"] : undefined;
  let systemText = "";
  let firstUserText = "";

  const firstMsg = messages[0];
  if (isRecord(firstMsg) && (firstMsg["role"] === "system" || firstMsg["role"] === "developer")) {
    systemText = extractTextFromContent(firstMsg["content"]);
  }

  for (const m of messages) {
    if (isRecord(m) && m["role"] === "user") {
      const txt = extractTextFromContent(m["content"]);
      if (txt.trim()) {
        firstUserText = txt;
        break;
      }
    }
  }

  const n = messages.length;
  const lastMsg = messages[n - 1];
  const lastRole = isRecord(lastMsg) && typeof lastMsg["role"] === "string" ? lastMsg["role"] : "";

  let tailStart = n;
  const latestToolResults: ExtractedToolResultCandidate[] = [];
  let tailUserIndex: number | undefined;
  let tailUserFingerprint: string | undefined;
  let latestUserText: string | undefined;

  if (lastRole === "tool") {
    // Walk backward across all consecutive trailing tool result messages
    let idx = n - 1;
    while (idx >= 0) {
      const m = messages[idx];
      if (!isRecord(m) || m["role"] !== "tool") break;
      idx -= 1;
    }
    tailStart = idx + 1;

    for (let i = tailStart; i < n; i++) {
      const m = messages[i];
      if (!isRecord(m)) continue;
      const fp = computeProxyMessageFingerprint("openai", "tool", i, m["content"]);
      const explicitName = typeof m["name"] === "string" && m["name"].trim() ? m["name"].trim() : undefined;
      const toolCallId = typeof m["tool_call_id"] === "string" ? m["tool_call_id"] : undefined;
      const hostToolName = explicitName ?? resolveOpenAiToolName(messages, i, toolCallId);
      const outputText = extractTextFromContent(m["content"]);
      const status = inferToolResultStatus(outputText, m["is_error"] === true);
      latestToolResults.push({
        fingerprint: fp,
        actionCategory: classifyToolCategory(hostToolName),
        hostToolName,
        status,
        outputText,
        messageIndex: i
      });
    }
  } else if (lastRole === "user" && isRecord(lastMsg)) {
    tailStart = n - 1;
    const text = extractTextFromContent(lastMsg["content"]);
    if (text.trim().length > 0) {
      tailUserIndex = n - 1;
      tailUserFingerprint = computeProxyMessageFingerprint("openai", "user", n - 1, lastMsg["content"]);
      latestUserText = text;
    }
  } else {
    tailStart = n;
  }

  const historicalFingerprints: string[] = [];
  const indexToFingerprint = new Map<number, string>();

  // Compute fingerprints strictly using the client's ORIGINAL message index (before any L0 insertion!)
  for (let i = 0; i < tailStart; i++) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    const role = typeof m["role"] === "string" ? m["role"] : "";
    if (role === "system" || role === "developer") continue;
    if (role !== "user" && role !== "tool") continue;
    const fp = computeProxyMessageFingerprint("openai", role, i, m["content"]);
    historicalFingerprints.push(fp);
    indexToFingerprint.set(i, fp);
  }

  return {
    provider: "openai",
    endpointKind: "openai_chat",
    ...(model ? { model } : {}),
    systemText,
    firstUserText,
    historicalFingerprints,
    indexToFingerprint,
    ...(tailUserIndex !== undefined ? { tailUserIndex } : {}),
    ...(tailUserFingerprint ? { tailUserFingerprint } : {}),
    ...(latestUserText ? { latestUserText } : {}),
    latestToolResults,
    skipHistoricalReplay: false
  };
}

function resolveResponsesToolName(
  items: unknown[],
  beforeIndex: number,
  callId: string | undefined
): string {
  if (!callId) return "function_call";
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const item = items[i];
    if (
      isRecord(item) &&
      item["type"] === "function_call" &&
      item["call_id"] === callId &&
      typeof item["name"] === "string" &&
      item["name"].trim()
    ) {
      return item["name"].trim();
    }
  }
  return "function_call";
}

function analyzeOpenAiResponses(body: Record<string, unknown>): AnalyzedRequest | null {
  const input = body["input"];
  if (input === undefined) return null;

  const model = typeof body["model"] === "string" ? body["model"] : undefined;
  const previousResponseId =
    typeof body["previous_response_id"] === "string" && body["previous_response_id"].trim()
      ? body["previous_response_id"].trim()
      : undefined;
  const skipHistoricalReplay = Boolean(previousResponseId);

  let systemText = typeof body["instructions"] === "string" ? body["instructions"] : "";
  let firstUserText = "";

  // Case 1: top-level `input` is a plain string
  if (typeof input === "string") {
    firstUserText = input;
    const fp = computeProxyMessageFingerprint("openai", "user", 0, input);
    return {
      provider: "openai",
      endpointKind: "openai_responses",
      ...(model ? { model } : {}),
      systemText,
      firstUserText,
      ...(previousResponseId ? { previousResponseId } : {}),
      historicalFingerprints: [],
      indexToFingerprint: new Map<number, string>(),
      ...(input.trim().length > 0
        ? {
            tailUserIndex: 0,
            tailUserFingerprint: fp,
            latestUserText: input
          }
        : {}),
      isResponsesStringInput: true,
      latestToolResults: [],
      skipHistoricalReplay
    };
  }

  if (!Array.isArray(input) || input.length === 0) return null;

  for (const item of input) {
    if (!isRecord(item)) continue;
    if (!systemText && (item["role"] === "system" || item["role"] === "developer")) {
      systemText = extractTextFromContent(item["content"]);
    }
    if (!firstUserText && item["role"] === "user") {
      const txt = extractTextFromContent(item["content"]);
      if (txt.trim()) firstUserText = txt;
    }
  }

  const n = input.length;
  const lastItem = input[n - 1];
  let tailStart = n;
  const latestToolResults: ExtractedToolResultCandidate[] = [];
  let tailUserIndex: number | undefined;
  let tailUserFingerprint: string | undefined;
  let latestUserText: string | undefined;

  if (isRecord(lastItem) && lastItem["type"] === "function_call_output") {
    let idx = n - 1;
    while (idx >= 0) {
      const item = input[idx];
      if (!isRecord(item) || item["type"] !== "function_call_output") break;
      idx -= 1;
    }
    tailStart = idx + 1;

    for (let i = tailStart; i < n; i++) {
      const item = input[i];
      if (!isRecord(item)) continue;
      const fp = computeProxyMessageFingerprint("openai", "function_call_output", i, item["output"]);
      const callId = typeof item["call_id"] === "string" ? item["call_id"] : undefined;
      const hostToolName = resolveResponsesToolName(input, i, callId);
      const outputText = extractTextFromContent(item["output"]);
      const status = inferToolResultStatus(outputText, item["is_error"] === true);
      latestToolResults.push({
        fingerprint: fp,
        actionCategory: classifyToolCategory(hostToolName),
        hostToolName,
        status,
        outputText,
        messageIndex: i
      });
    }
  } else if (isRecord(lastItem) && lastItem["role"] === "user") {
    tailStart = n - 1;
    const text = extractTextFromContent(lastItem["content"]);
    if (text.trim().length > 0) {
      tailUserIndex = n - 1;
      tailUserFingerprint = computeProxyMessageFingerprint("openai", "user", n - 1, lastItem["content"]);
      latestUserText = text;
    }
  }

  const historicalFingerprints: string[] = [];
  const indexToFingerprint = new Map<number, string>();

  if (!skipHistoricalReplay) {
    for (let i = 0; i < tailStart; i++) {
      const item = input[i];
      if (!isRecord(item)) continue;
      if (item["role"] === "user") {
        const fp = computeProxyMessageFingerprint("openai", "user", i, item["content"]);
        historicalFingerprints.push(fp);
        indexToFingerprint.set(i, fp);
      } else if (item["type"] === "function_call_output") {
        const fp = computeProxyMessageFingerprint("openai", "function_call_output", i, item["output"]);
        historicalFingerprints.push(fp);
        indexToFingerprint.set(i, fp);
      }
    }
  }

  return {
    provider: "openai",
    endpointKind: "openai_responses",
    ...(model ? { model } : {}),
    systemText,
    firstUserText,
    ...(previousResponseId ? { previousResponseId } : {}),
    historicalFingerprints,
    indexToFingerprint,
    ...(tailUserIndex !== undefined ? { tailUserIndex } : {}),
    ...(tailUserFingerprint ? { tailUserFingerprint } : {}),
    ...(latestUserText ? { latestUserText } : {}),
    latestToolResults,
    skipHistoricalReplay
  };
}

function resolveAnthropicToolName(
  messages: unknown[],
  beforeIndex: number,
  toolUseId: string | undefined
): string {
  if (!toolUseId) return "tool";
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m) || m["role"] !== "assistant") continue;
    if (!Array.isArray(m["content"])) continue;
    for (const block of m["content"]) {
      if (
        isRecord(block) &&
        block["type"] === "tool_use" &&
        block["id"] === toolUseId &&
        typeof block["name"] === "string" &&
        block["name"].trim()
      ) {
        return block["name"].trim();
      }
    }
  }
  return "tool";
}

function analyzeAnthropicMessages(body: Record<string, unknown>): AnalyzedRequest | null {
  const messages = body["messages"];
  if (!Array.isArray(messages) || messages.length === 0) return null;

  const model = typeof body["model"] === "string" ? body["model"] : undefined;
  const systemText = extractTextFromContent(body["system"]);
  let firstUserText = "";

  for (const m of messages) {
    if (isRecord(m) && m["role"] === "user") {
      const txt = extractTextFromContent(m["content"]);
      if (txt.trim()) {
        firstUserText = txt;
        break;
      }
    }
  }

  const n = messages.length;
  const lastMsg = messages[n - 1];
  const historicalFingerprints: string[] = [];
  const indexToFingerprint = new Map<number, string>();

  // Historical messages are indices 0..n-2 (client original indices)
  for (let i = 0; i < n - 1; i++) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    if (m["role"] !== "user") continue;
    const fp = computeProxyMessageFingerprint("anthropic", "user", i, m["content"]);
    historicalFingerprints.push(fp);
    indexToFingerprint.set(i, fp);
  }

  const latestToolResults: ExtractedToolResultCandidate[] = [];
  let tailUserIndex: number | undefined;
  let tailUserFingerprint: string | undefined;
  let latestUserText: string | undefined;
  let tailContainerIndex: number | undefined;
  let tailContainerFingerprint: string | undefined;

  if (isRecord(lastMsg) && lastMsg["role"] === "user") {
    const msgFp = computeProxyMessageFingerprint("anthropic", "user", n - 1, lastMsg["content"]);
    tailContainerIndex = n - 1;
    tailContainerFingerprint = msgFp;

    if (typeof lastMsg["content"] === "string") {
      if (lastMsg["content"].trim().length > 0) {
        tailUserIndex = n - 1;
        tailUserFingerprint = msgFp;
        latestUserText = lastMsg["content"];
      }
    } else if (Array.isArray(lastMsg["content"])) {
      const blocks = lastMsg["content"];
      const nonToolTextParts: string[] = [];

      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const block = blocks[bIdx];
        if (!isRecord(block)) continue;
        if (block["type"] === "tool_result") {
          const toolUseId = typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : undefined;
          const hostToolName = resolveAnthropicToolName(messages, n - 1, toolUseId);
          const outputText = extractTextFromContent(block["content"]);
          const status = inferToolResultStatus(outputText, block["is_error"] === true);
          const trFp = computeProxyMessageFingerprint("anthropic", "tool_result", n - 1, {
            blockIndex: bIdx,
            tool_use_id: toolUseId ?? "",
            content: block["content"]
          });
          latestToolResults.push({
            fingerprint: trFp,
            actionCategory: classifyToolCategory(hostToolName),
            hostToolName,
            status,
            outputText,
            messageIndex: n - 1,
            subIndex: bIdx
          });
        } else if (block["type"] === "text" && typeof block["text"] === "string" && block["text"].trim()) {
          nonToolTextParts.push(block["text"]);
        }
      }

      // Per #7 Advice #1: SKIP L1 when the last user turn holds ONLY tool_result blocks!
      const isToolResultOnly = latestToolResults.length > 0 && nonToolTextParts.length === 0;
      if (!isToolResultOnly && nonToolTextParts.length > 0) {
        tailUserIndex = n - 1;
        tailUserFingerprint = msgFp;
        latestUserText = nonToolTextParts.join("\n");
      }
    }
  }

  return {
    provider: "anthropic",
    endpointKind: "anthropic_messages",
    ...(model ? { model } : {}),
    systemText,
    firstUserText,
    historicalFingerprints,
    indexToFingerprint,
    ...(tailUserIndex !== undefined ? { tailUserIndex } : {}),
    ...(tailUserFingerprint ? { tailUserFingerprint } : {}),
    ...(latestUserText ? { latestUserText } : {}),
    ...(tailContainerIndex !== undefined ? { tailContainerIndex } : {}),
    ...(tailContainerFingerprint ? { tailContainerFingerprint } : {}),
    latestToolResults,
    skipHistoricalReplay: false
  };
}

function extractGeminiModelFromPath(pathname?: string): string | undefined {
  if (!pathname) return undefined;
  const match = /\/models\/([^/:]+)/i.exec(pathname);
  return match?.[1];
}

function analyzeGeminiGenerate(
  body: Record<string, unknown>,
  pathname?: string
): AnalyzedRequest | null {
  const contents = body["contents"];
  if (!Array.isArray(contents) || contents.length === 0) return null;

  const model = extractGeminiModelFromPath(pathname);
  const sysInstr = isRecord(body["systemInstruction"])
    ? body["systemInstruction"]
    : isRecord(body["system_instruction"])
      ? body["system_instruction"]
      : undefined;
  const systemText = sysInstr ? extractTextFromContent(sysInstr["parts"]) : "";

  let firstUserText = "";
  for (const item of contents) {
    if (!isRecord(item)) continue;
    const role = typeof item["role"] === "string" ? item["role"] : "user";
    if (role === "user") {
      const txt = extractTextFromContent(item["parts"]);
      if (txt.trim()) {
        firstUserText = txt;
        break;
      }
    }
  }

  const n = contents.length;
  const historicalFingerprints: string[] = [];
  const indexToFingerprint = new Map<number, string>();

  for (let i = 0; i < n - 1; i++) {
    const item = contents[i];
    if (!isRecord(item)) continue;
    const role = typeof item["role"] === "string" ? item["role"] : "user";
    if (role !== "user") continue;
    const fp = computeProxyMessageFingerprint("gemini", role, i, item["parts"]);
    historicalFingerprints.push(fp);
    indexToFingerprint.set(i, fp);
  }

  const lastContent = contents[n - 1];
  const latestToolResults: ExtractedToolResultCandidate[] = [];
  let tailUserIndex: number | undefined;
  let tailUserFingerprint: string | undefined;
  let latestUserText: string | undefined;
  let tailContainerIndex: number | undefined;
  let tailContainerFingerprint: string | undefined;

  if (isRecord(lastContent)) {
    const role = typeof lastContent["role"] === "string" ? lastContent["role"] : "user";
    if (role === "user" && Array.isArray(lastContent["parts"])) {
      const parts = lastContent["parts"];
      const contentFp = computeProxyMessageFingerprint("gemini", role, n - 1, parts);
      tailContainerIndex = n - 1;
      tailContainerFingerprint = contentFp;

      const textParts: string[] = [];
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const part = parts[pIdx];
        if (!isRecord(part)) continue;
        const fnResp = part["functionResponse"];
        if (isRecord(fnResp)) {
          const hostToolName =
            typeof fnResp["name"] === "string" && fnResp["name"].trim()
              ? fnResp["name"].trim()
              : "function_response";
          const respObj = fnResp["response"];
          const outputText =
            typeof respObj === "string" ? respObj : JSON.stringify(respObj ?? {});
          const explicitErr =
            isRecord(respObj) &&
            (respObj["error"] !== undefined ||
              respObj["isError"] === true ||
              respObj["is_error"] === true ||
              respObj["status"] === "error");
          const status = inferToolResultStatus(outputText, explicitErr);
          const frFp = computeProxyMessageFingerprint("gemini", "functionResponse", n - 1, {
            partIndex: pIdx,
            name: hostToolName,
            response: respObj
          });
          latestToolResults.push({
            fingerprint: frFp,
            actionCategory: classifyToolCategory(hostToolName),
            hostToolName,
            status,
            outputText,
            messageIndex: n - 1,
            subIndex: pIdx
          });
        } else if (typeof part["text"] === "string" && part["text"].trim()) {
          textParts.push(part["text"]);
        }
      }

      // Skip L1 when the last user turn holds ONLY functionResponse parts!
      const isFunctionResponseOnly = latestToolResults.length > 0 && textParts.length === 0;
      if (!isFunctionResponseOnly && textParts.length > 0) {
        tailUserIndex = n - 1;
        tailUserFingerprint = contentFp;
        latestUserText = textParts.join("\n");
      }
    }
  }

  return {
    provider: "gemini",
    endpointKind: "gemini_generate",
    ...(model ? { model } : {}),
    systemText,
    firstUserText,
    historicalFingerprints,
    indexToFingerprint,
    ...(tailUserIndex !== undefined ? { tailUserIndex } : {}),
    ...(tailUserFingerprint ? { tailUserFingerprint } : {}),
    ...(latestUserText ? { latestUserText } : {}),
    ...(tailContainerIndex !== undefined ? { tailContainerIndex } : {}),
    ...(tailContainerFingerprint ? { tailContainerFingerprint } : {}),
    latestToolResults,
    skipHistoricalReplay: false
  };
}

// ============================================================================
// Phase 2: Apply L0 + Historical Replay + Tail L1/L2 Decorations
// ============================================================================

function decorateStringOrPartsContent(
  content: unknown,
  transform?: ObservationTransformDirective,
  rescue?: PostFailureRescueDirective
): { updated: unknown; changed: boolean } {
  if (!transform && !rescue) {
    return { updated: content, changed: false };
  }

  if (typeof content === "string") {
    let out = transform ? formatTransformedOutput(transform) : content;
    if (rescue) {
      out = `${out}\n\n${formatRescueBlock(rescue)}`;
    }
    return { updated: out, changed: true };
  }

  if (Array.isArray(content)) {
    const nextParts: unknown[] = [];
    if (transform) {
      // Preserve non-text parts (e.g., images) and replace text parts with compacted transform
      for (const part of content) {
        if (isRecord(part) && part["type"] === "text") continue;
        nextParts.push(part);
      }
      nextParts.push({ type: "text", text: formatTransformedOutput(transform) });
    } else {
      nextParts.push(...content);
    }

    if (rescue) {
      nextParts.push({ type: "text", text: formatRescueBlock(rescue) });
    }
    return { updated: nextParts, changed: true };
  }

  return { updated: content, changed: false };
}

function appendL1ToStringOrParts(
  content: unknown,
  l1Block: string,
  textPartType: "text" | "input_text" = "text"
): { updated: unknown; changed: boolean } {
  if (typeof content === "string") {
    return {
      updated: `${content}\n\n${l1Block}`,
      changed: true
    };
  }
  if (Array.isArray(content)) {
    return {
      updated: [...content, { type: textPartType, text: l1Block }],
      changed: true
    };
  }
  return { updated: content, changed: false };
}

/**
 * Applies session-locked L0, historical Decoration Replay Ledger entries (`0..tailStart-1`),
 * and tail-only L1 + PostFailureRescue + ObservationFilter decorations cleanly across all 4 formats.
 */
export function applyProxyDecorations(
  originalBody: Record<string, unknown>,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse,
  mergedReplays: ReadonlyMap<string, string>
): AppliedDecorationResult {
  const mutated = structuredClone(originalBody);

  switch (analyzed.endpointKind) {
    case "openai_chat":
      return applyOpenAiChat(mutated, analyzed, decoration, mergedReplays);
    case "openai_responses":
      return applyOpenAiResponses(mutated, analyzed, decoration, mergedReplays);
    case "anthropic_messages":
      return applyAnthropicMessages(mutated, analyzed, decoration, mergedReplays);
    case "gemini_generate":
      return applyGeminiGenerate(mutated, analyzed, decoration, mergedReplays);
    case "passthrough":
      return {
        mutatedBody: mutated,
        changed: false,
        newLedgerEntries: [],
        appliedL0: false,
        appliedL1: false,
        appliedToolDecorationCount: 0,
        replayedHistoricalCount: 0
      };
  }
}

function applyOpenAiChat(
  body: Record<string, unknown>,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse,
  mergedReplays: ReadonlyMap<string, string>
): AppliedDecorationResult {
  const messages = body["messages"] as Array<Record<string, unknown>>;
  const newLedgerEntries: Array<{ fingerprint: string; decoratedJson: string }> = [];
  let changed = false;
  let appliedL0 = false;
  let appliedL1 = false;
  let appliedToolDecorationCount = 0;
  let replayedHistoricalCount = 0;

  // Step 2: Replay historical messages (0..tailStart-1) using ORIGINAL client indices
  for (const [origIdx, fp] of analyzed.indexToFingerprint.entries()) {
    const replayedJson = mergedReplays.get(fp);
    const msg = messages[origIdx];
    if (replayedJson !== undefined && msg) {
      msg["content"] = JSON.parse(replayedJson);
      replayedHistoricalCount += 1;
      changed = true;
    }
  }

  // Step 3a: Tail L1 on newest user turn (if eligible and not tool-only)
  if (
    analyzed.tailUserIndex !== undefined &&
    analyzed.tailUserFingerprint &&
    decoration.l1Context &&
    decoration.l1Context.trim().length > 0
  ) {
    const tailMsg = messages[analyzed.tailUserIndex];
    if (tailMsg) {
      const l1Block = formatL1Block(decoration.l1Context);
      const res = appendL1ToStringOrParts(tailMsg["content"], l1Block, "text");
      if (res.changed) {
        tailMsg["content"] = res.updated;
        newLedgerEntries.push({
          fingerprint: analyzed.tailUserFingerprint,
          decoratedJson: JSON.stringify(res.updated)
        });
        appliedL1 = true;
        changed = true;
      }
    }
  }

  // Step 3b: Tail L2 Rescue & ObservationFilter on trailing tool messages
  for (const tr of analyzed.latestToolResults) {
    const deco = decoration.toolDecorations[tr.fingerprint];
    if (!deco || (!deco.transform && !deco.rescue)) continue;
    const msg = messages[tr.messageIndex];
    if (!msg) continue;
    const res = decorateStringOrPartsContent(msg["content"], deco.transform, deco.rescue);
    if (res.changed) {
      msg["content"] = res.updated;
      newLedgerEntries.push({
        fingerprint: tr.fingerprint,
        decoratedJson: JSON.stringify(res.updated)
      });
      appliedToolDecorationCount += 1;
      changed = true;
    }
  }

  // Step 1 (executed after index-based replay/tail so original indices never shift during lookup!):
  // Session-locked L0 Prefix
  if (decoration.l0Locked && decoration.l0Locked.trim().length > 0) {
    const l0Block = formatL0Block(decoration.l0Locked);
    const first = messages[0];
    if (first && (first["role"] === "system" || first["role"] === "developer")) {
      if (typeof first["content"] === "string") {
        if (!first["content"].includes("<rsion_project_memory>")) {
          first["content"] = `${first["content"]}\n\n${l0Block}`;
          appliedL0 = true;
          changed = true;
        }
      } else if (Array.isArray(first["content"])) {
        if (!extractTextFromContent(first["content"]).includes("<rsion_project_memory>")) {
          first["content"] = [...first["content"], { type: "text", text: `\n\n${l0Block}` }];
          appliedL0 = true;
          changed = true;
        }
      } else {
        first["content"] = l0Block;
        appliedL0 = true;
        changed = true;
      }
    } else {
      messages.unshift({ role: "system", content: l0Block });
      appliedL0 = true;
      changed = true;
    }
  }

  return {
    mutatedBody: body,
    changed,
    newLedgerEntries,
    appliedL0,
    appliedL1,
    appliedToolDecorationCount,
    replayedHistoricalCount
  };
}

function applyOpenAiResponses(
  body: Record<string, unknown>,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse,
  mergedReplays: ReadonlyMap<string, string>
): AppliedDecorationResult {
  const newLedgerEntries: Array<{ fingerprint: string; decoratedJson: string }> = [];
  let changed = false;
  let appliedL0 = false;
  let appliedL1 = false;
  let appliedToolDecorationCount = 0;
  let replayedHistoricalCount = 0;

  // Step 1: Session-locked L0 in top-level `instructions` (ALWAYS resent, even with previous_response_id)
  if (decoration.l0Locked && decoration.l0Locked.trim().length > 0) {
    const l0Block = formatL0Block(decoration.l0Locked);
    if (typeof body["instructions"] === "string" && body["instructions"].length > 0) {
      if (!body["instructions"].includes("<rsion_project_memory>")) {
        body["instructions"] = `${body["instructions"]}\n\n${l0Block}`;
        appliedL0 = true;
        changed = true;
      }
    } else {
      body["instructions"] = l0Block;
      appliedL0 = true;
      changed = true;
    }
  }

  // Case A: top-level `input` is a plain string
  if (analyzed.isResponsesStringInput && typeof body["input"] === "string") {
    if (
      analyzed.tailUserFingerprint &&
      decoration.l1Context &&
      decoration.l1Context.trim().length > 0
    ) {
      const l1Block = formatL1Block(decoration.l1Context);
      const parts = [
        { type: "input_text", text: body["input"] },
        { type: "input_text", text: l1Block }
      ];
      body["input"] = [{ role: "user", content: parts }];
      newLedgerEntries.push({
        fingerprint: analyzed.tailUserFingerprint,
        decoratedJson: JSON.stringify(parts)
      });
      appliedL1 = true;
      changed = true;
    }
    return {
      mutatedBody: body,
      changed,
      newLedgerEntries,
      appliedL0,
      appliedL1,
      appliedToolDecorationCount,
      replayedHistoricalCount
    };
  }

  const inputItems = body["input"] as Array<Record<string, unknown>>;

  // Step 2: Historical replay (skipped when `previous_response_id` is set)
  if (!analyzed.skipHistoricalReplay) {
    for (const [origIdx, fp] of analyzed.indexToFingerprint.entries()) {
      const replayedJson = mergedReplays.get(fp);
      const item = inputItems[origIdx];
      if (replayedJson === undefined || !item) continue;
      if (item["role"] === "user") {
        item["content"] = JSON.parse(replayedJson);
        replayedHistoricalCount += 1;
        changed = true;
      } else if (item["type"] === "function_call_output") {
        item["output"] = JSON.parse(replayedJson);
        replayedHistoricalCount += 1;
        changed = true;
      }
    }
  }

  // Step 3a: Tail L1 on newest user message item
  if (
    analyzed.tailUserIndex !== undefined &&
    analyzed.tailUserFingerprint &&
    decoration.l1Context &&
    decoration.l1Context.trim().length > 0
  ) {
    const item = inputItems[analyzed.tailUserIndex];
    if (item) {
      const l1Block = formatL1Block(decoration.l1Context);
      const res = appendL1ToStringOrParts(item["content"], l1Block, "input_text");
      if (res.changed) {
        item["content"] = res.updated;
        newLedgerEntries.push({
          fingerprint: analyzed.tailUserFingerprint,
          decoratedJson: JSON.stringify(res.updated)
        });
        appliedL1 = true;
        changed = true;
      }
    }
  }

  // Step 3b: Tail L2 on trailing `function_call_output` items
  for (const tr of analyzed.latestToolResults) {
    const deco = decoration.toolDecorations[tr.fingerprint];
    if (!deco || (!deco.transform && !deco.rescue)) continue;
    const item = inputItems[tr.messageIndex];
    if (!item) continue;
    const res = decorateStringOrPartsContent(item["output"], deco.transform, deco.rescue);
    if (res.changed) {
      item["output"] = res.updated;
      newLedgerEntries.push({
        fingerprint: tr.fingerprint,
        decoratedJson: JSON.stringify(res.updated)
      });
      appliedToolDecorationCount += 1;
      changed = true;
    }
  }

  return {
    mutatedBody: body,
    changed,
    newLedgerEntries,
    appliedL0,
    appliedL1,
    appliedToolDecorationCount,
    replayedHistoricalCount
  };
}

function applyAnthropicMessages(
  body: Record<string, unknown>,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse,
  mergedReplays: ReadonlyMap<string, string>
): AppliedDecorationResult {
  const messages = body["messages"] as Array<Record<string, unknown>>;
  const newLedgerEntries: Array<{ fingerprint: string; decoratedJson: string }> = [];
  let changed = false;
  let appliedL0 = false;
  let appliedL1 = false;
  let appliedToolDecorationCount = 0;
  let replayedHistoricalCount = 0;

  // Step 1: Session-locked L0 in `system` preserving Anthropic's <= 4 `cache_control` breakpoint limit
  if (
    decoration.l0Locked &&
    decoration.l0Locked.trim().length > 0 &&
    !extractTextFromContent(body["system"]).includes("<rsion_project_memory>")
  ) {
    const l0BlockText = formatL0Block(decoration.l0Locked);
    const totalBreakpoints = countAnthropicCacheBreakpoints(body);
    const canAddBreakpoint = totalBreakpoints < 4;

    if (body["system"] === undefined || body["system"] === null || body["system"] === "") {
      body["system"] = [
        {
          type: "text",
          text: l0BlockText,
          ...(canAddBreakpoint ? { cache_control: { type: "ephemeral" } } : {})
        }
      ];
      appliedL0 = true;
      changed = true;
    } else if (typeof body["system"] === "string") {
      body["system"] = [
        { type: "text", text: body["system"] },
        {
          type: "text",
          text: l0BlockText,
          ...(canAddBreakpoint ? { cache_control: { type: "ephemeral" } } : {})
        }
      ];
      appliedL0 = true;
      changed = true;
    } else if (Array.isArray(body["system"])) {
      const sysBlocks = body["system"] as Array<Record<string, unknown>>;
      const lastSys = sysBlocks[sysBlocks.length - 1];
      if (lastSys && isRecord(lastSys) && lastSys["cache_control"] != null) {
        // Move existing breakpoint onto l0Block so original system + l0Block share ONE breakpoint (0 net increase!)
        const movedCacheControl = lastSys["cache_control"];
        delete lastSys["cache_control"];
        sysBlocks.push({
          type: "text",
          text: l0BlockText,
          cache_control: movedCacheControl
        });
      } else {
        sysBlocks.push({
          type: "text",
          text: l0BlockText,
          ...(canAddBreakpoint ? { cache_control: { type: "ephemeral" } } : {})
        });
      }
      appliedL0 = true;
      changed = true;
    }
  }

  // Step 2: Replay historical user messages (0..n-2) byte-identically
  for (const [origIdx, fp] of analyzed.indexToFingerprint.entries()) {
    const replayedJson = mergedReplays.get(fp);
    const msg = messages[origIdx];
    if (replayedJson !== undefined && msg) {
      msg["content"] = JSON.parse(replayedJson);
      replayedHistoricalCount += 1;
      changed = true;
    }
  }

  // Step 3: Tail message (`messages[n-1]`) tool_result decorations and/or L1
  let tailMutated = false;
  if (analyzed.tailContainerIndex !== undefined && analyzed.tailContainerFingerprint) {
    const tailMsg = messages[analyzed.tailContainerIndex];
    if (tailMsg) {
      // 3a. Decorate `tool_result` blocks inside final user message (both string and array `content`)
      if (Array.isArray(tailMsg["content"]) && analyzed.latestToolResults.length > 0) {
        const blocks = tailMsg["content"] as Array<Record<string, unknown>>;
        for (const tr of analyzed.latestToolResults) {
          const deco = decoration.toolDecorations[tr.fingerprint];
          if (!deco || (!deco.transform && !deco.rescue)) continue;
          if (tr.subIndex === undefined) continue;
          const block = blocks[tr.subIndex];
          if (!block || block["type"] !== "tool_result") continue;
          const res = decorateStringOrPartsContent(block["content"], deco.transform, deco.rescue);
          if (res.changed) {
            block["content"] = res.updated;
            appliedToolDecorationCount += 1;
            tailMutated = true;
          }
        }
      }

      // 3b. Append L1 (only when NOT tool_result-only, guaranteed by analyzed.tailUserIndex!)
      if (
        analyzed.tailUserIndex !== undefined &&
        decoration.l1Context &&
        decoration.l1Context.trim().length > 0
      ) {
        const l1Block = formatL1Block(decoration.l1Context);
        if (typeof tailMsg["content"] === "string") {
          tailMsg["content"] = `${tailMsg["content"]}\n\n${l1Block}`;
          appliedL1 = true;
          tailMutated = true;
        } else if (Array.isArray(tailMsg["content"])) {
          // Appended at the very end, strictly AFTER any cache_control marker on prior blocks
          (tailMsg["content"] as unknown[]).push({ type: "text", text: l1Block });
          appliedL1 = true;
          tailMutated = true;
        }
      }

      if (tailMutated) {
        newLedgerEntries.push({
          fingerprint: analyzed.tailContainerFingerprint,
          decoratedJson: JSON.stringify(tailMsg["content"])
        });
        changed = true;
      }
    }
  }

  return {
    mutatedBody: body,
    changed,
    newLedgerEntries,
    appliedL0,
    appliedL1,
    appliedToolDecorationCount,
    replayedHistoricalCount
  };
}

function compactGeminiFunctionResponseObject(
  origResponse: unknown,
  transform: ObservationTransformDirective
): Record<string, unknown> {
  // Gemini requires `functionResponse.response` to remain a JSON object (Struct).
  try {
    const parsed = JSON.parse(transform.transformedOutput);
    if (isRecord(parsed)) {
      return {
        ...parsed,
        ...(transform.rawSnapshotRef ? { _rsion_snapshot_ref: transform.rawSnapshotRef } : {})
      };
    }
  } catch {
    // Non-JSON compacted text: wrap cleanly in object shape preserving minimal metadata if present
  }

  const base: Record<string, unknown> = {};
  if (isRecord(origResponse)) {
    if (origResponse["status"] !== undefined) base["status"] = origResponse["status"];
    if (origResponse["error"] !== undefined) base["error"] = origResponse["error"];
  }
  base["output"] = formatTransformedOutput(transform);
  base["_rsion_filtered"] = true;
  if (transform.rawSnapshotRef) {
    base["_rsion_snapshot_ref"] = transform.rawSnapshotRef;
  }
  return base;
}

function applyGeminiGenerate(
  body: Record<string, unknown>,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse,
  mergedReplays: ReadonlyMap<string, string>
): AppliedDecorationResult {
  const contents = body["contents"] as Array<Record<string, unknown>>;
  const newLedgerEntries: Array<{ fingerprint: string; decoratedJson: string }> = [];
  let changed = false;
  let appliedL0 = false;
  let appliedL1 = false;
  let appliedToolDecorationCount = 0;
  let replayedHistoricalCount = 0;

  // Step 1: Session-locked L0 in `systemInstruction.parts` (or `system_instruction.parts`)
  if (decoration.l0Locked && decoration.l0Locked.trim().length > 0) {
    const l0BlockText = formatL0Block(decoration.l0Locked);
    const sysKey = isRecord(body["system_instruction"]) && !isRecord(body["systemInstruction"])
      ? "system_instruction"
      : "systemInstruction";
    const existingSys = body[sysKey];
    const existingText = isRecord(existingSys) ? extractTextFromContent(existingSys["parts"]) : "";
    if (!existingText.includes("<rsion_project_memory>")) {
      if (isRecord(existingSys)) {
        const parts = Array.isArray(existingSys["parts"]) ? [...existingSys["parts"]] : [];
        parts.push({ text: l0BlockText });
        existingSys["parts"] = parts;
      } else {
        body[sysKey] = { parts: [{ text: l0BlockText }] };
      }
      appliedL0 = true;
      changed = true;
    }
  }

  // Step 2: Historical replay (`contents[0..n-2]`)
  for (const [origIdx, fp] of analyzed.indexToFingerprint.entries()) {
    const replayedJson = mergedReplays.get(fp);
    const item = contents[origIdx];
    if (replayedJson !== undefined && item) {
      item["parts"] = JSON.parse(replayedJson);
      replayedHistoricalCount += 1;
      changed = true;
    }
  }

  // Step 3: Tail `contents[n-1]` functionResponse decorations and/or L1
  let tailMutated = false;
  if (analyzed.tailContainerIndex !== undefined && analyzed.tailContainerFingerprint) {
    const tailContent = contents[analyzed.tailContainerIndex];
    if (tailContent && Array.isArray(tailContent["parts"])) {
      const parts = tailContent["parts"] as Array<Record<string, unknown>>;
      const rescuePartsToInsert: Array<{ text: string }> = [];
      let lastFnRespIdx = -1;

      for (const tr of analyzed.latestToolResults) {
        if (tr.subIndex !== undefined && tr.subIndex > lastFnRespIdx) {
          lastFnRespIdx = tr.subIndex;
        }
        const deco = decoration.toolDecorations[tr.fingerprint];
        if (!deco || (!deco.transform && !deco.rescue)) continue;
        if (tr.subIndex === undefined) continue;
        const part = parts[tr.subIndex];
        if (!part || !isRecord(part["functionResponse"])) continue;

        const fnResp = part["functionResponse"] as Record<string, unknown>;
        if (deco.transform) {
          fnResp["response"] = compactGeminiFunctionResponseObject(
            fnResp["response"],
            deco.transform
          );
          appliedToolDecorationCount += 1;
          tailMutated = true;
        }
        if (deco.rescue) {
          rescuePartsToInsert.push({ text: formatRescueBlock(deco.rescue) });
          if (!deco.transform) {
            appliedToolDecorationCount += 1;
          }
          tailMutated = true;
        }
      }

      // Per TECH_SPEC §11.5: append PostFailureRescue as an extra `{ text }` part immediately after functionResponse parts
      if (rescuePartsToInsert.length > 0) {
        const insertAt = lastFnRespIdx >= 0 ? lastFnRespIdx + 1 : parts.length;
        parts.splice(insertAt, 0, ...rescuePartsToInsert);
      }

      // Append L1 (only when NOT functionResponse-only)
      if (
        analyzed.tailUserIndex !== undefined &&
        decoration.l1Context &&
        decoration.l1Context.trim().length > 0
      ) {
        parts.push({ text: formatL1Block(decoration.l1Context) });
        appliedL1 = true;
        tailMutated = true;
      }

      if (tailMutated) {
        newLedgerEntries.push({
          fingerprint: analyzed.tailContainerFingerprint,
          decoratedJson: JSON.stringify(parts)
        });
        changed = true;
      }
    }
  }

  return {
    mutatedBody: body,
    changed,
    newLedgerEntries,
    appliedL0,
    appliedL1,
    appliedToolDecorationCount,
    replayedHistoricalCount
  };
}
