import { estimateTokens, type CloudProviderKind } from "@rsion/uhal";
import { CloudProviderError } from "../errors.js";

/** Strips sensitive query params (`key`, `api_key`, `token`) & userinfo before any log or error. */
export function sanitizeUrlForLogs(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    for (const key of ["key", "api_key", "apikey", "access_token", "token"]) {
      if (u.searchParams.has(key)) {
        u.searchParams.set(key, "<REDACTED>");
      }
    }
    return u.toString();
  } catch {
    return rawUrl.replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1<REDACTED>");
  }
}

export function truncateToTokenCap(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }
  const approxMaxBytes = Math.max(64, Math.floor(maxTokens * 3.6));
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= approxMaxBytes) {
    return text;
  }
  // Safe slice avoiding splitting a multi-byte UTF-8 sequence awkwardly
  const sliced = buf.subarray(0, approxMaxBytes).toString("utf8");
  return `${sliced}\n...[truncated to ${maxTokens} token reflection cap]`;
}

export function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.min(30_000, Math.max(0, Math.round(Number(trimmed) * 1000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(30_000, Math.max(0, parsedDate - Date.now()));
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchJsonWithRetry(params: {
  provider: CloudProviderKind;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  maxRetries: number;
  baseRetryDelayMs: number;
}): Promise<unknown> {
  const safeUrl = sanitizeUrlForLogs(params.url);
  let lastErr: CloudProviderError | undefined;

  for (let attempt = 0; attempt <= params.maxRetries; attempt++) {
    try {
      const response = await params.fetchImpl(params.url, {
        method: "POST",
        headers: params.headers,
        body: JSON.stringify(params.body),
        signal: AbortSignal.timeout(params.timeoutMs)
      });

      if (response.ok) {
        const text = await response.text();
        try {
          return JSON.parse(text);
        } catch {
          throw new CloudProviderError({
            provider: params.provider,
            statusCode: response.status,
            retryable: false,
            message: `Invalid JSON body from ${safeUrl}`
          });
        }
      }

      const retryable = response.status === 429 || response.status >= 500;
      const errText = (await response.text().catch(() => "")).slice(0, 300);
      lastErr = new CloudProviderError({
        provider: params.provider,
        statusCode: response.status,
        retryable,
        message: `HTTP ${response.status} from ${safeUrl}: ${errText}`
      });

      if (!retryable || attempt === params.maxRetries) {
        throw lastErr;
      }

      const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
      const jitter = Math.floor(Math.random() * Math.max(10, params.baseRetryDelayMs * 0.25));
      const delayMs =
        retryAfter !== null ? retryAfter : params.baseRetryDelayMs * Math.pow(2, attempt) + jitter;
      await sleep(delayMs);
    } catch (err) {
      if (err instanceof CloudProviderError) {
        if (!err.retryable || attempt === params.maxRetries) {
          throw err;
        }
        lastErr = err;
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const causeMsg =
        err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : "";
      lastErr = new CloudProviderError({
        provider: params.provider,
        retryable: true,
        message: `Network/timeout error calling ${safeUrl}: ${msg}${causeMsg}`
      });
      if (attempt === params.maxRetries) {
        throw lastErr;
      }
      await sleep(params.baseRetryDelayMs * Math.pow(2, attempt));
    }
  }

  throw (
    lastErr ??
    new CloudProviderError({
      provider: params.provider,
      retryable: false,
      message: `Exhausted retries calling ${safeUrl}`
    })
  );
}
