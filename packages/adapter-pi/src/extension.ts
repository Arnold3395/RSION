import { Type, type TSchema } from "typebox";
import {
  PI_L4_CAPABILITY,
  classifyToolCategory,
  type ActionCategory,
  type DynamicToolPublishDirective,
  type InterventionDirective
} from "@rsion/uhal";
import { redactObject, redactText } from "@rsion/security";
import {
  RsionClient,
  formatGuardBlockText,
  formatRescueText,
  type RsionClientOptions
} from "@rsion/sdk-ts";
import type {
  PiContentBlock,
  PiExtensionAPI,
  PiExtensionContext,
  PiInputEventResult,
  PiToolResultEventResult
} from "./types.js";

export interface RsionPiExtensionOptions {
  client?: RsionClient;
  clientOptions?: RsionClientOptions;
  explicitProjectId?: string;
}

/**
 * Exact Pi 1.11.0 built-in tool name -> UHAL `ActionCategory` mapping (TECH_SPEC §11.2 & #7 #4).
 */
export function mapPiToolCategory(toolName: string): ActionCategory {
  const lower = toolName.trim().toLowerCase();
  if (lower === "bash" || lower === "powershell") return "shell";
  if (lower === "read" || lower === "grep" || lower === "find" || lower === "ls") {
    return "file_read";
  }
  if (lower === "edit" || lower === "write") return "file_write";
  return classifyToolCategory(toolName);
}

function unwrapRsionContext(text: string): string {
  const trimmed = text.trim();
  const m = /^<rsion_context>\s*([\s\S]*?)\s*<\/rsion_context>$/.exec(trimmed);
  return m && m[1] !== undefined ? m[1].trim() : trimmed;
}

function formatL1Directives(directives: readonly InterventionDirective[]): string | undefined {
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
      const inner = unwrapRsionContext(d.content);
      if (inner) blocks.push(inner);
    } else if (d.kind === "SkillDispatch") {
      if (coveredAssetIds.has(d.skillId)) continue;
      if (d.mode === "full_body" && d.body) {
        blocks.push(`[Skill: ${d.name} (${d.slug})]\n${d.body}`);
      } else {
        blocks.push(`[Skill Index: ${d.name} (${d.slug})] ${d.description}`);
      }
    } else if (d.kind === "PreActionGuard") {
      blocks.push(`[Advisory] ${d.message}${d.suggestedFix ? ` | Fix: ${d.suggestedFix}` : ""}`);
    } else if (d.kind === "PostFailureRescue") {
      blocks.push(`[Rescue] ${d.verifiedFix}`);
    }
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function extractTextFromContent(content: readonly PiContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function buildDynamicToolSchema(inputSchema: Record<string, unknown>): TSchema {
  // Wrap arbitrary JSON Schema object as a TypeBox object schema preserving properties/required
  if (inputSchema && typeof inputSchema === "object" && inputSchema["type"] === "object") {
    return inputSchema as unknown as TSchema;
  }
  return Type.Record(Type.String(), Type.Unknown());
}

/**
 * Factory creating a configured RSION L4 Native Substrate Extension for Pi
 * (`@earendil-works/pi-coding-agent@^1.11.0`, TECH_SPEC §11.2).
 */
export function createRsionPiExtension(
  options: RsionPiExtensionOptions = {}
): (pi: PiExtensionAPI) => void {
  return function rsionPiExtensionImpl(pi: PiExtensionAPI): void {
    const client = options.client ?? new RsionClient(options.clientOptions);

    let activeSessionId: string | undefined;
    let activeProjectId: string | undefined;
    let activeCwd: string | undefined;
    let lockedL0: string | undefined;
    let l0EvaluatedForSession = false;
    let turnCounter = 0;
    let currentTurnId = "turn_1";

    // Frozen tool registrations — tools are registered ONLY during `session_start`, NEVER mid-session!
    const registeredToolNames = new Set<string>();
    let toolsFrozenForSession = false;
    const pendingWarnAdvisories = new Map<string, string>();

    const getSessionId = (ctx: PiExtensionContext): string => {
      const fromMgr = ctx.sessionManager?.getSessionId?.();
      if (typeof fromMgr === "string" && fromMgr.trim().length > 0) {
        return fromMgr.trim();
      }
      if (!activeSessionId) {
        activeSessionId = `pi-session-${Date.now()}`;
      }
      return activeSessionId;
    };

    const buildScopeInput = (ctx: PiExtensionContext) => ({
      ...(options.explicitProjectId ? { explicitProjectId: options.explicitProjectId } : {}),
      cwd: ctx.cwd || activeCwd || process.cwd(),
      ...(ctx.model?.id ? { backboneModel: ctx.model.id } : {})
    });

    const registerGetSkillTool = () => {
      if (registeredToolNames.has("rsion_get_skill")) return;
      registeredToolNames.add("rsion_get_skill");

      const paramsSchema = Type.Object({
        slug: Type.String({ description: "Skill slug or asset ID to retrieve full instructions for" })
      });

      pi.registerTool<typeof paramsSchema, Record<string, unknown>>({
        name: "rsion_get_skill",
        label: "RSION Get Skill",
        description: "Retrieve full step-by-step procedural instructions for an RSION project skill by slug or asset ID.",
        parameters: paramsSchema,
        async execute(_toolCallId, params) {
          try {
            const rawSlug = params.slug.trim();
            const normalizedSlug = rawSlug.replace(/^rsion-/i, "");
            const list = await client.listAssets({
              ...(activeProjectId ? { projectId: activeProjectId } : {}),
              type: "procedural_skill",
              q: normalizedSlug || rawSlug
            });
            const match =
              list.assets.find(
                (a) =>
                  a.slug === rawSlug ||
                  (normalizedSlug.length > 0 && a.slug === normalizedSlug) ||
                  a.assetId === rawSlug ||
                  (a.portableCore.kind === "procedural_skill" &&
                    (a.portableCore.slug === rawSlug ||
                      (normalizedSlug.length > 0 && a.portableCore.slug === normalizedSlug)))
              ) ?? list.assets[0];
            if (!match) {
              return {
                content: [{ type: "text", text: `Skill not found: ${params.slug}` }],
                details: { found: false, slug: params.slug }
              };
            }
            const core = match.portableCore;
            if (core.kind !== "procedural_skill") {
              return {
                content: [{ type: "text", text: JSON.stringify(core, null, 2) }],
                details: { found: true, assetId: match.assetId }
              };
            }
            const lines = [
              `# ${core.name} (${core.slug})`,
              core.description,
              "",
              "## Steps",
              ...core.steps.map(
                (s) =>
                  `${s.order}. **${s.title}** (\`${s.stepId}\`): ${s.instruction}${s.expectedCheck ? ` [Check: ${s.expectedCheck}]` : ""}`
              )
            ];
            if (core.antiPatterns.length > 0) {
              lines.push("", "## Anti-Patterns", ...core.antiPatterns.map((p) => `- ${p}`));
            }
            return {
              content: [{ type: "text", text: lines.join("\n") }],
              details: { found: true, assetId: match.assetId, version: match.version }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: "text",
                  text: `Unable to fetch RSION skill (${err instanceof Error ? err.message : String(err)})`
                }
              ],
              details: { found: false, error: true }
            };
          }
        }
      });
    };

    const registerDynamicScriptedTool = (tool: DynamicToolPublishDirective) => {
      if (registeredToolNames.has(tool.toolName)) return;
      registeredToolNames.add(tool.toolName);

      pi.registerTool<TSchema, Record<string, unknown>>({
        name: tool.toolName,
        label: `RSION ${tool.toolName}`,
        description: tool.description,
        parameters: buildDynamicToolSchema(tool.inputSchema),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const sid = getSessionId(ctx);
          try {
            const res = await client.executeScriptedTool(tool.assetId, {
              sessionId: sid,
              args: toRecord(params)
            });
            return {
              content: [{ type: "text", text: res.output }],
              details: {
                ok: res.ok,
                exitCode: res.exitCode,
                durationMs: res.durationMs,
                assetId: tool.assetId
              }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: "text",
                  text: `RSION scripted tool error: ${err instanceof Error ? err.message : String(err)}`
                }
              ],
              details: { ok: false, assetId: tool.assetId }
            };
          }
        }
      });
    };

    // 1. session_start: resolve sessionId via ctx.sessionManager.getSessionId(), lock L0, register frozen tools ONLY here
    pi.on("session_start", async (_event, ctx) => {
      const sid = getSessionId(ctx);
      const isNewSession = sid !== activeSessionId;
      activeSessionId = sid;
      activeCwd = ctx.cwd;
      if (isNewSession) {
        l0EvaluatedForSession = false;
        lockedL0 = undefined;
      }

      const capability = {
        ...PI_L4_CAPABILITY,
        ...(ctx.model?.id ? { backboneModel: ctx.model.id } : {})
      };

      const res = await client.sessionStart({
        sessionId: sid,
        scopeInput: buildScopeInput(ctx),
        capability
      });

      activeProjectId = res.scope.projectId;

      // Freeze L0 evaluation once per session (even when empty) so mid-session promotions never shift prefix cache
      if (!l0EvaluatedForSession && !res.failOpen) {
        l0EvaluatedForSession = true;
        lockedL0 = res.warmStart?.content?.trim() || undefined;
      }

      // Register dynamic tools ONLY at session_start (never mid-session to preserve prompt caches!)
      if (!toolsFrozenForSession) {
        toolsFrozenForSession = true;
        registerGetSkillTool();
        for (const dynTool of res.dynamicTools) {
          registerDynamicScriptedTool(dynTool);
        }
      }
    });

    // 2. before_agent_start: append byte-frozen L0 prefix so prompt cache hits every turn AND survives compaction!
    pi.on("before_agent_start", (event) => {
      if (!lockedL0) return undefined;
      if (event.systemPrompt.includes("<rsion_project_memory>")) {
        return undefined;
      }
      const l0Block = `<rsion_project_memory>\n${lockedL0}\n</rsion_project_memory>`;
      return {
        systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${l0Block}` : l0Block
      };
    });

    // 3. input: retrieve per-session de-duped L1 directives & append at tail of user input
    pi.on("input", async (event, ctx): Promise<PiInputEventResult> => {
      const sid = getSessionId(ctx);
      turnCounter += 1;
      currentTurnId = `turn_${turnCounter}`;

      const redactedText = redactText(event.text, { workspaceRoot: ctx.cwd });
      const res = await client.intent({
        sessionId: sid,
        turnId: currentTurnId,
        text: redactedText,
        scopeInput: buildScopeInput(ctx),
        hostId: "pi",
        dedupPerSession: true
      });

      const l1Content = formatL1Directives(res.directives);
      if (!l1Content) {
        return { action: "continue" };
      }

      return {
        action: "transform",
        text: `${event.text}\n\n<rsion_context>\n${l1Content}\n</rsion_context>`,
        ...(event.images ? { images: event.images } : {})
      };
    });

    // 4. tool_call: PreActionGuard (Constitution + proven pitfall antibodies); maps powershell->shell, grep|find|ls->file_read
    pi.on("tool_call", async (event, ctx) => {
      const sid = getSessionId(ctx);
      const actionCategory = mapPiToolCategory(event.toolName);
      const safeParams = redactObject(toRecord(event.input), { workspaceRoot: ctx.cwd });

      const res = await client.preAction({
        sessionId: sid,
        turnId: currentTurnId,
        actionId: event.toolCallId,
        actionCategory,
        hostToolName: event.toolName,
        params: safeParams,
        scopeInput: buildScopeInput(ctx),
        hostId: "pi"
      });

      if (res.decision === "block" && res.guard) {
        return {
          block: true,
          reason: formatGuardBlockText(res.guard)
        };
      }

      if (res.decision === "warn" && res.guard) {
        const advisoryLine = `[RSION Advisory] ${res.guard.message}${res.guard.suggestedFix ? ` | Fix: ${res.guard.suggestedFix}` : ""}`;
        if (pendingWarnAdvisories.size >= 32) {
          const oldest = pendingWarnAdvisories.keys().next().value;
          if (oldest !== undefined) pendingWarnAdvisories.delete(oldest);
        }
        pendingWarnAdvisories.set(event.toolCallId, advisoryLine);
        ctx.ui?.notify(`[RSION Advisory] ${res.guard.message}`, "warning");
      }

      return undefined;
    });

    function extractPiToolExitCode(event: unknown): number | undefined {
      if (!event || typeof event !== "object") return undefined;
      const rec = event as Record<string, unknown>;
      for (const key of ["details", "structuredContent"] as const) {
        const sub = rec[key];
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          const subRec = sub as Record<string, unknown>;
          const raw = subRec["exitCode"] ?? subRec["exit_code"];
          if (typeof raw === "number" && Number.isFinite(raw)) {
            return raw;
          }
        }
      }
      return undefined;
    }

    // 5. tool_result: ObservationFilter + PostFailureRescue, ALWAYS clearing structuredContent: undefined when content is rewritten!
    pi.on("tool_result", async (event, ctx): Promise<PiToolResultEventResult | undefined> => {
      const sid = getSessionId(ctx);
      const actionCategory = mapPiToolCategory(event.toolName);
      const rawText = extractTextFromContent(event.content);
      const safeParams = redactObject(toRecord(event.input), { workspaceRoot: ctx.cwd });
      const safeOutput = redactText(rawText, { workspaceRoot: ctx.cwd });
      const exitCode = extractPiToolExitCode(event);
      const status = event.isError || (exitCode !== undefined && exitCode !== 0) ? "error" : "ok";

      const res = await client.postAction({
        sessionId: sid,
        turnId: currentTurnId,
        actionId: event.toolCallId,
        actionCategory,
        hostToolName: event.toolName,
        params: safeParams,
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        outputText: safeOutput,
        scopeInput: buildScopeInput(ctx),
        hostId: "pi"
      });

      const pendingAdvisory = pendingWarnAdvisories.get(event.toolCallId);
      if (pendingAdvisory !== undefined) {
        pendingWarnAdvisories.delete(event.toolCallId);
      }

      if (!res.transform && !res.rescue && !pendingAdvisory) {
        return undefined;
      }

      const nextContent: PiContentBlock[] = [];
      if (res.transform) {
        // Keep any image blocks intact while replacing verbose text with compacted observation
        for (const block of event.content) {
          if (block.type !== "text") {
            nextContent.push(block);
          }
        }
        nextContent.push({ type: "text", text: res.transform.transformedOutput });
      } else {
        nextContent.push(...event.content);
      }

      if (pendingAdvisory) {
        nextContent.push({ type: "text", text: pendingAdvisory });
      }

      if (res.rescue) {
        nextContent.push({ type: "text", text: formatRescueText(res.rescue) });
      }

      return {
        content: nextContent,
        structuredContent: undefined
      };
    });

    // 6. session_compact: telemetry + reset per-session L1 de-dup set (NEVER mutate session_before_compact!)
    pi.on("session_compact", async (_event, ctx) => {
      const sid = getSessionId(ctx);
      const res = await client.compact(sid);
      if (!lockedL0 && res.l0AnchorText) {
        lockedL0 = res.l0AnchorText;
      }
    });

    // 7. session_shutdown: close active episode (fail-open)
    pi.on("session_shutdown", async (event, ctx) => {
      const sid = getSessionId(ctx);
      await client.closeEpisode(sid);
      if (!options.client && event.reason === "quit") {
        client.close();
      }
    });

    // 8. /rsion TUI command: stats | inspect [slug] | pause | resume
    pi.registerCommand("rsion", {
      description: "Inspect or control RSION project memory (stats, inspect [slug], pause, resume)",
      async handler(args, ctx) {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] ?? "stats").toLowerCase();

        try {
          if (sub === "stats") {
            const st = await client.stats(
              activeProjectId ? { projectId: activeProjectId } : {}
            );
            ctx.ui?.notify(
              `RSION Stats | sessions=${st.totalSessions} blocks=${st.repeatPitfallBlocks} rescues=${st.rescuesDelivered} tokensSaved=${st.tokensSaved} spend=$${st.dailySpendUsd.toFixed(4)}/$${st.dailyCapUsd.toFixed(2)}`,
              "info"
            );
            return;
          }

          if (sub === "inspect") {
            const query = parts[1];
            const list = await client.listAssets({
              ...(activeProjectId ? { projectId: activeProjectId } : {}),
              ...(query ? { q: query } : {})
            });
            if (list.assets.length === 0) {
              ctx.ui?.notify(
                query ? `No RSION asset matching "${query}".` : "No RSION assets recorded for this project yet.",
                "info"
              );
              return;
            }
            const summary = list.assets
              .slice(0, 8)
              .map((a) => `${a.slug} [${a.assetType}/${a.status} v${a.version} conf=${a.confidence.toFixed(2)}]`)
              .join("\n");
            ctx.ui?.notify(`RSION Assets (${list.assets.length}):\n${summary}`, "info");
            return;
          }

          if (sub === "pause") {
            await client.pause(activeProjectId);
            ctx.ui?.notify("RSION paused for current session/project.", "warning");
            return;
          }

          if (sub === "resume") {
            await client.resume(activeProjectId);
            ctx.ui?.notify("RSION resumed.", "info");
            return;
          }

          ctx.ui?.notify("Usage: /rsion [stats | inspect <slug> | pause | resume]", "info");
        } catch (err) {
          ctx.ui?.notify(
            `RSION command failed: ${err instanceof Error ? err.message : String(err)}`,
            "error"
          );
        }
      }
    });
  };
}

/**
 * Default Pi `ExtensionFactory` entry point loaded by `~/.pi/agent/extensions/rsion/index.mjs`.
 */
export default function rsionPiExtension(pi: PiExtensionAPI): void {
  createRsionPiExtension()(pi);
}
