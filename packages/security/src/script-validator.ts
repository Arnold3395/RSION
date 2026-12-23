import type { ScriptedToolSpec } from "@rsion/uhal";
import { evaluateSafetyConstitution } from "./constitution.js";
import { shouldIgnoreCommand } from "./rsionignore.js";

export const DEFAULT_ALLOWED_SCRIPTED_TOOL_BINARIES: readonly string[] = Object.freeze([
  "node",
  "pnpm",
  "npm",
  "git",
  "vitest",
  "pytest",
  "cargo",
  "go"
]);

/** Shell interpreters and Windows script hosts that may NEVER be executed by ScriptedTool. */
export const FORBIDDEN_SCRIPT_BINARIES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
  "eval",
  "sudo",
  "su",
  "runas"
]);

export type ScriptValidationErrorCode =
  | "INVALID_SPEC"
  | "DISALLOWED_BINARY"
  | "FORBIDDEN_INTERPRETER_FLAG"
  | "INVALID_INPUT_ARGS"
  | "UNSAFE_ARG_VALUE"
  | "CONSTITUTION_VIOLATION"
  | "RSIONIGNORE_VIOLATION"
  | "UNSAFE_HTTP_TARGET";

export interface ScriptValidationOptions {
  /** Allowed bare binary names (defaults to `DEFAULT_ALLOWED_SCRIPTED_TOOL_BINARIES`). */
  allowedBinaries?: readonly string[];
  /** Optional workspace root for `.rsionignore` command inspection. */
  workspaceRoot?: string;
  /** Allow HTTP template targets pointing to loopback (`127.0.0.1`/`localhost`) for local testing. */
  allowLoopbackHttp?: boolean;
  /** Optional host allowlist for `http_template` runner. */
  allowedHttpHosts?: readonly string[];
  /** Allow bare `{{param}}` arguments whose value starts with `-` (default false to prevent flag injection). */
  allowLeadingDashArgs?: boolean;
}

export interface ValidatedArgvExecution {
  readonly valid: true;
  readonly runnerType: "argv_command";
  readonly binary: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export interface ValidatedHttpExecution {
  readonly valid: true;
  readonly runnerType: "http_template";
  readonly method: "GET" | "POST" | "PUT" | "PATCH";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface RejectedScriptExecution {
  readonly valid: false;
  readonly code: ScriptValidationErrorCode;
  readonly reason: string;
}

export type ScriptExecutionValidationResult =
  | ValidatedArgvExecution
  | ValidatedHttpExecution
  | RejectedScriptExecution;

export interface ScriptSpecValidationResult {
  readonly valid: boolean;
  readonly code?: ScriptValidationErrorCode;
  readonly reason?: string;
}

const BARE_BINARY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;
const DANGEROUS_ARG_CHARS_RE = /[\0\r\n`]|(?:\$\()/;

/**
 * Checks whether `binary` is a safe bare command name present in `allowedBinaries`
 * and NOT in `FORBIDDEN_SCRIPT_BINARIES`. Rejects path separators and traversal.
 */
export function isBinaryAllowed(
  binary: string,
  allowedBinaries: readonly string[] = DEFAULT_ALLOWED_SCRIPTED_TOOL_BINARIES
): boolean {
  if (!binary || typeof binary !== "string") return false;
  const trimmed = binary.trim();
  if (!BARE_BINARY_RE.test(trimmed)) return false;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return false;

  const lower = trimmed.toLowerCase();
  const baseLower = lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
  if (FORBIDDEN_SCRIPT_BINARIES.has(lower) || FORBIDDEN_SCRIPT_BINARIES.has(baseLower)) {
    return false;
  }

  const allowSet = new Set(allowedBinaries.map((b) => b.trim().toLowerCase()));
  return allowSet.has(lower) || allowSet.has(baseLower);
}

/** Rejects inline-code execution flags that would turn an allowlisted binary into arbitrary `eval()`. */
function checkInterpreterFlags(binary: string, args: readonly string[]): string | null {
  const base = binary.trim().toLowerCase().replace(/\.exe$/, "");
  if (base === "node") {
    for (const arg of args) {
      if (
        arg === "-e" ||
        arg === "--eval" ||
        arg === "-p" ||
        arg === "--print" ||
        arg.startsWith("--eval=") ||
        arg.startsWith("--print=") ||
        arg === "-r" ||
        arg === "--require" ||
        arg.startsWith("--require=") ||
        arg === "--import" ||
        arg.startsWith("--import=")
      ) {
        return `Flag "${arg}" is disallowed for scripted "node" execution`;
      }
    }
  }
  if (base === "python" || base === "python3" || base === "py") {
    for (const arg of args) {
      if (arg === "-c" || arg.startsWith("-c")) {
        return `Inline code flag "${arg}" is disallowed for scripted python execution`;
      }
    }
  }
  if (base === "git") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "-c" && i + 1 < args.length) {
        const cfg = args[i + 1]!.toLowerCase();
        if (
          cfg.startsWith("core.sshcommand") ||
          cfg.startsWith("core.fsmonitor") ||
          cfg.startsWith("core.pager") ||
          cfg.startsWith("core.hookspath") ||
          cfg.startsWith("credential.helper") ||
          cfg.startsWith("alias.")
        ) {
          return `Dangerous git config override "-c ${args[i + 1]}" is disallowed`;
        }
      }
      if (/^--(?:upload-pack|receive-pack|exec-path)(?:=|$)/i.test(arg)) {
        return `Dangerous git execution flag "${arg}" is disallowed`;
      }
    }
  }
  return null;
}

/** Lightweight JSON Schema subset validator for ScriptedTool `inputSchema` (zero external deps). */
function validateInputArgsAgainstSchema(
  inputSchema: Record<string, unknown>,
  args: Record<string, unknown>
): string | null {
  const required = Array.isArray(inputSchema["required"])
    ? (inputSchema["required"].filter((r): r is string => typeof r === "string") as string[])
    : [];

  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return `Missing required argument "${key}"`;
    }
  }

  const properties =
    inputSchema["properties"] && typeof inputSchema["properties"] === "object"
      ? (inputSchema["properties"] as Record<string, Record<string, unknown>>)
      : undefined;

  if (inputSchema["additionalProperties"] === false && properties) {
    for (const key of Object.keys(args)) {
      if (!(key in properties)) {
        return `Unexpected argument "${key}"`;
      }
    }
  }

  if (properties) {
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!(key in args) || args[key] === undefined) continue;
      const val = args[key];
      const expectedType = propSchema["type"];
      if (expectedType === "string") {
        if (typeof val !== "string") return `Argument "${key}" must be a string`;
        if (typeof propSchema["minLength"] === "number" && val.length < propSchema["minLength"]) {
          return `Argument "${key}" length must be >= ${propSchema["minLength"]}`;
        }
        if (typeof propSchema["maxLength"] === "number" && val.length > propSchema["maxLength"]) {
          return `Argument "${key}" length must be <= ${propSchema["maxLength"]}`;
        }
      } else if (expectedType === "number") {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          return `Argument "${key}" must be a finite number`;
        }
      } else if (expectedType === "integer") {
        if (typeof val !== "number" || !Number.isInteger(val)) {
          return `Argument "${key}" must be an integer`;
        }
      } else if (expectedType === "boolean") {
        if (typeof val !== "boolean") return `Argument "${key}" must be a boolean`;
      }
      if (Array.isArray(propSchema["enum"]) && !propSchema["enum"].includes(val)) {
        return `Argument "${key}" must be one of the allowed enum values`;
      }
    }
  }

  return null;
}

function isBlockedMetadataOrLocalHost(hostname: string, allowLoopback: boolean): string | null {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.startsWith("169.254.") ||
    host.startsWith("::ffff:169.254.")
  ) {
    return `Access to link-local / cloud metadata host "${hostname}" is forbidden`;
  }
  if (
    !allowLoopback &&
    (host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.startsWith("127."))
  ) {
    return `Access to loopback host "${hostname}" is disabled unless explicitly allowed`;
  }
  return null;
}

/**
 * Statically validates a `ScriptedToolSpec` (used at Admission Gate 2 / promotion time).
 */
export function validateScriptedToolSpec(
  spec: ScriptedToolSpec,
  options?: ScriptValidationOptions
): ScriptSpecValidationResult {
  if (!/^rsion_tool_[a-z0-9_]{2,48}$/.test(spec.toolName)) {
    return { valid: false, code: "INVALID_SPEC", reason: `Invalid toolName "${spec.toolName}"` };
  }
  if (spec.timeoutMs < 500 || spec.timeoutMs > 30_000) {
    return { valid: false, code: "INVALID_SPEC", reason: "timeoutMs must be between 500 and 30000" };
  }

  if (spec.runnerType === "argv_command") {
    if (!spec.argvTemplate || spec.argvTemplate.length === 0 || spec.argvTemplate.length > 32) {
      return {
        valid: false,
        code: "INVALID_SPEC",
        reason: "argv_command requires argvTemplate with 1..32 elements"
      };
    }
    const binary = spec.argvTemplate[0]!;
    if (binary.includes("{{") || binary.includes("}}")) {
      return {
        valid: false,
        code: "DISALLOWED_BINARY",
        reason: "argvTemplate[0] binary name must be a static allowlisted binary (no template placeholders)"
      };
    }
    if (!isBinaryAllowed(binary, options?.allowedBinaries)) {
      return {
        valid: false,
        code: "DISALLOWED_BINARY",
        reason: `Binary "${binary}" is not in allowedScriptedToolBinaries`
      };
    }
    const flagErr = checkInterpreterFlags(binary, spec.argvTemplate.slice(1));
    if (flagErr) {
      return { valid: false, code: "FORBIDDEN_INTERPRETER_FLAG", reason: flagErr };
    }
    const joined = spec.argvTemplate.join(" ");
    const constitution = evaluateSafetyConstitution(joined, "admission_gate");
    if (!constitution.allowed) {
      return {
        valid: false,
        code: "CONSTITUTION_VIOLATION",
        reason: `Constitution violation: ${constitution.violations.map((v) => v.ruleId).join(", ")}`
      };
    }
    if (shouldIgnoreCommand(joined, options?.workspaceRoot)) {
      return {
        valid: false,
        code: "RSIONIGNORE_VIOLATION",
        reason: "ScriptedTool argvTemplate references a secret path excluded by .rsionignore"
      };
    }
    return { valid: true };
  }

  if (spec.runnerType === "http_template") {
    if (!spec.httpTemplate) {
      return { valid: false, code: "INVALID_SPEC", reason: "http_template runner requires httpTemplate" };
    }
    // Validate template URL structure by substituting dummy safe values.
    const testUrl = spec.httpTemplate.urlTemplate.replace(PLACEHOLDER_RE, "sample");
    let parsed: URL;
    try {
      parsed = new URL(testUrl);
    } catch {
      return { valid: false, code: "UNSAFE_HTTP_TARGET", reason: "Invalid httpTemplate.urlTemplate" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        valid: false,
        code: "UNSAFE_HTTP_TARGET",
        reason: `Unsupported protocol "${parsed.protocol}"`
      };
    }
    const hostErr = isBlockedMetadataOrLocalHost(parsed.hostname, options?.allowLoopbackHttp ?? false);
    if (hostErr) {
      return { valid: false, code: "UNSAFE_HTTP_TARGET", reason: hostErr };
    }
    return { valid: true };
  }

  return { valid: false, code: "INVALID_SPEC", reason: "Unknown runnerType" };
}

/**
 * Validates and resolves a `ScriptedToolSpec` + runtime `args` into a safe,
 * constitution-checked execution descriptor ready for `execFile(binary, args, { shell: false })`
 * or `fetch(url, ...)`.
 */
export function validateScriptedToolExecution(
  spec: ScriptedToolSpec,
  args: Record<string, unknown>,
  options?: ScriptValidationOptions
): ScriptExecutionValidationResult {
  const staticCheck = validateScriptedToolSpec(spec, options);
  if (!staticCheck.valid) {
    return {
      valid: false,
      code: staticCheck.code ?? "INVALID_SPEC",
      reason: staticCheck.reason ?? "Invalid ScriptedTool specification"
    };
  }

  const schemaErr = validateInputArgsAgainstSchema(spec.inputSchema, args);
  if (schemaErr) {
    return { valid: false, code: "INVALID_INPUT_ARGS", reason: schemaErr };
  }

  if (spec.runnerType === "argv_command") {
    const template = spec.argvTemplate!;
    const binary = template[0]!.trim();
    const resolvedArgs: string[] = [];

    for (let i = 1; i < template.length; i++) {
      const token = template[i]!;
      const isBarePlaceholder = /^\{\{[A-Za-z_][A-Za-z0-9_]{0,63}\}\}$/.test(token);
      let missingOrInvalid: string | null = null;

      const resolved = token.replace(PLACEHOLDER_RE, (_match, key: string) => {
        const val = args[key];
        if (val === undefined || val === null) {
          missingOrInvalid = `Missing value for template placeholder "{{${key}}}"`;
          return "";
        }
        if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
          missingOrInvalid = `Placeholder "{{${key}}}" must be a primitive string/number/boolean`;
          return "";
        }
        const str = String(val);
        if (DANGEROUS_ARG_CHARS_RE.test(str)) {
          missingOrInvalid = `Argument "${key}" contains disallowed control or shell-expansion characters`;
          return "";
        }
        if (isBarePlaceholder && !options?.allowLeadingDashArgs && str.startsWith("-")) {
          missingOrInvalid = `Argument "${key}" cannot start with "-" (flag injection guard)`;
          return "";
        }
        return str;
      });

      if (missingOrInvalid) {
        return { valid: false, code: "UNSAFE_ARG_VALUE", reason: missingOrInvalid };
      }
      resolvedArgs.push(resolved);
    }

    const flagErr = checkInterpreterFlags(binary, resolvedArgs);
    if (flagErr) {
      return { valid: false, code: "FORBIDDEN_INTERPRETER_FLAG", reason: flagErr };
    }

    const commandPreview = [binary, ...resolvedArgs].join(" ");
    const constitution = evaluateSafetyConstitution(commandPreview, "runtime");
    if (!constitution.allowed) {
      return {
        valid: false,
        code: "CONSTITUTION_VIOLATION",
        reason: `Resolved argv blocked by Safety Constitution: ${constitution.violations.map((v) => v.ruleId).join(", ")}`
      };
    }

    if (shouldIgnoreCommand(commandPreview, options?.workspaceRoot)) {
      return {
        valid: false,
        code: "RSIONIGNORE_VIOLATION",
        reason: "Resolved argv references a path excluded by .rsionignore"
      };
    }

    return {
      valid: true,
      runnerType: "argv_command",
      binary,
      args: resolvedArgs,
      timeoutMs: spec.timeoutMs
    };
  }

  // http_template runner
  const tpl = spec.httpTemplate!;
  let missingOrInvalid: string | null = null;
  const resolvedUrlStr = tpl.urlTemplate.replace(PLACEHOLDER_RE, (_match, key: string) => {
    const val = args[key];
    if (val === undefined || val === null) {
      missingOrInvalid = `Missing value for URL placeholder "{{${key}}}"`;
      return "";
    }
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
      missingOrInvalid = `URL placeholder "{{${key}}}" must be a primitive`;
      return "";
    }
    const str = String(val);
    if (DANGEROUS_ARG_CHARS_RE.test(str)) {
      missingOrInvalid = `URL argument "${key}" contains disallowed control characters`;
      return "";
    }
    return encodeURIComponent(str);
  });

  if (missingOrInvalid) {
    return { valid: false, code: "UNSAFE_ARG_VALUE", reason: missingOrInvalid };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(resolvedUrlStr);
  } catch {
    return { valid: false, code: "UNSAFE_HTTP_TARGET", reason: "Resolved URL is invalid" };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      valid: false,
      code: "UNSAFE_HTTP_TARGET",
      reason: `Unsupported URL protocol "${parsedUrl.protocol}"`
    };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return {
      valid: false,
      code: "UNSAFE_HTTP_TARGET",
      reason: "Embedded URL credentials are disallowed in http_template"
    };
  }
  const hostErr = isBlockedMetadataOrLocalHost(parsedUrl.hostname, options?.allowLoopbackHttp ?? false);
  if (hostErr) {
    return { valid: false, code: "UNSAFE_HTTP_TARGET", reason: hostErr };
  }
  if (options?.allowedHttpHosts && options.allowedHttpHosts.length > 0) {
    const allowedSet = new Set(options.allowedHttpHosts.map((h) => h.toLowerCase()));
    if (!allowedSet.has(parsedUrl.hostname.toLowerCase())) {
      return {
        valid: false,
        code: "UNSAFE_HTTP_TARGET",
        reason: `Host "${parsedUrl.hostname}" is not in allowedHttpHosts`
      };
    }
  }

  return {
    valid: true,
    runnerType: "http_template",
    method: tpl.method,
    url: parsedUrl.toString(),
    headers: { ...tpl.headers },
    timeoutMs: spec.timeoutMs
  };
}
