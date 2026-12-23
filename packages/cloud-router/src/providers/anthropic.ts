import { toOpenAIStrictJsonSchema } from "@rsion/uhal";
import { CloudProviderError } from "../errors.js";
import type { RawProviderCallInput, RawProviderCallOutput } from "../types.js";
import { fetchJsonWithRetry } from "./http-utils.js";

interface AnthropicMessagesResponse {
  content?: Array<
    | { type: "tool_use"; name?: string; input?: unknown }
    | { type: "text"; text?: string }
  >;
  usage?: {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
  };
}

export async function callAnthropicStructured(
  input: RawProviderCallInput
): Promise<RawProviderCallOutput> {
  const rawBase = (input.tierConfig.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  // Defensive guard against double /v1/v1/messages if user included /v1 in custom baseUrl
  const base = rawBase.endsWith("/v1") ? rawBase.slice(0, -3) : rawBase;
  const url = `${base}/v1/messages`;
  const inputSchema = toOpenAIStrictJsonSchema(input.wireSchema);

  const raw = (await fetchJsonWithRetry({
    provider: "anthropic",
    url,
    headers: {
      "content-type": "application/json",
      "x-api-key": input.apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: {
      model: input.tierConfig.model,
      max_tokens: input.tierConfig.maxOutputTokens,
      temperature: 0,
      system: input.systemPrompt,
      messages: [{ role: "user", content: input.userPrompt }],
      tools: [
        {
          name: input.schemaName,
          description: `Return structured output conforming to ${input.schemaName}`,
          input_schema: inputSchema
        }
      ],
      tool_choice: {
        type: "tool",
        name: input.schemaName
      }
    },
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
    maxRetries: input.maxRetries,
    baseRetryDelayMs: input.baseRetryDelayMs
  })) as AnthropicMessagesResponse;

  const blocks = raw.content ?? [];
  const toolBlock =
    blocks.find((b) => b.type === "tool_use" && b.name === input.schemaName) ??
    blocks.find((b) => b.type === "tool_use");

  let parsed: unknown;
  if (toolBlock && toolBlock.type === "tool_use" && toolBlock.input !== undefined) {
    parsed = toolBlock.input;
  } else {
    const textBlock = blocks.find((b) => b.type === "text");
    if (textBlock && textBlock.type === "text" && textBlock.text) {
      try {
        parsed = JSON.parse(textBlock.text);
      } catch {
        throw new CloudProviderError({
          provider: "anthropic",
          retryable: false,
          message: "Anthropic response had neither tool_use block nor valid JSON text"
        });
      }
    } else {
      throw new CloudProviderError({
        provider: "anthropic",
        retryable: false,
        message: "Anthropic response missing expected tool_use structured output"
      });
    }
  }

  return {
    rawData: parsed,
    inputTokens:
      (raw.usage?.input_tokens ?? 0) +
      (raw.usage?.cache_read_input_tokens ?? 0) +
      (raw.usage?.cache_creation_input_tokens ?? 0),
    cachedInputTokens: raw.usage?.cache_read_input_tokens ?? 0,
    outputTokens: raw.usage?.output_tokens ?? 0
  };
}
