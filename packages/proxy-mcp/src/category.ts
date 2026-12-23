import type { ActionCategory } from "@rsion/uhal";

const BROWSER_KEYWORDS = [
  "playwright",
  "puppeteer",
  "browser",
  "click",
  "navigate",
  "goto",
  "screenshot",
  "dom",
  "webpage",
  "computer_use"
];

const SQL_KEYWORDS = [
  "sql",
  "postgres",
  "postgresql",
  "sqlite",
  "mysql",
  "mariadb",
  "duckdb",
  "query",
  "database",
  "db_"
];

const HTTP_API_KEYWORDS = [
  "http",
  "fetch",
  "api",
  "github",
  "linear",
  "slack",
  "rest",
  "webhook",
  "jira",
  "notion"
];

const SHELL_KEYWORDS = [
  "bash",
  "powershell",
  "pwsh",
  "exec",
  "terminal",
  "shell",
  "run_command",
  "cmd"
];

const ERROR_TEXT_RE =
  /\b(?:error|exception|failed|failure|eperm|enoent|econnrefused|syntax error|typeerror|sqlite_error|relation .* does not exist|permission denied|element not found|uncaught|traceback|http [45]\d\d|status(?: code)?[:=]?\s*[45]\d\d)\b/i;
const TIMEOUT_TEXT_RE = /\b(?:timed?\s*out|etimedout|timeouterror|deadline exceeded)\b/i;
const HTTP_STATUS_RE = /\b(?:http(?:\/[0-9.]+)?|status(?:[_\s-]?code)?)\s*[:=]?\s*([1-5]\d{2})\b/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Infers RSION `ActionCategory` for an upstream MCP tool call per TECH_SPEC §11.6:
 * - `browser_gui` for playwright/puppeteer/browser/click/navigate/screenshot/dom
 * - `sql` for sql/postgres/sqlite/mysql/query
 * - `http_api` for http/fetch/api/github/linear/slack
 * - `shell` for bash/powershell/exec/terminal
 * - else `mcp_tool`
 */
export function inferMcpActionCategory(
  toolName: string,
  serverName?: string
): ActionCategory {
  const haystack = `${serverName ?? ""} ${toolName}`.toLowerCase();

  for (const kw of BROWSER_KEYWORDS) {
    if (haystack.includes(kw)) return "browser_gui";
  }
  for (const kw of SQL_KEYWORDS) {
    if (haystack.includes(kw)) return "sql";
  }
  for (const kw of HTTP_API_KEYWORDS) {
    if (haystack.includes(kw)) return "http_api";
  }
  for (const kw of SHELL_KEYWORDS) {
    if (haystack.includes(kw)) return "shell";
  }

  return "mcp_tool";
}

export function extractMcpOutputText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item["type"] === "text" && typeof item["text"] === "string") {
      parts.push(item["text"]);
    } else if (item["type"] === "resource" && isRecord(item["resource"])) {
      const res = item["resource"];
      if (typeof res["text"] === "string") {
        parts.push(res["text"]);
      }
    }
  }
  return parts.join("\n");
}

export function detectMcpToolStatus(
  isError: boolean | undefined,
  outputText: string
): "ok" | "error" | "timeout" {
  if (TIMEOUT_TEXT_RE.test(outputText)) {
    return "timeout";
  }
  if (isError === true) {
    return "error";
  }
  if (ERROR_TEXT_RE.test(outputText)) {
    return "error";
  }
  return "ok";
}

export function extractDomOrStateHash(
  result: Record<string, unknown>,
  outputText: string
): string | undefined {
  const meta = isRecord(result["_meta"]) ? result["_meta"] : undefined;
  const structured = isRecord(result["structuredContent"])
    ? result["structuredContent"]
    : undefined;

  for (const container of [meta, structured]) {
    if (!container) continue;
    for (const key of ["domOrStateHash", "domHash", "stateHash", "dom_hash", "state_hash"]) {
      const val = container[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }

  const m = /\b(?:dom_?hash|state_?hash)\s*[:=]\s*([A-Za-z0-9_:-]{6,64})\b/i.exec(outputText);
  return m?.[1];
}

export function extractHttpStatus(
  result: Record<string, unknown>,
  outputText: string
): number | undefined {
  const structured = isRecord(result["structuredContent"])
    ? result["structuredContent"]
    : undefined;
  if (structured) {
    for (const key of ["httpStatus", "statusCode", "status"]) {
      const v = structured[key];
      if (typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599) {
        return v;
      }
    }
  }
  const m = HTTP_STATUS_RE.exec(outputText);
  if (m?.[1]) {
    const num = Number(m[1]);
    if (Number.isInteger(num) && num >= 100 && num <= 599) return num;
  }
  return undefined;
}
