import { createHash, randomUUID } from "node:crypto";
import { SENSITIVITY_RANK } from "./constants.js";
import type { ActionCategory, PolicyKey } from "./protocol.js";
import type { PortableCore } from "./assets.js";

export function generateId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computePolicyKeyHash(pk: PolicyKey): string {
  return sha256Hex(`${pk.projectId}\0${pk.authContext}\0${pk.sensitivityTier}`);
}

export function isPolicyKeyAllowed(assetKey: PolicyKey, reqKey: PolicyKey): boolean {
  return (
    assetKey.projectId === reqKey.projectId &&
    assetKey.authContext === reqKey.authContext &&
    SENSITIVITY_RANK[assetKey.sensitivityTier] <= SENSITIVITY_RANK[reqKey.sensitivityTier]
  );
}

export function computeProjectHash(projectId: string): string {
  return sha256Hex(projectId).slice(0, 16);
}

export function slugify(text: string, maxLen = 48): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "item";
  return cleaned.slice(0, maxLen).replace(/-+$/g, "") || "item";
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3.8);
}

const SHELL_TOOLS = new Set([
  "bash",
  "powershell",
  "pwsh",
  "sh",
  "zsh",
  "cmd",
  "shell",
  "shell_exec",
  "run_command",
  "execute_command",
  "exec_command",
  "terminal"
]);

const FILE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "grep",
  "grep_search",
  "find",
  "find_by_name",
  "glob",
  "ls",
  "list_dir",
  "cat"
]);

const FILE_WRITE_TOOLS = new Set([
  "edit",
  "edit_file",
  "multi_edit",
  "apply_patch",
  "write",
  "write_file",
  "write_to_file",
  "create_file",
  "notebook_edit"
]);

export function classifyToolCategory(hostToolName: string): ActionCategory {
  const lower = hostToolName.trim().toLowerCase();
  if (SHELL_TOOLS.has(lower)) return "shell";
  if (FILE_READ_TOOLS.has(lower)) return "file_read";
  if (FILE_WRITE_TOOLS.has(lower)) return "file_write";
  if (
    lower.includes("playwright") ||
    lower.includes("puppeteer") ||
    lower.includes("browser") ||
    lower.includes("click") ||
    lower.includes("navigate") ||
    lower.includes("screenshot") ||
    lower.includes("computer")
  ) {
    return "browser_gui";
  }
  if (
    lower.includes("sql") ||
    lower.includes("postgres") ||
    lower.includes("sqlite") ||
    lower.includes("mysql") ||
    lower === "query"
  ) {
    return "sql";
  }
  if (
    lower.includes("http") ||
    lower.includes("fetch") ||
    lower.includes("webfetch") ||
    lower.includes("web_fetch") ||
    lower.includes("curl") ||
    lower.includes("rest_api")
  ) {
    return "http_api";
  }
  if (lower.includes("subagent") || lower === "task" || lower === "agent") {
    return "subagent";
  }
  if (lower.startsWith("mcp__") || lower.includes("__")) {
    return "mcp_tool";
  }
  return "other";
}

export function normalizeCanonicalAction(
  category: ActionCategory,
  hostToolName: string,
  params?: Record<string, unknown>
): string {
  const lower = hostToolName.trim().toLowerCase();
  if (category === "shell" || SHELL_TOOLS.has(lower)) {
    const cmd =
      typeof params?.["command"] === "string"
        ? params["command"]
        : typeof params?.["cmd"] === "string"
          ? params["cmd"]
          : "";
    const firstToken = cmd.trim().split(/\s+/)[0]?.toLowerCase().replace(/^.*[/\\]/, "");
    return firstToken ? `shell.exec:${firstToken}` : "shell.exec";
  }
  if (lower === "edit" || lower === "edit_file" || lower === "multi_edit" || lower === "apply_patch") {
    return "file.edit";
  }
  if (lower === "write" || lower === "write_file" || lower === "write_to_file" || lower === "create_file") {
    return "file.write";
  }
  if (category === "file_read" || FILE_READ_TOOLS.has(lower)) {
    if (lower === "grep" || lower === "grep_search") return "file.search";
    if (lower === "find" || lower === "glob" || lower === "ls" || lower === "list_dir") {
      return "file.list";
    }
    return "file.read";
  }
  if (category === "browser_gui") {
    if (lower.includes("click")) return "browser.click";
    if (lower.includes("type") || lower.includes("fill")) return "browser.type";
    if (lower.includes("navigate") || lower.includes("goto")) return "browser.navigate";
    return `browser.${slugify(lower, 32)}`;
  }
  if (category === "sql") {
    return "sql.query";
  }
  if (category === "http_api") {
    return "http.request";
  }
  if (category === "mcp_tool") {
    return `mcp.${lower.replace(/[^a-z0-9_.-]+/g, "_")}`;
  }
  return `${category}.${slugify(lower, 32)}`;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

export function computeErrorSignature(rawError: string, category: ActionCategory): string {
  const cleaned = rawError
    .replace(ANSI_RE, "")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
    .replace(/0x[0-9a-f]{4,}/gi, "<HEX>")
    .replace(/[A-Za-z]:\\[^\s:'"]+/g, "<PATH>")
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "<PATH>")
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/gi, "localhost:<PORT>")
    .replace(/:\d+(?::\d+)?\b/g, ":<LINE>")
    .replace(/\b\d{4,}\b/g, "<NUM>")
    .replace(/\s+/g, " ")
    .trim();

  const headline = cleaned.slice(0, 240).toLowerCase();
  return `${category}:${sha256Hex(headline).slice(0, 16)}`;
}

/** Deterministic canonical JSON serialization with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${pairs.join(",")}}`;
}

/**
 * Deterministic message fingerprint for proxy-llm Decoration Replay Ledger.
 * IMPORTANT: `posIndex` MUST be the client's original message index BEFORE L0 system insertion.
 */
export function computeProxyMessageFingerprint(
  provider: string,
  role: string,
  posIndex: number,
  originalContent: unknown
): string {
  return sha256Hex(`${provider}\0${role}\0${posIndex}\0${canonicalJson(originalContent)}`);
}

export function extractSearchableText(asset: {
  slug: string;
  portableCore: PortableCore;
}): { title: string; summary: string; searchableText: string } {
  const c = asset.portableCore;
  switch (c.kind) {
    case "strategy_gene": {
      const parts = [
        asset.slug,
        c.title,
        c.summary,
        ...c.triggerKeywords,
        ...c.errorSignatures,
        c.actionPolicy.rule,
        c.actionPolicy.verifiedFix,
        ...c.deadEnds
      ];
      return { title: c.title, summary: c.summary, searchableText: parts.join(" ") };
    }
    case "procedural_skill": {
      const parts = [
        asset.slug,
        c.name,
        c.description,
        ...c.whenToUse,
        ...c.steps.flatMap((s) => [s.title, s.instruction, ...s.matchHints]),
        ...c.antiPatterns
      ];
      return { title: c.name, summary: c.description, searchableText: parts.join(" ") };
    }
    case "playbook_delta": {
      const parts = [asset.slug, c.section, c.entryKind, c.statement, c.rationale];
      return {
        title: `${c.section}: ${c.statement.slice(0, 80)}`,
        summary: c.statement,
        searchableText: parts.join(" ")
      };
    }
    case "runtime_plugin": {
      const parts = [asset.slug, c.pluginKind, c.title, c.description, ...c.targetActionCategories];
      return { title: c.title, summary: c.description, searchableText: parts.join(" ") };
    }
  }
}
