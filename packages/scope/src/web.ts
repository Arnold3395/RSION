import { sha256Hex } from "@rsion/uhal";

/** Top-level URL segments that indicate generic routes rather than tenant/org names. */
const GENERIC_WEB_SEGMENTS = new Set([
  "api",
  "v1",
  "v2",
  "v3",
  "v4",
  "auth",
  "login",
  "logout",
  "signin",
  "sign-in",
  "signup",
  "sign-up",
  "register",
  "oauth",
  "oauth2",
  "sso",
  "callback",
  "settings",
  "account",
  "accounts",
  "profile",
  "admin",
  "dashboard",
  "home",
  "index",
  "search",
  "explore",
  "help",
  "docs",
  "doc",
  "documentation",
  "support",
  "pricing",
  "about",
  "contact",
  "privacy",
  "terms",
  "status",
  "health",
  "healthz",
  "metrics",
  "static",
  "assets",
  "public",
  "images",
  "img",
  "js",
  "css",
  "fonts",
  "app",
  "apps",
  "new",
  "edit",
  "create",
  "delete",
  "view",
  "files",
  "blob",
  "tree",
  "issues",
  "pulls",
  "projects",
  "boards",
  "tasks",
  "inbox",
  "notifications",
  "billing",
  "checkout",
  "cart",
  "products",
  "items",
  "users",
  "user",
  "me",
  "feed",
  "watch",
  "channel",
  "channels",
  "messages",
  "chat",
  "graphql",
  "ws",
  "wss",
  "webhook",
  "webhooks",
  "c",
  "r",
  "u",
  "p",
  "s",
  "w"
]);

/** Container segments that wrap a tenant slug in the immediately following path segment. */
const TENANT_CONTAINER_SEGMENTS = new Set([
  "org",
  "orgs",
  "organization",
  "organizations",
  "workspace",
  "workspaces",
  "tenant",
  "tenants",
  "team",
  "teams"
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_NUMERIC_RE = /^\d+$/;
const LONG_HEX_ID_RE = /^[0-9a-f]{16,}$/i;
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i;
const VALID_TENANT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export interface WebOriginScopeInfo {
  /** Normalized host (with non-default port if present), never contains credentials. */
  host: string;
  /** Origin string `scheme://host` without credentials, path, or query. */
  origin: string;
  /** Extracted tenant slug if present. */
  tenant?: string;
  /** Deterministic `web:<host>[/<tenant>]` projectId. */
  projectId: string;
  /** Deterministic non-ID path prefix (e.g. `acme/issues` or `dashboard/billing`), if present. */
  subScope?: string;
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function isEntityIdSegment(seg: string): boolean {
  return PURE_NUMERIC_RE.test(seg) || UUID_RE.test(seg) || LONG_HEX_ID_RE.test(seg);
}

function isValidTenantCandidate(seg: string): boolean {
  if (!seg || seg.length < 2 || seg.length > 48) return false;
  if (!VALID_TENANT_RE.test(seg)) return false;
  if (GENERIC_WEB_SEGMENTS.has(seg) || TENANT_CONTAINER_SEGMENTS.has(seg)) return false;
  if (isEntityIdSegment(seg)) return false;
  if (FILE_EXT_RE.test(seg)) return false;
  return true;
}

/**
 * Parses an `http:` or `https:` URL into a credential-free `web_origin` ProjectScope.
 * Returns `null` for non-HTTP(S) schemes or malformed URLs.
 */
export function resolveWebOriginScope(rawUrl: string): WebOriginScopeInfo | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return null;

  // WHATWG URL already omits default ports (80 for http, 443 for https),
  // but check explicitly to be airtight.
  const isDefaultPort =
    !parsed.port ||
    (protocol === "http:" && parsed.port === "80") ||
    (protocol === "https:" && parsed.port === "443");
  const host = isDefaultPort ? hostname : `${hostname}:${parsed.port}`;
  const origin = `${protocol}//${host}`;

  const segments = parsed.pathname
    .split("/")
    .map((s) => safeDecodeSegment(s).trim().toLowerCase())
    .filter((s) => s.length > 0);

  let tenant: string | undefined;
  if (segments.length > 0) {
    const first = segments[0]!;
    if (TENANT_CONTAINER_SEGMENTS.has(first) && segments[1] && isValidTenantCandidate(segments[1])) {
      tenant = segments[1];
    } else if (isValidTenantCandidate(first)) {
      tenant = first;
    }
  }

  // Extract a stable, ID-stripped path prefix (up to 2 non-ID segments) as subScope
  const stableSegments: string[] = [];
  for (const seg of segments) {
    if (isEntityIdSegment(seg) || FILE_EXT_RE.test(seg)) break;
    if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(seg)) break;
    stableSegments.push(seg);
    if (stableSegments.length >= 2) break;
  }
  const subScope = stableSegments.length > 0 ? stableSegments.join("/") : undefined;

  let projectId = tenant ? `web:${host}/${tenant}` : `web:${host}`;
  if (projectId.length > 256) {
    const suffix = `:${sha256Hex(projectId).slice(0, 16)}`;
    projectId = projectId.slice(0, 256 - suffix.length) + suffix;
  }

  return {
    host,
    origin,
    ...(tenant ? { tenant } : {}),
    projectId,
    ...(subScope ? { subScope } : {})
  };
}
