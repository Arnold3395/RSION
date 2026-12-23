import type * as http from "node:http";
import type {
  LlmEndpointKind,
  LlmProviderKind,
  ProxyUpstreamsConfig,
  ResolvedProxyRoute
} from "./types.js";

export const DEFAULT_MAX_DECORATE_BODY_BYTES = 10 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const STANDARD_PROVIDER_HOSTS = new Set([
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com"
]);

/** RFC 7230 hop-by-hop headers that MUST NEVER be forwarded across proxy boundaries. */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade"
]);

export class ProxyRouteError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ProxyRouteError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Ensures the proxy ONLY binds to loopback addresses (`127.0.0.1`, `localhost`, `::1`). */
export function assertLoopbackHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `RSION LLM proxy MUST bind to a loopback address only (got "${host}"); refusing non-loopback bind`
    );
  }
  return host.trim();
}

/** Strips query strings (including Gemini `?key=...`) and credentials before any log output. */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl, "http://127.0.0.1");
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    const qIdx = rawUrl.indexOf("?");
    return qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  }
}

/** Strips query strings from a request path before logging. */
export function sanitizePathForLog(rawPath: string | undefined): string {
  if (!rawPath) return "/";
  const qIdx = rawPath.indexOf("?");
  return qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
}

function isBlockedMetadataOrSpecialHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "0.0.0.0" || lower === "::" || lower === "metadata.google.internal") {
    return true;
  }
  // Link-local IPv4 (169.254.0.0/16 — AWS/GCP/Azure metadata endpoint 169.254.169.254)
  if (lower.startsWith("169.254.")) return true;
  // IPv6 link-local (fe80::/10) or unique-local cloud metadata (fd00:ec2::254)
  if (lower.startsWith("fe80:") || lower.startsWith("fd00:ec2:")) return true;
  // IPv4-mapped IPv6 metadata
  if (lower.startsWith("::ffff:169.254.") || lower === "::ffff:0.0.0.0") return true;
  return false;
}

export function buildAllowedUpstreamHosts(
  upstreams: ProxyUpstreamsConfig,
  extraAllowedHosts?: readonly string[]
): Set<string> {
  const allowed = new Set<string>(STANDARD_PROVIDER_HOSTS);
  for (const base of [upstreams.openai, upstreams.anthropic, upstreams.gemini]) {
    try {
      const parsed = new URL(base);
      allowed.add(parsed.hostname.toLowerCase());
    } catch {
      // Validated when resolved
    }
  }
  if (extraAllowedHosts) {
    for (const h of extraAllowedHosts) {
      const trimmed = h.trim().toLowerCase();
      if (trimmed) allowed.add(trimmed);
    }
  }
  return allowed;
}

/**
 * Validates an upstream URL against SSRF rules:
 * - Only `http:` or `https:` schemes allowed
 * - No embedded URL credentials (`user:pass@host`)
 * - Blocks cloud metadata / link-local hosts (`169.254.169.254`, `0.0.0.0`, etc.)
 * - Requires hostname to match allowlist (configured upstreams, standard provider hosts,
 *   or loopback when `allowOverride` is enabled for local test harnesses).
 */
export function validateUpstreamUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
  allowLoopback = false
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProxyRouteError(400, "invalid_upstream_url", "Invalid upstream URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProxyRouteError(
      403,
      "ssrf_blocked_scheme",
      `Disallowed upstream protocol "${parsed.protocol}"`
    );
  }

  if (parsed.username || parsed.password) {
    throw new ProxyRouteError(
      403,
      "ssrf_blocked_credentials",
      "Upstream URL must not contain embedded credentials"
    );
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (isBlockedMetadataOrSpecialHost(hostLower)) {
    throw new ProxyRouteError(
      403,
      "ssrf_blocked_host",
      `Upstream host "${hostLower}" is blocked by SSRF guard`
    );
  }

  const isLoopback = LOOPBACK_HOSTS.has(hostLower) || hostLower === "::1";
  if (!allowedHosts.has(hostLower) && !(allowLoopback && isLoopback)) {
    throw new ProxyRouteError(
      403,
      "ssrf_host_not_allowed",
      `Upstream host "${hostLower}" is not in the proxy allowlist`
    );
  }

  return parsed;
}

function joinBaseAndPath(baseUrl: URL, subpath: string, search: string): URL {
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  let cleanSub = subpath.startsWith("/") ? subpath : `/${subpath}`;

  // Avoid accidental double /v1/v1/ when base already ends in /v1 and subpath also starts with /v1/
  if (basePath.endsWith("/v1") && (cleanSub === "/v1" || cleanSub.startsWith("/v1/"))) {
    cleanSub = cleanSub.slice(3) || "/";
  }

  const joined = `${baseUrl.origin}${basePath}${cleanSub}${search}`;
  return new URL(joined);
}

function classifyEndpoint(
  provider: LlmProviderKind,
  method: string,
  subpath: string
): LlmEndpointKind {
  if (method.toUpperCase() !== "POST") return "passthrough";
  const clean = subpath.replace(/\/+$/, "");

  if (provider === "openai") {
    if (clean === "/chat/completions" || clean === "/v1/chat/completions") {
      return "openai_chat";
    }
    if (clean === "/responses" || clean === "/v1/responses") {
      return "openai_responses";
    }
    return "passthrough";
  }

  if (provider === "anthropic") {
    if (clean === "/v1/messages" || clean === "/messages") {
      return "anthropic_messages";
    }
    return "passthrough";
  }

  if (provider === "gemini") {
    if (/\/models\/[^/:]+:(?:streamGenerateContent|generateContent)$/i.test(clean)) {
      return "gemini_generate";
    }
    return "passthrough";
  }

  return "passthrough";
}

/**
 * Resolves incoming proxy path (`/v1/openai/*`, `/v1/anthropic/*`, `/v1/gemini/*`) to its
 * provider, endpoint kind, and SSRF-validated upstream URL.
 */
export function resolveProxyRoute(
  reqUrl: string,
  method: string,
  headers: http.IncomingHttpHeaders,
  upstreams: ProxyUpstreamsConfig,
  allowedHosts: ReadonlySet<string>,
  allowUpstreamHeaderOverride: boolean
): ResolvedProxyRoute {
  const parsedIncoming = new URL(reqUrl, "http://127.0.0.1");
  const pathname = parsedIncoming.pathname;
  const search = parsedIncoming.search;

  let provider: LlmProviderKind;
  let subpath: string;

  if (pathname === "/v1/openai" || pathname.startsWith("/v1/openai/")) {
    provider = "openai";
    subpath = pathname.slice("/v1/openai".length) || "/";
  } else if (pathname === "/v1/anthropic" || pathname.startsWith("/v1/anthropic/")) {
    provider = "anthropic";
    subpath = pathname.slice("/v1/anthropic".length) || "/";
    // Normalize custom Anthropic clients omitting `/v1` (`/messages` -> `/v1/messages`)
    if (subpath === "/messages" || subpath.startsWith("/messages/")) {
      subpath = `/v1${subpath}`;
    }
  } else if (pathname === "/v1/gemini" || pathname.startsWith("/v1/gemini/")) {
    provider = "gemini";
    subpath = pathname.slice("/v1/gemini".length) || "/";
  } else {
    throw new ProxyRouteError(
      404,
      "unknown_route",
      `Unsupported proxy route "${sanitizePathForLog(reqUrl)}". Expected /v1/openai/*, /v1/anthropic/*, or /v1/gemini/*`
    );
  }

  const overrideHeaderRaw = headers["x-rsion-upstream"];
  const overrideHeader = Array.isArray(overrideHeaderRaw)
    ? overrideHeaderRaw[0]
    : overrideHeaderRaw;

  let baseStr = upstreams[provider];
  if (overrideHeader !== undefined && overrideHeader.trim().length > 0) {
    if (!allowUpstreamHeaderOverride) {
      throw new ProxyRouteError(
        403,
        "upstream_override_disabled",
        "X-RSION-Upstream header override is disabled by SSRF policy"
      );
    }
    baseStr = overrideHeader.trim();
  }

  const validatedBase = validateUpstreamUrl(baseStr, allowedHosts, allowUpstreamHeaderOverride);
  const upstreamUrl = joinBaseAndPath(validatedBase, subpath, search);
  const endpointKind = classifyEndpoint(provider, method, subpath);

  const isStreamingHint =
    provider === "gemini" &&
    (subpath.includes(":streamGenerateContent") ||
      parsedIncoming.searchParams.get("alt")?.toLowerCase() === "sse");

  return {
    provider,
    endpointKind,
    upstreamUrl,
    subpath,
    isStreamingHint
  };
}

/**
 * Builds sanitized upstream request headers per TECH_SPEC §11.5:
 * - Strips all `x-rsion-*` headers
 * - Strips all hop-by-hop headers (plus any names declared in `Connection`)
 * - Strips `host` (node:http computes fresh `Host` from upstreamUrl)
 * - Preserves caller auth & provider headers (`authorization`, `x-api-key`, `anthropic-version`,
 *   `anthropic-beta`, `x-goog-api-key`, `content-type`, etc.)
 * - Forces `accept-encoding: identity` so SSE telemetry tap always receives uncompressed UTF-8
 * - When `mutatedBodyLength` is provided, recomputes exact `content-length`
 */
export function buildUpstreamHeaders(
  incoming: http.IncomingHttpHeaders,
  mutatedBodyLength?: number
): http.OutgoingHttpHeaders {
  const dynamicHop = new Set<string>();
  const connHeader = incoming["connection"];
  const connList = Array.isArray(connHeader) ? connHeader.join(",") : (connHeader ?? "");
  for (const part of connList.split(",")) {
    const token = part.trim().toLowerCase();
    if (token) dynamicHop.add(token);
  }

  const out: http.OutgoingHttpHeaders = {};
  for (const [rawKey, val] of Object.entries(incoming)) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === "host") continue;
    if (key.startsWith("x-rsion-")) continue;
    if (HOP_BY_HOP_HEADERS.has(key) || dynamicHop.has(key)) continue;
    if (key === "accept-encoding") continue;
    if (mutatedBodyLength !== undefined && key === "content-length") continue;
    out[key] = val;
  }

  // Force uncompressed upstream payloads for zero-buffering UTF-8 SSE tapping
  out["accept-encoding"] = "identity";

  if (mutatedBodyLength !== undefined) {
    out["content-length"] = String(mutatedBodyLength);
  }

  return out;
}

/**
 * Copies upstream response headers for downstream forwarding, stripping hop-by-hop headers.
 * For streaming responses, drops `content-length` so chunked streaming stays valid.
 */
export function buildDownstreamResponseHeaders(
  upstreamHeaders: http.IncomingHttpHeaders,
  isStreaming: boolean
): http.OutgoingHttpHeaders {
  const dynamicHop = new Set<string>();
  const connHeader = upstreamHeaders["connection"];
  const connList = Array.isArray(connHeader) ? connHeader.join(",") : (connHeader ?? "");
  for (const part of connList.split(",")) {
    const token = part.trim().toLowerCase();
    if (token) dynamicHop.add(token);
  }

  const out: http.OutgoingHttpHeaders = {};
  for (const [rawKey, val] of Object.entries(upstreamHeaders)) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || dynamicHop.has(key)) continue;
    if (isStreaming && key === "content-length") continue;
    out[key] = val;
  }

  if (isStreaming) {
    out["cache-control"] = out["cache-control"] ?? "no-cache";
    out["x-accel-buffering"] = "no";
  }

  return out;
}

export function isJsonContentType(contentType: string | string[] | undefined): boolean {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  if (!raw) return false;
  return /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(raw);
}

export function getSingleHeader(
  headers: http.IncomingHttpHeaders,
  name: string
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0]?.trim() || undefined;
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}
