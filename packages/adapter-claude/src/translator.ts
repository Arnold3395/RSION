import {
  CLAUDE_L3_CAPABILITY,
  classifyToolCategory,
  generateId,
  type CompactRequest,
  type CompactResponse,
  type EpisodeCloseRequest,
  type EpisodeCloseResponse,
  type IntentRequest,
  type IntentResponse,
  type InterventionDirective,
  type PostActionRequest,
  type PostActionResponse,
  type PreActionRequest,
  type PreActionResponse,
  type SessionStartRequest,
  type SessionStartResponse
} from "@rsion/uhal";
import { assertNoAutoApprovalOutput, redactObject, redactText } from "@rsion/security";
import { formatGuardBlockText, formatRescueText } from "@rsion/sdk-ts";

export const CLAUDE_HOOK_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "Stop",
  "SessionEnd"
] as const);

export type ClaudeHookEventName = (typeof CLAUDE_HOOK_EVENTS)[number];

export interface ClaudeHookOutput {
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext?: string;
    permissionDecision?: "deny";
    permissionDecisionReason?: string;
  };
}

/**
 * Minimal Fast Path backend interface satisfied by both `@rsion/sdk-ts` `RsionClient`
 * and Wave 4's in-process `@rsion/daemon` route handlers (TECH_SPEC §1.4 & §11.3).
 */
export interface ClaudeHookBackend {
  sessionStart(req: SessionStartRequest): Promise<SessionStartResponse>;
  intent(req: IntentRequest): Promise<IntentResponse>;
  preAction(req: PreActionRequest): Promise<PreActionResponse>;
  postAction(req: PostActionRequest): Promise<PostActionResponse>;
  compact(req: CompactRequest): Promise<CompactResponse>;
  closeEpisode(req: EpisodeCloseRequest): Promise<EpisodeCloseResponse>;
}

function asString(val: unknown): string {
  return typeof val === "string" ? val : "";
}

function asRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function extractSessionId(payload: Record<string, unknown>): string {
  const sid = asString(payload["session_id"]).trim();
  return sid || "claude-default-session";
}

function formatDirectives(directives: readonly InterventionDirective[]): string | undefined {
  const coveredAssetIds = new Set<string>();
  for (const d of directives) {
    if (d.kind === "WarmStartPacket") {
      for (const id of d.assetIds) {
        coveredAssetIds.add(id);
      }
    }
  }

  const blocks: string[] = [];
  for (const d of directives) {
    if (d.kind === "WarmStartPacket" && d.content.trim()) {
      blocks.push(d.content.trim());
    } else if (d.kind === "SkillDispatch") {
      if (coveredAssetIds.has(d.skillId)) continue;
      blocks.push(
        d.mode === "full_body" && d.body
          ? `[Skill: ${d.name} (${d.slug})]\n${d.body}`
          : `[Skill Index: ${d.name} (${d.slug})] ${d.description}`
      );
    } else if (d.kind === "PreActionGuard") {
      blocks.push(`[Advisory] ${d.message}${d.suggestedFix ? ` | Fix: ${d.suggestedFix}` : ""}`);
    } else if (d.kind === "PostFailureRescue") {
      blocks.push(`[Rescue] ${d.verifiedFix}`);
    }
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function enforceNoAutoApproval(output: ClaudeHookOutput): ClaudeHookOutput {
  if (!assertNoAutoApprovalOutput(output)) {
    return {};
  }
  return output;
}

/**
 * Pure Claude Code hook translator invoked by `rsiond` (`/v1/hooks/claude/:event`) and tests.
 * - Redacts all user prompts, tool inputs, and tool outputs via `@rsion/security`.
 * - NEVER emits `permissionDecision: "allow"` (Zero Auto-Approval Invariant).
 * - Always fails open with `{}` on error.
 */
export async function handleClaudeHookEvent(
  eventName: string,
  payload: Record<string, unknown>,
  backend: ClaudeHookBackend
): Promise<ClaudeHookOutput> {
  try {
    const sessionId = extractSessionId(payload);
    const cwd = asString(payload["cwd"]).trim() || undefined;
    const model =
      asString(payload["model"]).trim() ||
      asString(payload["model_id"]).trim() ||
      asString(payload["modelId"]).trim() ||
      asString(asRecord(payload["session"])["model"]).trim() ||
      undefined;
    const scopeInput = {
      ...(cwd ? { cwd } : {}),
      ...(model ? { backboneModel: model } : {})
    };

    switch (eventName) {
      case "SessionStart": {
        const source = asString(payload["source"]).toLowerCase();
        if (source === "compact") {
          await backend.compact({ sessionId });
        }
        const capability = {
          ...CLAUDE_L3_CAPABILITY,
          ...(model ? { backboneModel: model } : {})
        };
        const res = await backend.sessionStart({
          sessionId,
          scopeInput,
          capability
        });
        const l0 = res.warmStart?.content?.trim();
        if (!l0) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: l0
          }
        });
      }

      case "UserPromptSubmit": {
        const rawPrompt = asString(payload["prompt"]);
        if (!rawPrompt.trim()) return {};
        const safePrompt = redactText(rawPrompt, { workspaceRoot: cwd });
        const res = await backend.intent({
          sessionId,
          turnId: generateId("turn"),
          text: safePrompt,
          scopeInput,
          hostId: "claude-code",
          dedupPerSession: true
        });
        const l1 = formatDirectives(res.directives);
        if (!l1) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: l1
          }
        });
      }

      case "PreToolUse": {
        const toolName = asString(payload["tool_name"]).trim() || "unknown";
        const toolInput = redactObject(asRecord(payload["tool_input"]), { workspaceRoot: cwd });
        const res = await backend.preAction({
          sessionId,
          turnId: generateId("turn"),
          actionId: asString(payload["tool_use_id"]).trim() || generateId("act"),
          actionCategory: classifyToolCategory(toolName),
          hostToolName: toolName,
          params: toolInput,
          scopeInput,
          hostId: "claude-code"
        });

        if (res.decision === "block" && res.guard) {
          return enforceNoAutoApproval({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: formatGuardBlockText(res.guard)
            }
          });
        }
        if (res.decision === "warn" && res.guard) {
          return enforceNoAutoApproval({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: `[RSION Advisory] ${res.guard.message}${res.guard.suggestedFix ? ` Suggested fix: ${res.guard.suggestedFix}` : ""}`
            }
          });
        }
        return {};
      }

      case "PostToolUse": {
        const toolName = asString(payload["tool_name"]).trim() || "unknown";
        const toolInput = redactObject(asRecord(payload["tool_input"]), { workspaceRoot: cwd });
        const respObj = asRecord(payload["tool_response"]);
        const rawExit = respObj["exitCode"] ?? respObj["exit_code"] ?? respObj["code"];
        const exitCode = typeof rawExit === "number" && Number.isFinite(rawExit) ? rawExit : undefined;
        const respIsError = respObj["is_error"] === true;
        const status = respIsError || (exitCode !== undefined && exitCode !== 0) ? "error" : "ok";
        const rawResp =
          typeof payload["tool_response"] === "string"
            ? payload["tool_response"]
            : JSON.stringify(payload["tool_response"] ?? "");
        const safeResp = redactText(rawResp, { workspaceRoot: cwd });

        const res = await backend.postAction({
          sessionId,
          turnId: generateId("turn"),
          actionId: asString(payload["tool_use_id"]).trim() || generateId("act"),
          actionCategory: classifyToolCategory(toolName),
          hostToolName: toolName,
          params: toolInput,
          status,
          ...(exitCode !== undefined ? { exitCode } : {}),
          outputText: safeResp,
          scopeInput,
          hostId: "claude-code"
        });
        // L3 hooks cannot rewrite tool outputs; return `{}` fast on clean PostToolUse unless a rescue applies
        if (status === "ok" && !res.rescue) return {};
        if (!res.rescue) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: formatRescueText(res.rescue)
          }
        });
      }

      case "PostToolUseFailure": {
        const toolName = asString(payload["tool_name"]).trim() || "unknown";
        const toolInput = redactObject(asRecord(payload["tool_input"]), { workspaceRoot: cwd });
        const rawError =
          asString(payload["error"]) ||
          (typeof payload["tool_response"] === "string"
            ? payload["tool_response"]
            : JSON.stringify(payload["tool_response"] ?? ""));
        const safeError = redactText(rawError, { workspaceRoot: cwd });

        const res = await backend.postAction({
          sessionId,
          turnId: generateId("turn"),
          actionId: asString(payload["tool_use_id"]).trim() || generateId("act"),
          actionCategory: classifyToolCategory(toolName),
          hostToolName: toolName,
          params: toolInput,
          status: "error",
          outputText: safeError,
          scopeInput,
          hostId: "claude-code"
        });

        if (!res.rescue) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: "PostToolUseFailure",
            additionalContext: formatRescueText(res.rescue)
          }
        });
      }

      case "PreCompact": {
        const res = await backend.compact({ sessionId });
        if (!res.l0AnchorText) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: "PreCompact",
            additionalContext: res.l0AnchorText
          }
        });
      }

      case "Stop":
      case "SessionEnd": {
        await backend.closeEpisode({ sessionId });
        return {};
      }

      default:
        return {};
    }
  } catch {
    return {};
  }
}
