import type {
  ExtractedToolCall,
  ExtractedUsageMetrics,
  LlmEndpointKind,
  TelemetryTapSummary
} from "./types.js";

const MAX_NON_STREAM_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_ASSISTANT_PREVIEW_CHARS = 512;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asNonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

/**
 * Non-blocking, zero-buffering SSE & JSON telemetry tap (TECH_SPEC §11.5).
 *
 * Receives raw upstream `Buffer` chunks in parallel with downstream forwarding and extracts:
 * - Token & prompt-cache usage metrics across OpenAI Chat, OpenAI Responses, Anthropic, and Gemini
 * - Emitted tool calls (`tool_calls`, `function_call`, `tool_use`, `functionCall`)
 * - OpenAI Responses API `response.id` (for `previous_response_id` session continuity)
 *
 * Never throws: malformed chunks are silently ignored so upstream streaming is never disturbed.
 */
export class LlmTelemetryTap {
  private readonly endpointKind: LlmEndpointKind;
  private readonly isStreaming: boolean;
  private readonly usage: ExtractedUsageMetrics = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0
  };
  private readonly toolCallAcc = new Map<
    string,
    { id: string; name: string; argsRaw: string; argsObj?: Record<string, unknown> }
  >();
  private readonly nonStreamChunks: Buffer[] = [];
  private nonStreamBytes = 0;
  private sseRemainder = "";
  private currentSseEvent = "";
  private assistantText = "";

  constructor(endpointKind: LlmEndpointKind, isStreaming: boolean) {
    this.endpointKind = endpointKind;
    this.isStreaming = isStreaming;
  }

  push(chunk: Buffer): void {
    try {
      if (this.isStreaming) {
        this.pushSseChunk(chunk);
      } else if (this.nonStreamBytes < MAX_NON_STREAM_CAPTURE_BYTES) {
        const remaining = MAX_NON_STREAM_CAPTURE_BYTES - this.nonStreamBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        this.nonStreamChunks.push(slice);
        this.nonStreamBytes += slice.byteLength;
      }
    } catch {
      // Telemetry tap must never throw
    }
  }

  finish(): TelemetryTapSummary {
    try {
      if (this.isStreaming) {
        if (this.sseRemainder.trim().length > 0) {
          this.processSseLine(this.sseRemainder);
          this.sseRemainder = "";
        }
      } else if (this.nonStreamChunks.length > 0) {
        const text = Buffer.concat(this.nonStreamChunks).toString("utf8");
        const parsed = JSON.parse(text);
        if (isRecord(parsed)) {
          this.consumeNonStreamJson(parsed);
        }
      }
    } catch {
      // Ignore parse errors on non-JSON or truncated responses
    }

    const toolCalls: ExtractedToolCall[] = [];
    for (const acc of this.toolCallAcc.values()) {
      if (!acc.name) continue;
      toolCalls.push({
        id: acc.id,
        name: acc.name,
        argumentsRaw: acc.argsRaw,
        args: acc.argsObj ?? safeParseArgs(acc.argsRaw)
      });
    }

    return {
      usage: { ...this.usage },
      toolCalls,
      assistantTextPreview: this.assistantText.slice(0, MAX_ASSISTANT_PREVIEW_CHARS)
    };
  }

  private pushSseChunk(chunk: Buffer): void {
    const str = this.sseRemainder + chunk.toString("utf8");
    const lines = str.split(/\r?\n/);
    this.sseRemainder = lines.pop() ?? "";
    for (const line of lines) {
      this.processSseLine(line);
    }
  }

  private processSseLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      this.currentSseEvent = "";
      return;
    }
    if (trimmed.startsWith("event:")) {
      this.currentSseEvent = trimmed.slice(6).trim();
      return;
    }
    if (!trimmed.startsWith("data:")) return;

    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    switch (this.endpointKind) {
      case "openai_chat":
        this.consumeOpenAiChatChunk(parsed);
        break;
      case "openai_responses":
        this.consumeOpenAiResponsesEvent(parsed);
        break;
      case "anthropic_messages":
        this.consumeAnthropicSseEvent(parsed);
        break;
      case "gemini_generate":
        this.consumeGeminiChunk(parsed);
        break;
      case "passthrough":
        break;
    }
  }

  private appendPreview(text: string): void {
    if (this.assistantText.length < MAX_ASSISTANT_PREVIEW_CHARS) {
      this.assistantText += text.slice(0, MAX_ASSISTANT_PREVIEW_CHARS - this.assistantText.length);
    }
  }

  // ---- OpenAI Chat Completions ----

  private consumeOpenAiChatChunk(data: Record<string, unknown>): void {
    if (typeof data["model"] === "string") {
      this.usage.model = data["model"];
    }
    if (isRecord(data["usage"])) {
      const u = data["usage"];
      this.usage.inputTokens = asNonNegInt(u["prompt_tokens"]);
      this.usage.outputTokens = asNonNegInt(u["completion_tokens"]);
      if (isRecord(u["prompt_tokens_details"])) {
        this.usage.cachedTokens = asNonNegInt(u["prompt_tokens_details"]["cached_tokens"]);
      }
    }

    const choices = data["choices"];
    if (!Array.isArray(choices)) return;
    for (const ch of choices) {
      if (!isRecord(ch)) continue;
      const delta = isRecord(ch["delta"]) ? ch["delta"] : isRecord(ch["message"]) ? ch["message"] : undefined;
      if (!delta) continue;
      if (typeof delta["content"] === "string") {
        this.appendPreview(delta["content"]);
      }
      const toolCalls = delta["tool_calls"];
      if (!Array.isArray(toolCalls)) continue;
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        if (!isRecord(tc)) continue;
        const idxKey = `oai_${typeof tc["index"] === "number" ? tc["index"] : i}`;
        const existing = this.toolCallAcc.get(idxKey) ?? {
          id: typeof tc["id"] === "string" ? tc["id"] : idxKey,
          name: "",
          argsRaw: ""
        };
        if (typeof tc["id"] === "string" && tc["id"]) existing.id = tc["id"];
        const fn = tc["function"];
        if (isRecord(fn)) {
          if (typeof fn["name"] === "string" && fn["name"]) existing.name = fn["name"];
          if (typeof fn["arguments"] === "string") existing.argsRaw += fn["arguments"];
        }
        this.toolCallAcc.set(idxKey, existing);
      }
    }
  }

  // ---- OpenAI Responses API ----

  private consumeOpenAiResponsesEvent(data: Record<string, unknown>): void {
    const evType = typeof data["type"] === "string" ? data["type"] : this.currentSseEvent;

    if (isRecord(data["response"])) {
      const resp = data["response"];
      if (typeof resp["id"] === "string") this.usage.responseId = resp["id"];
      if (typeof resp["model"] === "string") this.usage.model = resp["model"];
      this.consumeResponsesUsage(resp["usage"]);
      if (Array.isArray(resp["output"])) {
        this.consumeResponsesOutputItems(resp["output"]);
      }
    }

    if (evType === "response.output_text.delta" && typeof data["delta"] === "string") {
      this.appendPreview(data["delta"]);
    }

    if (evType === "response.output_item.added" || evType === "response.output_item.done") {
      const item = data["item"];
      if (isRecord(item) && item["type"] === "function_call") {
        const key =
          typeof item["id"] === "string"
            ? item["id"]
            : typeof item["call_id"] === "string"
              ? item["call_id"]
              : `resp_fc_${data["output_index"] ?? this.toolCallAcc.size}`;
        const callId =
          typeof item["call_id"] === "string"
            ? item["call_id"]
            : key;
        const existing = this.toolCallAcc.get(key) ?? { id: callId, name: "", argsRaw: "" };
        existing.id = callId;
        if (typeof item["name"] === "string" && item["name"]) existing.name = item["name"];
        if (typeof item["arguments"] === "string" && item["arguments"]) {
          existing.argsRaw = item["arguments"];
        }
        this.toolCallAcc.set(key, existing);
      }
    }

    if (evType === "response.function_call_arguments.delta" && typeof data["delta"] === "string") {
      const key =
        typeof data["item_id"] === "string"
          ? data["item_id"]
          : `resp_fc_${data["output_index"] ?? 0}`;
      const existing = this.toolCallAcc.get(key) ?? { id: key, name: "", argsRaw: "" };
      existing.argsRaw += data["delta"];
      this.toolCallAcc.set(key, existing);
    }
  }

  private consumeResponsesUsage(usageObj: unknown): void {
    if (!isRecord(usageObj)) return;
    const inputTok = asNonNegInt(usageObj["input_tokens"]);
    const outputTok = asNonNegInt(usageObj["output_tokens"]);
    if (inputTok > 0) this.usage.inputTokens = inputTok;
    if (outputTok > 0) this.usage.outputTokens = outputTok;
    if (isRecord(usageObj["input_tokens_details"])) {
      this.usage.cachedTokens = asNonNegInt(usageObj["input_tokens_details"]["cached_tokens"]);
    }
  }

  private consumeResponsesOutputItems(items: unknown[]): void {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!isRecord(item)) continue;
      if (item["type"] === "function_call") {
        const key =
          typeof item["call_id"] === "string"
            ? item["call_id"]
            : typeof item["id"] === "string"
              ? item["id"]
              : `resp_fc_${i}`;
        this.toolCallAcc.set(key, {
          id: key,
          name: typeof item["name"] === "string" ? item["name"] : "",
          argsRaw: typeof item["arguments"] === "string" ? item["arguments"] : ""
        });
      } else if (item["type"] === "message" && Array.isArray(item["content"])) {
        for (const c of item["content"]) {
          if (isRecord(c) && typeof c["text"] === "string") {
            this.appendPreview(c["text"]);
          }
        }
      }
    }
  }

  // ---- Anthropic Messages ----

  private consumeAnthropicSseEvent(data: Record<string, unknown>): void {
    const evType = typeof data["type"] === "string" ? data["type"] : this.currentSseEvent;

    if (evType === "message_start" && isRecord(data["message"])) {
      const msg = data["message"];
      if (typeof msg["model"] === "string") this.usage.model = msg["model"];
      if (isRecord(msg["usage"])) {
        this.consumeAnthropicUsage(msg["usage"]);
      }
      return;
    }

    if (evType === "content_block_start" && isRecord(data["content_block"])) {
      const block = data["content_block"];
      const idxKey = `anth_${typeof data["index"] === "number" ? data["index"] : this.toolCallAcc.size}`;
      if (block["type"] === "tool_use") {
        this.toolCallAcc.set(idxKey, {
          id: typeof block["id"] === "string" ? block["id"] : idxKey,
          name: typeof block["name"] === "string" ? block["name"] : "",
          argsRaw: ""
        });
      }
      return;
    }

    if (evType === "content_block_delta" && isRecord(data["delta"])) {
      const delta = data["delta"];
      if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
        this.appendPreview(delta["text"]);
      } else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
        const idxKey = `anth_${typeof data["index"] === "number" ? data["index"] : 0}`;
        const existing = this.toolCallAcc.get(idxKey);
        if (existing) {
          existing.argsRaw += delta["partial_json"];
        }
      }
      return;
    }

    if (evType === "message_delta" && isRecord(data["usage"])) {
      this.consumeAnthropicUsage(data["usage"]);
    }
  }

  private consumeAnthropicUsage(u: Record<string, unknown>): void {
    if (u["input_tokens"] !== undefined) {
      this.usage.inputTokens = asNonNegInt(u["input_tokens"]);
    }
    if (u["output_tokens"] !== undefined) {
      this.usage.outputTokens = asNonNegInt(u["output_tokens"]);
    }
    if (u["cache_read_input_tokens"] !== undefined) {
      this.usage.cachedTokens = asNonNegInt(u["cache_read_input_tokens"]);
    }
    if (u["cache_creation_input_tokens"] !== undefined) {
      this.usage.cacheCreationTokens = asNonNegInt(u["cache_creation_input_tokens"]);
    }
  }

  // ---- Google Gemini ----

  private consumeGeminiChunk(data: Record<string, unknown>): void {
    if (typeof data["modelVersion"] === "string") {
      this.usage.model = data["modelVersion"];
    }
    if (isRecord(data["usageMetadata"])) {
      const um = data["usageMetadata"];
      if (um["promptTokenCount"] !== undefined) {
        this.usage.inputTokens = asNonNegInt(um["promptTokenCount"]);
      }
      if (um["candidatesTokenCount"] !== undefined) {
        this.usage.outputTokens = asNonNegInt(um["candidatesTokenCount"]);
      }
      if (um["cachedContentTokenCount"] !== undefined) {
        this.usage.cachedTokens = asNonNegInt(um["cachedContentTokenCount"]);
      }
    }

    const candidates = data["candidates"];
    if (!Array.isArray(candidates)) return;
    for (const cand of candidates) {
      if (!isRecord(cand) || !isRecord(cand["content"])) continue;
      const parts = cand["content"]["parts"];
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!isRecord(part)) continue;
        if (typeof part["text"] === "string") {
          this.appendPreview(part["text"]);
        } else if (isRecord(part["functionCall"])) {
          const fc = part["functionCall"];
          const name = typeof fc["name"] === "string" ? fc["name"] : "";
          const argsObj = isRecord(fc["args"]) ? fc["args"] : {};
          const key = `gem_${this.toolCallAcc.size}_${name}`;
          this.toolCallAcc.set(key, {
            id: key,
            name,
            argsRaw: JSON.stringify(argsObj),
            argsObj
          });
        }
      }
    }
  }

  // ---- Non-Streaming JSON ----

  private consumeNonStreamJson(data: Record<string, unknown>): void {
    switch (this.endpointKind) {
      case "openai_chat":
        this.consumeOpenAiChatChunk(data);
        break;
      case "openai_responses":
        if (typeof data["id"] === "string") this.usage.responseId = data["id"];
        if (typeof data["model"] === "string") this.usage.model = data["model"];
        this.consumeResponsesUsage(data["usage"]);
        if (Array.isArray(data["output"])) {
          this.consumeResponsesOutputItems(data["output"]);
        }
        break;
      case "anthropic_messages":
        if (typeof data["model"] === "string") this.usage.model = data["model"];
        if (isRecord(data["usage"])) this.consumeAnthropicUsage(data["usage"]);
        if (Array.isArray(data["content"])) {
          for (let i = 0; i < data["content"].length; i++) {
            const block = data["content"][i];
            if (!isRecord(block)) continue;
            if (block["type"] === "text" && typeof block["text"] === "string") {
              this.appendPreview(block["text"]);
            } else if (block["type"] === "tool_use") {
              const id = typeof block["id"] === "string" ? block["id"] : `anth_${i}`;
              const name = typeof block["name"] === "string" ? block["name"] : "";
              const inputObj = isRecord(block["input"]) ? block["input"] : {};
              this.toolCallAcc.set(id, {
                id,
                name,
                argsRaw: JSON.stringify(inputObj),
                argsObj: inputObj
              });
            }
          }
        }
        break;
      case "gemini_generate":
        this.consumeGeminiChunk(data);
        break;
      case "passthrough":
        break;
    }
  }
}
