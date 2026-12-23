import {
  PolicyKeySchema,
  SENSITIVITY_RANK,
  SensitivityTierSchema,
  computePolicyKeyHash,
  type PolicyHints,
  type PolicyKey,
  type PolicyRule,
  type RsionConfig,
  type SensitivityTier
} from "@rsion/uhal";

export type PolicyConfigSlice = Pick<
  RsionConfig["policies"],
  "defaultAuthContext" | "defaultSensitivityTier" | "allowHeaderPolicyOverride" | "rules"
>;

export interface PolicyResolveContext {
  readonly projectId: string;
  readonly hostId?: string;
  readonly webOrigin?: string;
  /** Explicit PolicyKey passed by a trusted local control API caller. */
  readonly explicitPolicyKey?: Partial<Omit<PolicyKey, "projectId">> & { projectId?: string };
  /** Structured policy hints (e.g., extracted from proxy/adapter headers). */
  readonly policyHints?: PolicyHints;
  /** Raw HTTP headers map for `X-RSION-Auth-Context` / `X-RSION-Sensitivity`. */
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** True only for authenticated local control API calls permitted to set PolicyKey directly. */
  readonly trustedControlApi?: boolean;
}

export class PolicyKeyViolationError extends Error {
  readonly assetKey: PolicyKey;
  readonly requestKey: PolicyKey;

  constructor(assetKey: PolicyKey, requestKey: PolicyKey, message?: string) {
    super(
      message ??
        `EvoPrivacy PolicyKey denied: asset (${assetKey.projectId}, ${assetKey.authContext}, ${assetKey.sensitivityTier}) cannot be served to (${requestKey.projectId}, ${requestKey.authContext}, ${requestKey.sensitivityTier})`
    );
    this.name = "PolicyKeyViolationError";
    this.assetKey = assetKey;
    this.requestKey = requestKey;
  }
}

export type PolicyBindingErrorCode =
  | "GATE3_POLICY_MISSING_SOURCES"
  | "GATE3_POLICY_MIXED_SOURCES"
  | "GATE3_POLICY_MISMATCH"
  | "GATE3_POLICY_DOWNGRADE";

export interface PolicyKeyBindingResult {
  readonly valid: boolean;
  readonly reasonCode?: PolicyBindingErrorCode;
  readonly message: string;
  readonly requiredMinTier?: SensitivityTier;
}

const DEFAULT_POLICIES: PolicyConfigSlice = Object.freeze({
  defaultAuthContext: "local_dev",
  defaultSensitivityTier: "internal",
  allowHeaderPolicyOverride: false,
  rules: Object.freeze([]) as unknown as PolicyRule[]
});

/**
 * EvoPrivacy strict subset enforcement (TECH_SPEC §4.2):
 * An asset may ONLY be retrieved/injected if:
 * 1. Exact `projectId` match
 * 2. Exact `authContext` match
 * 3. `SENSITIVITY_RANK[assetKey.sensitivityTier] <= SENSITIVITY_RANK[reqKey.sensitivityTier]`
 */
export function assertPolicyKeyAllowed(assetKey: PolicyKey, reqKey: PolicyKey): boolean {
  return (
    assetKey.projectId === reqKey.projectId &&
    assetKey.authContext === reqKey.authContext &&
    SENSITIVITY_RANK[assetKey.sensitivityTier] <= SENSITIVITY_RANK[reqKey.sensitivityTier]
  );
}

/** Throwing assertion wrapper around `assertPolicyKeyAllowed`. */
export function requirePolicyKeyAllowed(assetKey: PolicyKey, reqKey: PolicyKey): void {
  if (!assertPolicyKeyAllowed(assetKey, reqKey)) {
    throw new PolicyKeyViolationError(assetKey, reqKey);
  }
}

/**
 * Safe linear glob matcher (`*`, `?`) for PolicyRule `matchProjectGlob` / `matchHostId` / `matchWebOrigin`.
 * Zero ReDoS risk (uses dynamic programming / two-pointer linear matching).
 */
export function matchPolicyGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const v = value.toLowerCase();
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) {
      pi += 1;
      vi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      // Collapse consecutive '*'
      while (pi < p.length && p[pi] === "*") {
        pi += 1;
      }
      starIdx = pi - 1;
      matchIdx = vi;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") {
    pi += 1;
  }
  return pi === p.length;
}

function getHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  targetName: string
): string | undefined {
  if (!headers) return undefined;
  const targetLower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== targetLower) continue;
    if (typeof v === "string") {
      const trimmed = v.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (Array.isArray(v) && typeof v[0] === "string") {
      const trimmed = v[0].trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
  }
  return undefined;
}

function normalizeWebOriginForMatch(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    return parsed.host + (parsed.pathname !== "/" ? parsed.pathname.replace(/\/$/, "") : "");
  } catch {
    return trimmed.replace(/^web:/, "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  }
}

function ruleMatches(rule: PolicyRule, ctx: PolicyResolveContext): boolean {
  if (rule.matchProjectGlob !== undefined) {
    if (!matchPolicyGlob(rule.matchProjectGlob, ctx.projectId)) {
      return false;
    }
  }
  if (rule.matchHostId !== undefined) {
    if (!ctx.hostId || !matchPolicyGlob(rule.matchHostId, ctx.hostId)) {
      return false;
    }
  }
  if (rule.matchWebOrigin !== undefined) {
    const candidateOrigins: string[] = [];
    if (ctx.webOrigin) {
      candidateOrigins.push(ctx.webOrigin);
      candidateOrigins.push(normalizeWebOriginForMatch(ctx.webOrigin));
    }
    if (ctx.projectId.startsWith("web:")) {
      const stripped = ctx.projectId.slice(4);
      candidateOrigins.push(ctx.projectId);
      candidateOrigins.push(stripped);
      candidateOrigins.push(normalizeWebOriginForMatch(stripped));
    }
    if (candidateOrigins.length === 0) {
      return false;
    }
    const normalizedPattern = rule.matchWebOrigin.includes("://")
      ? normalizeWebOriginForMatch(rule.matchWebOrigin)
      : rule.matchWebOrigin;
    const matched = candidateOrigins.some(
      (origin) =>
        matchPolicyGlob(rule.matchWebOrigin!, origin) ||
        matchPolicyGlob(normalizedPattern, origin)
    );
    if (!matched) {
      return false;
    }
  }
  return true;
}

function extractPoliciesConfig(
  config?: Pick<RsionConfig, "policies"> | PolicyConfigSlice
): PolicyConfigSlice {
  if (!config) return DEFAULT_POLICIES;
  if ("policies" in config && config.policies) {
    return config.policies;
  }
  return config as PolicyConfigSlice;
}

function parseValidTier(raw: string | undefined): SensitivityTier | undefined {
  if (!raw) return undefined;
  const parsed = SensitivityTierSchema.safeParse(raw.trim().toLowerCase());
  return parsed.success ? parsed.data : undefined;
}

/**
 * Authoritative daemon-side EvoPrivacy PolicyKey resolution (TECH_SPEC §4.2):
 * 1. Trusted control API explicit PolicyKey OR header/hints override (ONLY when `allowHeaderPolicyOverride === true`)
 * 2. Ordered `config.policies.rules[]` (first matching rule wins)
 * 3. Config defaults (`local_dev` / `internal`)
 *
 * Always binds the resulting PolicyKey to `ctx.projectId`.
 */
export function resolvePolicyKey(
  ctx: PolicyResolveContext,
  config?: Pick<RsionConfig, "policies"> | PolicyConfigSlice
): PolicyKey {
  const policies = extractPoliciesConfig(config);

  // Step 2 & 3 baseline: find first matching rule or default fallback.
  let baseAuthContext = policies.defaultAuthContext || "local_dev";
  let baseTier: SensitivityTier = policies.defaultSensitivityTier || "internal";

  for (const rule of policies.rules) {
    if (ruleMatches(rule, ctx)) {
      baseAuthContext = rule.authContext;
      baseTier = rule.sensitivityTier;
      break;
    }
  }

  // Step 1a: Authenticated control API explicit override (never overrides projectId).
  if (ctx.trustedControlApi && ctx.explicitPolicyKey) {
    const auth = ctx.explicitPolicyKey.authContext?.trim();
    const tier = parseValidTier(ctx.explicitPolicyKey.sensitivityTier);
    return PolicyKeySchema.parse({
      projectId: ctx.projectId,
      authContext: auth && auth.length > 0 ? auth : baseAuthContext,
      sensitivityTier: tier ?? baseTier
    });
  }

  // Step 1b: Header / policyHints override ONLY when explicitly enabled in config.
  if (policies.allowHeaderPolicyOverride) {
    const headerAuth =
      getHeaderCaseInsensitive(ctx.headers, "x-rsion-auth-context") ??
      ctx.policyHints?.authContext?.trim();
    const headerTier =
      parseValidTier(getHeaderCaseInsensitive(ctx.headers, "x-rsion-sensitivity")) ??
      parseValidTier(ctx.policyHints?.sensitivityTier);

    if (headerAuth || headerTier) {
      return PolicyKeySchema.parse({
        projectId: ctx.projectId,
        authContext: headerAuth && headerAuth.length > 0 ? headerAuth : baseAuthContext,
        sensitivityTier: headerTier ?? baseTier
      });
    }
  }

  return PolicyKeySchema.parse({
    projectId: ctx.projectId,
    authContext: baseAuthContext,
    sensitivityTier: baseTier
  });
}

const RANK_TO_TIER: Readonly<Record<number, SensitivityTier>> = Object.freeze({
  0: "public",
  1: "internal",
  2: "restricted"
});

/**
 * EvoPrivacy Gate 3b Policy-Key Binding validator (TECH_SPEC §9.3):
 * 1. Source episode keys MUST be non-empty.
 * 2. All source episodes MUST share the exact same `projectId` and `authContext`.
 * 3. Candidate's `projectId` and `authContext` MUST equal the source episodes' values.
 * 4. Candidate's `sensitivityTier` rank MUST be >= max rank across all source episodes
 *    (prevents sensitivity downgrade, e.g., `restricted` -> `internal`).
 */
export function validatePolicyKeyBinding(
  candidateKey: PolicyKey,
  sourceEpisodeKeys: readonly PolicyKey[]
): PolicyKeyBindingResult {
  if (sourceEpisodeKeys.length === 0) {
    return {
      valid: false,
      reasonCode: "GATE3_POLICY_MISSING_SOURCES",
      message: "Candidate asset must cite at least one source episode PolicyKey"
    };
  }

  const first = sourceEpisodeKeys[0]!;
  let maxRank = SENSITIVITY_RANK[first.sensitivityTier];

  for (let i = 1; i < sourceEpisodeKeys.length; i++) {
    const ep = sourceEpisodeKeys[i]!;
    if (ep.projectId !== first.projectId || ep.authContext !== first.authContext) {
      return {
        valid: false,
        reasonCode: "GATE3_POLICY_MIXED_SOURCES",
        message: `Mixed source episodes detected: (${first.projectId}, ${first.authContext}) vs (${ep.projectId}, ${ep.authContext})`
      };
    }
    const r = SENSITIVITY_RANK[ep.sensitivityTier];
    if (r > maxRank) {
      maxRank = r;
    }
  }

  const requiredMinTier = RANK_TO_TIER[maxRank] ?? "restricted";

  if (candidateKey.projectId !== first.projectId || candidateKey.authContext !== first.authContext) {
    return {
      valid: false,
      reasonCode: "GATE3_POLICY_MISMATCH",
      message: `Candidate PolicyKey (${candidateKey.projectId}, ${candidateKey.authContext}) does not match source (${first.projectId}, ${first.authContext})`,
      requiredMinTier
    };
  }

  if (SENSITIVITY_RANK[candidateKey.sensitivityTier] < maxRank) {
    return {
      valid: false,
      reasonCode: "GATE3_POLICY_DOWNGRADE",
      message: `Candidate sensitivityTier "${candidateKey.sensitivityTier}" downgrades source minimum tier "${requiredMinTier}"`,
      requiredMinTier
    };
  }

  return {
    valid: true,
    message: "PolicyKey binding verified",
    requiredMinTier
  };
}

/**
 * Enforces TECH_SPEC §9.1 Restricted-Data Cloud Opt-In Guard:
 * `restricted` episodes NEVER transmit to cloud reflection unless explicitly opted in.
 */
export function isCloudReflectionAllowed(
  policyKey: PolicyKey,
  allowCloudForRestricted: boolean
): boolean {
  return policyKey.sensitivityTier !== "restricted" || allowCloudForRestricted === true;
}

export { computePolicyKeyHash };
