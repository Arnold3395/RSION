import { computeErrorSignature, type ActionCategory, type ExternalOutcomeEvent } from "@rsion/uhal";
import { createOutcomeEvent, pairActionsAndObservations } from "./helpers.js";
import type { EpisodeBundle, VerifierContext, VerifierPlugin } from "./types.js";

const SQL_ERROR_RE =
  /\b(?:SQLITE_ERROR|SQLITE_CONSTRAINT|SQLITE_BUSY|SQLITE_CORRUPT|syntax error|permission denied|relation\s+["']?[^"'\s]+["']?\s+does not exist|no such table|no such column|column\s+["']?[^"'\s]+["']?\s+does not exist|duplicate key value|violates\s+(?:unique|foreign key|not-null|check)\s+constraint|ORA-\d{5}|ER_[A-Z0-9_]+|ERROR\s+\d{4})\b/i;

const HTTP_STATUS_IN_TEXT_RE = /\bHTTP\/\d(?:\.\d)?\s+([1-5]\d\d)\b/i;
const EMPTY_SQL_OUTPUT_RE = /^(?:\s*|\[\s*\]|\{\s*"rows"\s*:\s*\[\s*\]\s*\}|\(?0\s+rows?\)?)$/i;

const TARGET_CATEGORIES = new Set<ActionCategory>(["mcp_tool", "http_api", "sql"]);

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function detectHttpStatus(
  explicitStatus: number | undefined,
  output: string,
  metadata?: Record<string, unknown>
): number | undefined {
  if (typeof explicitStatus === "number") return explicitStatus;
  if (typeof metadata?.["httpStatus"] === "number") return metadata["httpStatus"];
  if (typeof metadata?.["status"] === "number" && metadata["status"] >= 100 && metadata["status"] <= 599) {
    return metadata["status"];
  }
  const m = HTTP_STATUS_IN_TEXT_RE.exec(output);
  return m ? Number.parseInt(m[1]!, 10) : undefined;
}

function detectMcpError(output: string, metadata?: Record<string, unknown>): boolean {
  if (metadata?.["isError"] === true || metadata?.["mcpIsError"] === true) {
    return true;
  }
  const parsed = tryParseJson(output);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj["isError"] === true) return true;
    if (obj["jsonrpc"] === "2.0" && obj["error"] !== undefined && obj["error"] !== null) {
      return true;
    }
  }
  return false;
}

function checkExpectedSchemaFields(
  output: string,
  metadata?: Record<string, unknown>
): { ok: boolean; missingFields: string[] } {
  const expected = metadata?.["expectedFields"];
  if (!Array.isArray(expected) || expected.length === 0) {
    return { ok: true, missingFields: [] };
  }
  const fields = expected.filter((f): f is string => typeof f === "string");
  const parsed = tryParseJson(output);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, missingFields: fields };
  }
  const obj = parsed as Record<string, unknown>;
  const missing = fields.filter((f) => !(f in obj));
  return { ok: missing.length === 0, missingFields: missing };
}

function extractSqlRowCount(output: string, metadata?: Record<string, unknown>): number | undefined {
  if (typeof metadata?.["rowCount"] === "number") {
    return metadata["rowCount"];
  }
  const parsed = tryParseJson(output);
  if (Array.isArray(parsed)) return parsed.length;
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj["rows"])) return obj["rows"].length;
    if (typeof obj["rowCount"] === "number") return obj["rowCount"];
  }
  const rowsMatch = /\b(\d+)\s+rows?\b/i.exec(output);
  if (rowsMatch) return Number.parseInt(rowsMatch[1]!, 10);
  if (EMPTY_SQL_OUTPUT_RE.test(output)) return 0;
  return undefined;
}

/**
 * Built-in Verifier 2: MCP / HTTP API / SQL Verifier (TECH_SPEC §7.2(2)).
 * Evaluates MCP JSON-RPC isError, HTTP 2xx vs 4xx/5xx + schema assertions,
 * SQL errors & empty-result loops, and failure-to-recovery chains.
 */
export class McpApiSqlVerifier implements VerifierPlugin {
  readonly id = "mcp_api_sql";
  readonly domains = ["mcp_api_sql"] as const;

  canVerify(episode: EpisodeBundle): boolean {
    return episode.events.some(
      (ev) =>
        (ev.type === "AgentAction" && TARGET_CATEGORIES.has(ev.actionCategory)) ||
        (ev.type === "EnvironmentObservation" &&
          (ev.httpStatus !== undefined ||
            ev.metadata?.["mcpIsError"] !== undefined ||
            ev.metadata?.["isError"] !== undefined))
    );
  }

  async verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null> {
    const pairs = pairActionsAndObservations(episode);
    const domainObs: Array<{
      category: ActionCategory;
      canonicalAction: string;
      failed: boolean;
      timedOut: boolean;
      hasNonEmptyOutput: boolean;
      httpStatus?: number;
      errorSignature?: string;
      reason?: string;
      emptySql: boolean;
      sqlQueryKey?: string;
      timestamp: number;
    }> = [];

    for (const pair of pairs) {
      const { action, observation } = pair;
      const category: ActionCategory | undefined =
        action && TARGET_CATEGORIES.has(action.actionCategory)
          ? action.actionCategory
          : observation?.httpStatus !== undefined
            ? "http_api"
            : observation?.metadata?.["mcpIsError"] !== undefined || observation?.metadata?.["isError"] !== undefined
              ? "mcp_tool"
              : undefined;

      if (!category || !observation) continue;

      const output = observation.outputSnippetRedacted ?? "";
      const meta = observation.metadata;
      const httpStatus = detectHttpStatus(observation.httpStatus, output, meta);
      const mcpError = category === "mcp_tool" && detectMcpError(output, meta);
      const sqlError = category === "sql" && SQL_ERROR_RE.test(output);
      const schemaCheck = checkExpectedSchemaFields(output, meta);
      const timedOut = observation.status === "timeout";

      let rowAssertionFailed = false;
      let emptySql = false;
      let sqlQueryKey: string | undefined;
      if (category === "sql") {
        const rowCount = extractSqlRowCount(output, meta);
        const minRows = typeof meta?.["minExpectedRows"] === "number" ? meta["minExpectedRows"] : undefined;
        if (minRows !== undefined && (rowCount === undefined || rowCount < minRows)) {
          rowAssertionFailed = true;
        }
        emptySql = rowCount === 0;
        const query =
          typeof action?.paramsRedacted["sql"] === "string"
            ? action.paramsRedacted["sql"]
            : typeof action?.paramsRedacted["query"] === "string"
              ? action.paramsRedacted["query"]
              : action?.canonicalAction ?? "sql.query";
        sqlQueryKey = query.trim().toLowerCase();
      }

      const httpFailed = httpStatus !== undefined && httpStatus >= 400;
      const statusFailed = observation.status === "error" || observation.status === "timeout" || observation.status === "blocked";
      const failed = statusFailed || httpFailed || mcpError || sqlError || !schemaCheck.ok || rowAssertionFailed;

      let reason: string | undefined;
      if (timedOut) reason = "timeout";
      else if (httpFailed) reason = `http_${httpStatus}`;
      else if (mcpError) reason = "mcp_is_error";
      else if (sqlError) reason = "sql_error";
      else if (!schemaCheck.ok) reason = `missing_fields:${schemaCheck.missingFields.join(",")}`;
      else if (rowAssertionFailed) reason = "sql_row_assertion_failed";
      else if (statusFailed) reason = observation.status;

      const errorSignature = failed
        ? observation.errorSignature ?? computeErrorSignature(output || reason || category, category)
        : undefined;

      domainObs.push({
        category,
        canonicalAction: action?.canonicalAction ?? `${category}.call`,
        failed,
        timedOut,
        hasNonEmptyOutput: output.trim().length > 0 && !EMPTY_SQL_OUTPUT_RE.test(output),
        httpStatus,
        errorSignature,
        reason,
        emptySql,
        sqlQueryKey,
        timestamp: observation.timestamp
      });
    }

    if (domainObs.length === 0) {
      return null;
    }

    // Track per-canonicalAction failure/recovery chains.
    const failedByAction = new Map<string, string[]>();
    const recoveredFromSignatures: string[] = [];
    const unresolvedByAction = new Map<string, { errorSignature: string; reason?: string; httpStatus?: number }>();

    let consecutiveTimeouts = 0;
    let maxConsecutiveTimeouts = 0;
    let consecutiveEmptySql = 0;
    let maxConsecutiveEmptySql = 0;
    let prevSqlKey: string | undefined;
    let finalHttpStatus: number | undefined;

    for (const item of domainObs) {
      if (item.httpStatus !== undefined) {
        finalHttpStatus = item.httpStatus;
      }

      if (item.timedOut) {
        consecutiveTimeouts += 1;
        maxConsecutiveTimeouts = Math.max(maxConsecutiveTimeouts, consecutiveTimeouts);
      } else {
        consecutiveTimeouts = 0;
      }

      if (item.category === "sql" && item.emptySql && !item.failed) {
        if (prevSqlKey === item.sqlQueryKey) {
          consecutiveEmptySql += 1;
        } else {
          consecutiveEmptySql = 1;
          prevSqlKey = item.sqlQueryKey;
        }
        maxConsecutiveEmptySql = Math.max(maxConsecutiveEmptySql, consecutiveEmptySql);
      } else if (item.category === "sql") {
        consecutiveEmptySql = 0;
        prevSqlKey = undefined;
      }

      if (item.failed) {
        const sig = item.errorSignature ?? `${item.category}:error`;
        const list = failedByAction.get(item.canonicalAction) ?? [];
        if (!list.includes(sig)) list.push(sig);
        failedByAction.set(item.canonicalAction, list);
        unresolvedByAction.set(item.canonicalAction, {
          errorSignature: sig,
          reason: item.reason,
          httpStatus: item.httpStatus
        });
      } else if (item.hasNonEmptyOutput || (item.httpStatus !== undefined && item.httpStatus >= 200 && item.httpStatus < 300)) {
        const priorFails = failedByAction.get(item.canonicalAction);
        if (priorFails && priorFails.length > 0) {
          for (const sig of priorFails) {
            if (!recoveredFromSignatures.includes(sig)) {
              recoveredFromSignatures.push(sig);
            }
          }
          unresolvedByAction.delete(item.canonicalAction);
        }
      }
    }

    const last = domainObs[domainObs.length - 1]!;

    // Unresolved errors or trailing timeout loop -> verified_fail
    if (last.failed || unresolvedByAction.size > 0 || consecutiveTimeouts >= 2) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.85,
        {
          unresolvedErrors: [...unresolvedByAction.entries()].map(([act, info]) => ({
            canonicalAction: act,
            ...info
          })),
          finalHttpStatus,
          timeoutLoop: maxConsecutiveTimeouts >= 2 && consecutiveTimeouts >= 2,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    // Empty SQL result loop (>= 3 repeated identical empty queries with no valid non-empty terminal result)
    if (maxConsecutiveEmptySql >= 3 && last.emptySql) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.8,
        {
          emptyResultLoop: true,
          repeatCount: maxConsecutiveEmptySql,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    // Failure-to-recovery chain -> verified_pass (confidence 0.90 per TECH_SPEC §7.2(2))
    if (recoveredFromSignatures.length > 0) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_pass",
        0.9,
        {
          recoveredFromSignatures,
          finalHttpStatus,
          totalCalls: domainObs.length,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    // Clean pass with valid non-empty response or 2xx status
    if (last.hasNonEmptyOutput || (last.httpStatus !== undefined && last.httpStatus >= 200 && last.httpStatus < 300)) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_pass",
        0.8,
        {
          finalHttpStatus,
          totalCalls: domainObs.length,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    return createOutcomeEvent(
      episode,
      this.id,
      "inconclusive",
      0.4,
      {
        reason: "empty_or_ambiguous_response",
        totalCalls: domainObs.length
      },
      ctx
    );
  }
}
