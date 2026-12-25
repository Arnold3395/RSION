import {
  CODEX_L3_CAPABILITY,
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

export const CODEX_HOOK_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "SubagentStop",
  "Stop"
] as const);

export type CodexHookEventName = (typeof CODEX_HOOK_EVENTS)[number];

export interface CodexHookOutput {
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext?: string;
    permissionDecision?: "deny";
    permissionDecisionReason?: string;
  };
  decision?: "block";
  reason?: string;
}

export interface CodexHookTranslateOptions {
  /** Use legacy `{ decision: "block", reason }` format on PreToolUse deny if enabled. */
  legacyBlockFormat?: boolean;
}

/**
 * Minimal Fast Path backend interface satisfied by both `@rsion/sdk-ts` `RsionClient`
 * and Wave 4's in-process `@rsion/daemon` route handlers (TECH_SPEC §1.4 & §11.4).
 */
export interface CodexHookBackend {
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
  const sid =
    asString(payload["session_id"]).trim() ||
    asString(payload["conversation_id"]).trim() ||
    asString(payload["thread_id"]).trim();
  return sid || "codex-default-session";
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

function enforceNoAutoApproval(output: CodexHookOutput): CodexHookOutput {
  if (!assertNoAutoApprovalOutput(output)) {
    return {};
  }
  return output;
}

/**
 * Serializes a `CodexHookOutput` to stdout string, honoring `RSION_CODEX_PLAIN_STDOUT=1`
 * for SessionStart/UserPromptSubmit plain-text fallback when configured.
 */
export function serializeCodexHookOutput(
  output: CodexHookOutput,
  plainStdout = process.env["RSION_CODEX_PLAIN_STDOUT"] === "1"
): string {
  if (
    plainStdout &&
    output.hookSpecificOutput?.additionalContext &&
    !output.hookSpecificOutput.permissionDecision
  ) {
    return output.hookSpecificOutput.additionalContext;
  }
  return JSON.stringify(output);
}

/**
 * Pure Codex CLI hook translator invoked by `rsiond` (`/v1/hooks/codex/:event`) and tests.
 * - Redacts prompts, tool inputs, and tool outputs via `@rsion/security`.
 * - NEVER emits `permissionDecision: "allow"` (Zero Auto-Approval Invariant).
 * - Always fails open with `{}` on error.
 */
export async function handleCodexHookEvent(
  eventName: string,
  payload: Record<string, unknown>,
  backend: CodexHookBackend,
  options: CodexHookTranslateOptions = {}
): Promise<CodexHookOutput> {
  try {
    const sessionId = extractSessionId(payload);
    const cwd = asString(payload["cwd"]).trim() || undefined;
    const model = asString(payload["model"]).trim() || undefined;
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
          ...CODEX_L3_CAPABILITY,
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
        const rawPrompt = asString(payload["prompt"]) || asString(payload["input"]);
        if (!rawPrompt.trim()) return {};
        const safePrompt = redactText(rawPrompt, { workspaceRoot: cwd });
        const res = await backend.intent({
          sessionId,
          turnId: generateId("turn"),
          text: safePrompt,
          scopeInput,
          hostId: "codex-cli",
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
        const toolName = asString(payload["tool_name"]).trim() || "shell";
        const toolInput = redactObject(asRecord(payload["tool_input"]), { workspaceRoot: cwd });
        const res = await backend.preAction({
          sessionId,
          turnId: generateId("turn"),
          actionId: asString(payload["call_id"]).trim() || generateId("act"),
          actionCategory: classifyToolCategory(toolName),
          hostToolName: toolName,
          params: toolInput,
          scopeInput,
          hostId: "codex-cli"
        });

        if (res.decision === "block" && res.guard) {
          const reason = formatGuardBlockText(res.guard);
          if (options.legacyBlockFormat) {
            return enforceNoAutoApproval({ decision: "block", reason });
          }
          return enforceNoAutoApproval({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason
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
        const toolName = asString(payload["tool_name"]).trim() || "shell";
        const toolInput = redactObject(asRecord(payload["tool_input"]), { workspaceRoot: cwd });
        const exitCode =
          typeof payload["exit_code"] === "number" ? payload["exit_code"] : undefined;
        const isError =
          payload["is_error"] === true ||
          payload["success"] === false ||
          (exitCode !== undefined && exitCode !== 0) ||
          Boolean(asString(payload["error"]).trim());

        const rawOutput =
          asString(payload["error"]) ||
          (typeof payload["tool_response"] === "string"
            ? payload["tool_response"]
            : typeof payload["output"] === "string"
              ? payload["output"]
              : JSON.stringify(payload["tool_response"] ?? payload["output"] ?? ""));
        const safeOutput = redactText(rawOutput, { workspaceRoot: cwd });

        const status = isError ? "error" : "ok";
        const res = await backend.postAction({
          sessionId,
          turnId: generateId("turn"),
          actionId: asString(payload["call_id"]).trim() || generateId("act"),
          actionCategory: classifyToolCategory(toolName),
          hostToolName: toolName,
          params: toolInput,
          status,
          ...(exitCode !== undefined ? { exitCode } : {}),
          outputText: safeOutput,
          scopeInput,
          hostId: "codex-cli"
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

      case "PreCompact":
      case "PostCompact": {
        const res = await backend.compact({ sessionId });
        if (!res.l0AnchorText) return {};
        return enforceNoAutoApproval({
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: res.l0AnchorText
          }
        });
      }

      case "SubagentStop":
      case "Stop": {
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
