import type * as http from "node:http";
import { resolveProjectScope } from "@rsion/scope";
import { redactText } from "@rsion/security";
import {
  SensitivityTierSchema,
  sha256Hex,
  type PolicyHints,
  type ScopeResolveInput
} from "@rsion/uhal";
import { getSingleHeader } from "./http-hygiene.js";
import type { ProxyLedgerCache } from "./ledger.js";
import type { DerivedSessionContext, LlmProviderKind } from "./types.js";

const RSION_MEMORY_TAG_RE = /<rsion_project_memory>[\s\S]*?<\/rsion_project_memory>/g;
const RSION_CONTEXT_TAG_RE = /<rsion_context>[\s\S]*?<\/rsion_context>/g;
const CWD_HINT_RE =
  /(?:working directory|workspace(?: root)?|cwd|project root)\s*[:=]\s*["'`]?([A-Za-z]:\\[^\s"'`\n]+|\/[^\s"'`\n]+)/i;
const URL_HINT_RE = /(?:repository|origin|url|target site)\s*[:=]\s*(https?:\/\/[^\s"'`\n]+)/i;

function stripRsionTags(text: string): string {
  return text.replace(RSION_MEMORY_TAG_RE, "").replace(RSION_CONTEXT_TAG_RE, "").trim();
}

export function canonicalSessionPrefix(systemText: string, firstUserText: string): string {
  const sysNorm = stripRsionTags(systemText).replace(/\s+/g, " ").slice(0, 512);
  const usrNorm = stripRsionTags(firstUserText).replace(/\s+/g, " ").slice(0, 512);
  return `${sysNorm}\0${usrNorm}`;
}

export function extractPolicyHintsFromHeaders(
  headers: http.IncomingHttpHeaders
): PolicyHints | undefined {
  const authContext = getSingleHeader(headers, "x-rsion-auth-context");
  const rawTier = getSingleHeader(headers, "x-rsion-sensitivity");
  const parsedTier = rawTier ? SensitivityTierSchema.safeParse(rawTier) : undefined;
  const sensitivityTier = parsedTier?.success ? parsedTier.data : undefined;

  if (!authContext && !sensitivityTier) return undefined;
  return {
    ...(authContext ? { authContext } : {}),
    ...(sensitivityTier ? { sensitivityTier } : {}),
    fromHeader: true
  };
}

export interface SessionDerivationInputs {
  provider: LlmProviderKind;
  headers: http.IncomingHttpHeaders;
  systemText: string;
  firstUserText: string;
  model?: string;
  previousResponseId?: string;
  defaultProjectId?: string;
  ledgerCache: ProxyLedgerCache;
}

/**
 * Derives deterministic `(projectId, sessionId, scopeInput, policyHints)` for an LLM proxy request
 * per TECH_SPEC §11.5:
 * - `projectId`: `X-RSION-Project` header > `defaultProjectId` > cwd/url extracted from system/user > `cluster:<hash>`
 * - `sessionId`: `X-RSION-Session` header > chained `previous_response_id` session >
 *   `sha256(provider + "\0" + projectId + "\0" + canonicalPrefix(systemPrompt, firstUserTurnText)).slice(0, 24)`
 */
export function deriveSessionContext(input: SessionDerivationInputs): DerivedSessionContext {
  const explicitHeaderProject = getSingleHeader(input.headers, "x-rsion-project");
  const explicitHeaderSession = getSingleHeader(input.headers, "x-rsion-session");
  const explicitHeaderCwd = getSingleHeader(input.headers, "x-rsion-cwd");
  const policyHints = extractPolicyHintsFromHeaders(input.headers);

  const scopeInput: ScopeResolveInput = {
    ...(input.model ? { backboneModel: input.model } : {})
  };

  if (explicitHeaderProject) {
    scopeInput.explicitProjectId = explicitHeaderProject;
  } else if (input.defaultProjectId) {
    scopeInput.explicitProjectId = input.defaultProjectId;
  } else if (explicitHeaderCwd) {
    scopeInput.cwd = explicitHeaderCwd;
  } else {
    const combined = `${stripRsionTags(input.systemText)}\n${stripRsionTags(input.firstUserText)}`;
    const cwdMatch = CWD_HINT_RE.exec(combined);
    const urlMatch = URL_HINT_RE.exec(combined);
    if (cwdMatch?.[1]) {
      scopeInput.cwd = cwdMatch[1];
    } else if (urlMatch?.[1]) {
      scopeInput.url = redactText(urlMatch[1]);
    }
    const cleanFirst = stripRsionTags(input.firstUserText);
    if (cleanFirst) {
      scopeInput.intentText = redactText(cleanFirst.slice(0, 512));
    }
  }

  const resolvedScope = resolveProjectScope(scopeInput, { collectDriftAnchors: false });
  const projectId = resolvedScope.projectId;

  let sessionId = explicitHeaderSession;
  if (!sessionId && input.previousResponseId) {
    sessionId = input.ledgerCache.lookupSessionByResponseId(input.previousResponseId);
  }
  if (!sessionId) {
    const prefix = canonicalSessionPrefix(input.systemText, input.firstUserText);
    sessionId = sha256Hex(`${input.provider}\0${projectId}\0${prefix}`).slice(0, 24);
  }

  return {
    sessionId,
    projectId,
    scopeInput,
    ...(policyHints ? { policyHints } : {}),
    ...(input.model ? { backboneModel: input.model } : {})
  };
}
