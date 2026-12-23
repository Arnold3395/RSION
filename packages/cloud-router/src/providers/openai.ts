import { toOpenAIStrictJsonSchema } from "@rsion/uhal";
import { CloudProviderError } from "../errors.js";
import type { RawProviderCallInput, RawProviderCallOutput } from "../types.js";
import { fetchJsonWithRetry } from "./http-utils.js";

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      refusal?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

export async function callOpenAIStructured(
  input: RawProviderCallInput
): Promise<RawProviderCallOutput> {
  const base = (input.tierConfig.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const url = `${base}/chat/completions`;
  const strictSchema = toOpenAIStrictJsonSchema(input.wireSchema);

  const raw = (await fetchJsonWithRetry({
    provider: "openai",
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${input.apiKey}`
    },
    body: {
      model: input.tierConfig.model,
      max_tokens: input.tierConfig.maxOutputTokens,
      temperature: 0,
      messages: [
        { role: "system", content: input.systemPrompt },
        { role: "user", content: input.userPrompt }
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: input.schemaName,
          strict: true,
          schema: strictSchema
        }
      }
    },
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
    maxRetries: input.maxRetries,
    baseRetryDelayMs: input.baseRetryDelayMs
  })) as OpenAIChatResponse;

  const msg = raw.choices?.[0]?.message;
  if (msg?.refusal) {
    throw new CloudProviderError({
      provider: "openai",
      retryable: false,
      message: `Model refused structured output: ${msg.refusal}`
    });
  }
  const content = msg?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new CloudProviderError({
      provider: "openai",
      retryable: false,
      message: "Empty message.content in OpenAI response"
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new CloudProviderError({
      provider: "openai",
      retryable: false,
      message: "OpenAI message.content was not valid JSON"
    });
  }

  return {
    rawData: parsed,
    inputTokens: raw.usage?.prompt_tokens ?? 0,
    cachedInputTokens: raw.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens: raw.usage?.completion_tokens ?? 0
  };
}
