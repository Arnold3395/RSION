import {
  classifyToolCategory,
  computeErrorSignature,
  estimateTokens,
  generateId,
  normalizeCanonicalAction,
  type CanonicalEvent
} from "@rsion/uhal";
import { redactObject, redactText } from "@rsion/security";

export interface CodexUsageMetric {
  sessionId: string;
  eventName: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  durationMs?: number;
  timestamp: number;
}

export interface CodexToolDecision {
  sessionId: string;
  callId: string;
  toolName: string;
  decision: string;
  timestamp: number;
}

export interface CodexOtlpParseResult {
  events: CanonicalEvent[];
  usageMetrics: CodexUsageMetric[];
  toolDecisions: CodexToolDecision[];
  sessionIds: string[];
}

export interface CodexOtlpParseOptions {
  workspaceRoot?: string;
  defaultSessionId?: string;
}

interface OtlpKeyValue {
  key?: string;
  value?: Record<string, unknown>;
}

/**
 * Decodes an OTLP JSON `AnyValue` object (`stringValue`, `intValue`, `doubleValue`, `boolValue`,
 * `arrayValue`, `kvlistValue`) tolerantly across proto3 stringified integers and JS numbers.
 */
export function decodeOtlpAnyValue(val: unknown): unknown {
  if (val === null || val === undefined) return undefined;
  if (typeof val !== "object") return val;

  const obj = val as Record<string, unknown>;
  if ("stringValue" in obj) return String(obj["stringValue"] ?? "");
  if ("boolValue" in obj) return Boolean(obj["boolValue"]);
  if ("intValue" in obj) {
    const raw = obj["intValue"];
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  if ("doubleValue" in obj) {
    const raw = obj["doubleValue"];
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  if ("arrayValue" in obj && obj["arrayValue"] && typeof obj["arrayValue"] === "object") {
    const arr = (obj["arrayValue"] as Record<string, unknown>)["values"];
    return Array.isArray(arr) ? arr.map(decodeOtlpAnyValue) : [];
  }
  if ("kvlistValue" in obj && obj["kvlistValue"] && typeof obj["kvlistValue"] === "object") {
    const kvs = (obj["kvlistValue"] as Record<string, unknown>)["values"];
    return Array.isArray(kvs) ? decodeOtlpAttributes(kvs as OtlpKeyValue[]) : {};
  }
  return obj;
}

export function decodeOtlpAttributes(attrs: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!Array.isArray(attrs)) return result;
  for (const entry of attrs as OtlpKeyValue[]) {
    if (!entry || typeof entry !== "object" || typeof entry.key !== "string") continue;
    result[entry.key] = decodeOtlpAnyValue(entry.value);
  }
  return result;
}

function readNum(attrs: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      return Number(v);
    }
  }
  return undefined;
}

function readStr(attrs: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function readBool(attrs: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "boolean") return v;
    if (v === "true" || v === 1) return true;
    if (v === "false" || v === 0) return false;
  }
  return undefined;
}

function parseTimestampMs(rawNano: unknown): number {
  if (typeof rawNano === "number" && Number.isFinite(rawNano) && rawNano > 0) {
    return rawNano > 1e14 ? Math.floor(rawNano / 1e6) : Math.floor(rawNano);
  }
  if (typeof rawNano === "string" && /^\d+$/.test(rawNano)) {
    try {
      const big = BigInt(rawNano);
      return big > 100_000_000_000_000n ? Number(big / 1_000_000n) : Number(big);
    } catch {
      return Date.now();
    }
  }
  return Date.now();
}

/**
 * Parses Codex CLI OTLP JSON `ExportLogsServiceRequest` (`/v1/logs`, primary Codex telemetry
 * sink per TECH_SPEC §10.4 & #7 P0-6).
 *
 * Keys on LogRecord attribute `event.name` (`codex.sse_event`, `codex.api_request`,
 * `codex.tool_result`, `codex.tool_decision`, `codex.user_prompt`) and ALWAYS applies
 * `@rsion/security` redaction before returning events!
 */
export function parseCodexOtlpLogs(
  payload: unknown,
  options: CodexOtlpParseOptions = {}
): CodexOtlpParseResult {
  const events: CanonicalEvent[] = [];
  const usageMetrics: CodexUsageMetric[] = [];
  const toolDecisions: CodexToolDecision[] = [];
  const sessionIds = new Set<string>();

  if (!payload || typeof payload !== "object") {
    return { events, usageMetrics, toolDecisions, sessionIds: [] };
  }

  const root = payload as Record<string, unknown>;
  const resourceLogs = Array.isArray(root["resourceLogs"]) ? root["resourceLogs"] : [];
  const defaultSession = options.defaultSessionId ?? "codex-otel-session";

  for (const rl of resourceLogs) {
    if (!rl || typeof rl !== "object") continue;
    const rlObj = rl as Record<string, unknown>;
    const resourceAttrs = decodeOtlpAttributes(
      (rlObj["resource"] as Record<string, unknown> | undefined)?.["attributes"]
    );
    const scopeLogs = Array.isArray(rlObj["scopeLogs"]) ? rlObj["scopeLogs"] : [];

    for (const sl of scopeLogs) {
      if (!sl || typeof sl !== "object") continue;
      const logRecords = Array.isArray((sl as Record<string, unknown>)["logRecords"])
        ? ((sl as Record<string, unknown>)["logRecords"] as unknown[])
        : [];

      for (const lr of logRecords) {
        if (!lr || typeof lr !== "object") continue;
        const rec = lr as Record<string, unknown>;
        const attrs = {
          ...resourceAttrs,
          ...decodeOtlpAttributes(rec["attributes"])
        };

        const bodyVal = decodeOtlpAnyValue(rec["body"]);
        const eventName =
          readStr(attrs, "event.name", "event_name") ??
          (typeof bodyVal === "string" ? bodyVal.trim() : "") ??
          "";
        if (!eventName) continue;

        const sessionId =
          readStr(attrs, "conversation.id", "session.id", "thread.id") ?? defaultSession;
        sessionIds.add(sessionId);

        const timestamp = parseTimestampMs(rec["timeUnixNano"] ?? rec["observedTimeUnixNano"]);
        const turnId = readStr(attrs, "turn.id", "turn_id") ?? `otel_${timestamp}`;

        if (eventName === "codex.sse_event" || eventName === "codex.api_request") {
          const inputTokens = Math.max(
            0,
            Math.trunc(readNum(attrs, "input_token_count", "input_tokens", "prompt_tokens") ?? 0)
          );
          const outputTokens = Math.max(
            0,
            Math.trunc(readNum(attrs, "output_token_count", "output_tokens", "completion_tokens") ?? 0)
          );
          const cachedTokens = Math.max(
            0,
            Math.trunc(
              readNum(attrs, "cached_token_count", "cached_tokens", "cache_read_input_tokens") ?? 0
            )
          );
          const durationMs = readNum(attrs, "duration_ms", "durationMs");
          const model = readStr(attrs, "model", "gen_ai.request.model", "gen_ai.response.model");

          usageMetrics.push({
            sessionId,
            eventName,
            ...(model ? { model } : {}),
            inputTokens,
            outputTokens,
            cachedTokens,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timestamp
          });
          continue;
        }

        if (eventName === "codex.tool_result") {
          const toolName = readStr(attrs, "tool_name", "tool.name") ?? "unknown";
          const callId = readStr(attrs, "call_id", "tool.call_id") ?? generateId("act");
          const success = readBool(attrs, "success", "ok");
          const exitCode = readNum(attrs, "exit_code", "exitCode");
          const durationMs = readNum(attrs, "duration_ms", "durationMs");
          const isOk = success !== undefined ? success : exitCode === undefined || exitCode === 0;

          const rawOutput =
            readStr(attrs, "output", "error", "result") ??
            (typeof bodyVal === "string" && bodyVal !== eventName ? bodyVal : "");
          const redactedOutput = redactText(rawOutput, { workspaceRoot: options.workspaceRoot });
          const category = classifyToolCategory(toolName);
          const errorSignature = !isOk
            ? computeErrorSignature(redactedOutput || toolName, category)
            : undefined;

          events.push({
            eventId: generateId("ev"),
            sessionId,
            timestamp,
            type: "EnvironmentObservation",
            turnId,
            actionId: callId,
            status: isOk ? "ok" : "error",
            ...(exitCode !== undefined ? { exitCode: Math.trunc(exitCode) } : {}),
            ...(errorSignature ? { errorSignature } : {}),
            outputSnippetRedacted: redactedOutput,
            rawTokenCount: estimateTokens(redactedOutput),
            metadata: {
              source: "codex_otlp_logs",
              toolName,
              ...(durationMs !== undefined ? { durationMs } : {})
            }
          });
          continue;
        }

        if (eventName === "codex.tool_decision") {
          const toolName = readStr(attrs, "tool_name", "tool.name") ?? "unknown";
          const callId = readStr(attrs, "call_id", "tool.call_id") ?? generateId("act");
          const decision = readStr(attrs, "decision", "approval") ?? "unknown";
          const rawArgs = attrs["arguments"] ?? attrs["tool_input"];
          const paramsObj =
            rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
              ? redactObject(rawArgs as Record<string, unknown>, { workspaceRoot: options.workspaceRoot })
              : typeof rawArgs === "string"
                ? { raw: redactText(rawArgs, { workspaceRoot: options.workspaceRoot }) }
                : {};

          toolDecisions.push({
            sessionId,
            callId,
            toolName,
            decision,
            timestamp
          });

          const category = classifyToolCategory(toolName);
          events.push({
            eventId: generateId("ev"),
            sessionId,
            timestamp,
            type: "AgentAction",
            turnId,
            actionId: callId,
            actionCategory: category,
            hostToolName: toolName,
            canonicalAction: normalizeCanonicalAction(category, toolName, paramsObj),
            paramsRedacted: {
              ...paramsObj,
              codexDecision: decision
            }
          });
          continue;
        }

        if (eventName === "codex.user_prompt") {
          const rawPrompt =
            readStr(attrs, "prompt", "user_prompt", "text") ??
            (typeof bodyVal === "string" && bodyVal !== eventName ? bodyVal : "");
          const safePrompt = redactText(rawPrompt, { workspaceRoot: options.workspaceRoot });

          events.push({
            eventId: generateId("ev"),
            sessionId,
            timestamp,
            type: "UserIntentOrSteering",
            turnId,
            textRedacted: safePrompt,
            steeringSignal: "neutral"
          });
        }
      }
    }
  }

  return {
    events,
    usageMetrics,
    toolDecisions,
    sessionIds: [...sessionIds]
  };
}

/**
 * Parses optional OTLP JSON `ExportTraceServiceRequest` (`/v1/traces`, TECH_SPEC §10.4),
 * extracting model/token/tool span telemetry with mandatory `@rsion/security` redaction.
 */
export function parseCodexOtlpTraces(
  payload: unknown,
  options: CodexOtlpParseOptions = {}
): CodexOtlpParseResult {
  const events: CanonicalEvent[] = [];
  const usageMetrics: CodexUsageMetric[] = [];
  const toolDecisions: CodexToolDecision[] = [];
  const sessionIds = new Set<string>();

  if (!payload || typeof payload !== "object") {
    return { events, usageMetrics, toolDecisions, sessionIds: [] };
  }

  const root = payload as Record<string, unknown>;
  const resourceSpans = Array.isArray(root["resourceSpans"]) ? root["resourceSpans"] : [];
  const defaultSession = options.defaultSessionId ?? "codex-otel-session";

  for (const rs of resourceSpans) {
    if (!rs || typeof rs !== "object") continue;
    const rsObj = rs as Record<string, unknown>;
    const resourceAttrs = decodeOtlpAttributes(
      (rsObj["resource"] as Record<string, unknown> | undefined)?.["attributes"]
    );
    const scopeSpans = Array.isArray(rsObj["scopeSpans"]) ? rsObj["scopeSpans"] : [];

    for (const ss of scopeSpans) {
      if (!ss || typeof ss !== "object") continue;
      const spans = Array.isArray((ss as Record<string, unknown>)["spans"])
        ? ((ss as Record<string, unknown>)["spans"] as unknown[])
        : [];

      for (const sp of spans) {
        if (!sp || typeof sp !== "object") continue;
        const span = sp as Record<string, unknown>;
        const attrs = {
          ...resourceAttrs,
          ...decodeOtlpAttributes(span["attributes"])
        };

        const sessionId =
          readStr(attrs, "conversation.id", "session.id", "thread.id") ?? defaultSession;
        sessionIds.add(sessionId);

        const startMs = parseTimestampMs(span["startTimeUnixNano"]);
        const endMs = parseTimestampMs(span["endTimeUnixNano"] ?? span["startTimeUnixNano"]);
        const durationMs = Math.max(0, endMs - startMs);
        const spanName = typeof span["name"] === "string" ? span["name"] : "codex.span";

        const inputTokens = readNum(
          attrs,
          "input_token_count",
          "gen_ai.usage.input_tokens",
          "input_tokens"
        );
        const outputTokens = readNum(
          attrs,
          "output_token_count",
          "gen_ai.usage.output_tokens",
          "output_tokens"
        );
        const cachedTokens = readNum(
          attrs,
          "cached_token_count",
          "gen_ai.usage.cached_tokens",
          "cached_tokens"
        );

        if (inputTokens !== undefined || outputTokens !== undefined) {
          const model = readStr(attrs, "model", "gen_ai.request.model", "gen_ai.response.model");
          usageMetrics.push({
            sessionId,
            eventName: spanName,
            ...(model ? { model } : {}),
            inputTokens: Math.max(0, Math.trunc(inputTokens ?? 0)),
            outputTokens: Math.max(0, Math.trunc(outputTokens ?? 0)),
            cachedTokens: Math.max(0, Math.trunc(cachedTokens ?? 0)),
            durationMs,
            timestamp: startMs
          });
        }

        const toolName = readStr(attrs, "tool_name", "tool.name");
        if (toolName) {
          const statusObj = span["status"] as Record<string, unknown> | undefined;
          const isErr = statusObj?.["code"] === 2 || statusObj?.["code"] === "STATUS_CODE_ERROR";
          const rawOutput = readStr(attrs, "output", "error") ?? (typeof statusObj?.["message"] === "string" ? statusObj["message"] : "");
          const safeOutput = redactText(rawOutput, { workspaceRoot: options.workspaceRoot });
          const category = classifyToolCategory(toolName);
          const errorSignature = isErr
            ? computeErrorSignature(safeOutput || toolName, category)
            : undefined;

          events.push({
            eventId: generateId("ev"),
            sessionId,
            timestamp: startMs,
            type: "EnvironmentObservation",
            turnId: `span_${startMs}`,
            actionId: readStr(attrs, "call_id") ?? (typeof span["spanId"] === "string" ? span["spanId"] : generateId("act")),
            status: isErr ? "error" : "ok",
            ...(errorSignature ? { errorSignature } : {}),
            outputSnippetRedacted: safeOutput,
            rawTokenCount: estimateTokens(safeOutput),
            metadata: { source: "codex_otlp_traces", spanName, toolName, durationMs }
          });
        }
      }
    }
  }

  return {
    events,
    usageMetrics,
    toolDecisions,
    sessionIds: [...sessionIds]
  };
}
