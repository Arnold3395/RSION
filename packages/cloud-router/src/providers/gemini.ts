import { toGeminiJsonSchema } from "@rsion/uhal";
import { CloudProviderError } from "../errors.js";
import type { RawProviderCallInput, RawProviderCallOutput } from "../types.js";
import { fetchJsonWithRetry } from "./http-utils.js";

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

export async function callGeminiStructured(
  input: RawProviderCallInput
): Promise<RawProviderCallOutput> {
  const base = (input.tierConfig.baseUrl || "https://generativelanguage.googleapis.com").replace(
    /\/+$/,
    ""
  );
  // NEVER pass ?key= in URL; always authenticate via x-goog-api-key header
  const url = `${base}/v1beta/models/${encodeURIComponent(input.tierConfig.model)}:generateContent`;
  const responseJsonSchema = toGeminiJsonSchema(input.wireSchema);

  const raw = (await fetchJsonWithRetry({
    provider: "gemini",
    url,
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": input.apiKey
    },
    body: {
      systemInstruction: {
        parts: [{ text: input.systemPrompt }]
      },
      contents: [
        {
          role: "user",
          parts: [{ text: input.userPrompt }]
        }
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: input.tierConfig.maxOutputTokens,
        responseMimeType: "application/json",
        responseJsonSchema
      }
    },
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
    maxRetries: input.maxRetries,
    baseRetryDelayMs: input.baseRetryDelayMs
  })) as GeminiGenerateContentResponse;

  const text = raw.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("")
    .trim();
  if (!text) {
    throw new CloudProviderError({
      provider: "gemini",
      retryable: false,
      message: "Empty candidates[0].content.parts text in Gemini response"
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CloudProviderError({
      provider: "gemini",
      retryable: false,
      message: "Gemini response text was not valid JSON"
    });
  }

  return {
    rawData: parsed,
    inputTokens: raw.usageMetadata?.promptTokenCount ?? 0,
    cachedInputTokens: raw.usageMetadata?.cachedContentTokenCount ?? 0,
    outputTokens: raw.usageMetadata?.candidatesTokenCount ?? 0
  };
}
